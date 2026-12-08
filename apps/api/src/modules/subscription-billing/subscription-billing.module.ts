import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import {
  type CommercialSeatBand,
  DomainError,
  evaluateCommercialSeatBand,
} from '@cwos/domain';
import { PostgresDatabase } from '@cwos/database';
import { AuthCtx, type AuthenticatedRequestContext, SessionAuthGuard } from '../../common/auth-context.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';

/**
 * Stripe billing integration boundary (Open Gate BILL-01; PROD-BILL-50).
 * Stripe manages payment collection/invoices; CW OS PostgreSQL owns active seat counts
 * and application entitlement lifecycle.
 */
export interface BillingProviderAdapterPort {
  readonly providerName: 'stripe';
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string): Promise<boolean>;
  createCheckoutSession(params: {
    readonly orgId: string;
    readonly activeMemberCount: number;
    readonly seatBand: CommercialSeatBand;
    readonly billingInterval: 'monthly' | 'annual';
  }): Promise<{ readonly checkoutUrl: string }>;
}

export const BILLING_PROVIDER_PORT = Symbol('CWOS_BILLING_PROVIDER_PORT');

export function computeStripeSignatureHeader(params: {
  readonly rawBody: Buffer | string;
  readonly webhookSecret: string;
  readonly timestampSeconds: number;
}): string {
  const payload = typeof params.rawBody === 'string' ? params.rawBody : params.rawBody.toString('utf8');
  const signedPayload = `${params.timestampSeconds}.${payload}`;
  const sig = createHmac('sha256', params.webhookSecret).update(signedPayload).digest('hex');
  return `t=${params.timestampSeconds},v1=${sig}`;
}

export function verifyStripeWebhookSignatureHeader(params: {
  readonly rawBody: Buffer;
  readonly signatureHeader: string;
  readonly webhookSecret: string;
  readonly nowSeconds?: number;
  readonly toleranceSeconds?: number;
}): boolean {
  if (!params.webhookSecret || !params.signatureHeader) {
    return false;
  }

  let timestampStr: string | null = null;
  const signatures: string[] = [];
  for (const part of params.signatureHeader.split(',')) {
    const [k, v] = part.split('=', 2).map((s) => s.trim());
    if (k === 't' && v) {
      timestampStr = v;
    } else if (k === 'v1' && v) {
      signatures.push(v);
    }
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr) || signatures.length === 0) {
    return false;
  }

  const timestamp = Number(timestampStr);
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? 300;
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return false;
  }

  const signedPayload = `${timestampStr}.${params.rawBody.toString('utf8')}`;
  const expectedHex = createHmac('sha256', params.webhookSecret).update(signedPayload).digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  return signatures.some((sig) => {
    if (!/^[0-9a-f]+$/i.test(sig) || sig.length !== expectedHex.length) {
      return false;
    }
    return timingSafeEqual(Buffer.from(sig, 'hex'), expectedBuf);
  });
}

@Injectable()
export class StripeWebhookAdapter implements BillingProviderAdapterPort {
  public readonly providerName = 'stripe' as const;

  public async verifyWebhookSignature(rawBody: Buffer, signatureHeader: string): Promise<boolean> {
    const secret = process.env.STRIPE_WEBHOOK_SECRET ?? '';
    return verifyStripeWebhookSignatureHeader({
      rawBody,
      signatureHeader,
      webhookSecret: secret,
    });
  }

  public async createCheckoutSession(): Promise<{ readonly checkoutUrl: string }> {
    throw new DomainError(
      'TRANSIENT_UNAVAILABLE',
      'Live Stripe checkout creation requires STRIPE_SECRET_KEY and approved commercial SKU IDs (BILL-01).',
      503,
    );
  }
}

interface ParsedStripeEvent {
  readonly id: string;
  readonly type: string;
  readonly data?: {
    readonly object?: {
      readonly customer?: string;
      readonly subscription?: string;
      readonly status?: string;
      readonly current_period_end?: number;
      readonly metadata?: { readonly orgId?: string };
    };
  };
}

@Injectable()
export class EntitlementEvaluationService {
  public evaluateActiveSeatBand(activeMemberCount: number) {
    return evaluateCommercialSeatBand(activeMemberCount);
  }
}

@Injectable()
export class SubscriptionBillingService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
    @Inject(BILLING_PROVIDER_PORT) private readonly billingAdapter: BillingProviderAdapterPort,
  ) {}

  public async processStripeWebhook(params: {
    readonly rawBody: Buffer;
    readonly signatureHeader: string;
    readonly webhookSecretOverride?: string;
  }): Promise<{
    readonly accepted: true;
    readonly deduplicated: boolean;
    readonly orgLifecycleAfter: string | null;
  }> {
    const verified = params.webhookSecretOverride
      ? verifyStripeWebhookSignatureHeader({
          rawBody: params.rawBody,
          signatureHeader: params.signatureHeader,
          webhookSecret: params.webhookSecretOverride,
        })
      : await this.billingAdapter.verifyWebhookSignature(params.rawBody, params.signatureHeader);

    if (!verified) {
      throw new DomainError('UNAUTHENTICATED', 'Invalid Stripe webhook signature.', 401);
    }

    let event: ParsedStripeEvent;
    try {
      event = JSON.parse(params.rawBody.toString('utf8')) as ParsedStripeEvent;
    } catch {
      throw new DomainError('VALIDATION_ERROR', 'Malformed webhook JSON payload.', 400);
    }

    if (!event.id || !event.type) {
      throw new DomainError('VALIDATION_ERROR', 'Stripe webhook missing event id or type.', 400);
    }

    const obj = event.data?.object;
    const orgId = obj?.metadata?.orgId ?? null;

    return this.db.withTransaction(async (client) => {
      const insertEvt = await client.query<{ id: string }>(
        `INSERT INTO billing_events (provider, external_event_id, org_id, event_type, payload)
         VALUES ('stripe', $1, $2, $3, $4::jsonb)
         ON CONFLICT (external_event_id) DO NOTHING
         RETURNING id`,
        [event.id, orgId, event.type, JSON.stringify(event)],
      );

      if (insertEvt.rows.length === 0) {
        return { accepted: true, deduplicated: true, orgLifecycleAfter: null };
      }

      if (!orgId) {
        return { accepted: true, deduplicated: false, orgLifecycleAfter: null };
      }

      const memCountRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM memberships WHERE org_id = $1 AND state = 'active'`,
        [orgId],
      );
      const seatEval = evaluateCommercialSeatBand(Number(memCountRes.rows[0]?.cnt ?? 1));
      const periodEndDate =
        typeof obj?.current_period_end === 'number'
          ? new Date(obj.current_period_end * 1000)
          : new Date(Date.now() + 30 * 86400 * 1000);

      let nextLifecycle: 'active' | 'restricted' | null = null;
      let nextSubStatus: 'active' | 'restricted' | 'canceled' | 'past_due' | null = null;

      if (
        event.type === 'invoice.paid' ||
        (event.type === 'customer.subscription.updated' && obj?.status === 'active')
      ) {
        nextLifecycle = 'active';
        nextSubStatus = 'active';
      } else if (
        event.type === 'invoice.payment_failed' ||
        event.type === 'customer.subscription.deleted' ||
        (event.type === 'customer.subscription.updated' &&
          (obj?.status === 'unpaid' || obj?.status === 'canceled' || obj?.status === 'past_due'))
      ) {
        nextLifecycle = 'restricted';
        nextSubStatus = event.type === 'customer.subscription.deleted' ? 'canceled' : 'restricted';
      }

      if (nextLifecycle && nextSubStatus) {
        await client.query(
          `INSERT INTO organisation_subscriptions (
             org_id, stripe_customer_id, stripe_subscription_id, status, seat_band, current_period_end
           ) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (org_id) DO UPDATE SET
             stripe_customer_id = COALESCE(excluded.stripe_customer_id, organisation_subscriptions.stripe_customer_id),
             stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, organisation_subscriptions.stripe_subscription_id),
             status = excluded.status,
             seat_band = excluded.seat_band,
             current_period_end = excluded.current_period_end`,
          [
            orgId,
            obj?.customer ?? null,
            obj?.subscription ?? null,
            nextSubStatus,
            seatEval.band,
            periodEndDate,
          ],
        );

        await client.query(
          `UPDATE organisations
              SET lifecycle = CASE WHEN lifecycle IN ('pending_deletion', 'deleted') THEN lifecycle ELSE $2 END,
                  entitlement_verified_through = CASE WHEN $2 = 'active' THEN $3 ELSE entitlement_verified_through END
            WHERE id = $1`,
          [orgId, nextLifecycle, periodEndDate],
        );

        await this.auditJobs.recordAuditInTx(client, {
          orgId,
          actorAccountId: null,
          actorMembershipId: null,
          eventType: `billing.lifecycle_${nextLifecycle}`,
          targetKind: 'organisation',
          targetId: orgId,
          metadata: { stripeEventId: event.id, eventType: event.type, seatBand: seatEval.band },
        });

        await this.auditJobs.enqueueOutboxInTx(client, {
          orgId,
          topic: nextLifecycle === 'restricted' ? 'billing.org_restricted' : 'billing.org_activated',
          idempotencyKey: `billing:${event.id}`,
          payload: { orgId, nextLifecycle, eventType: event.type },
        });
      }

      return {
        accepted: true,
        deduplicated: false,
        orgLifecycleAfter: nextLifecycle,
      };
    });
  }

  /**
   * Schedules idempotent 14/7/3/1-day trial/entitlement expiry warning outbox jobs.
   */
  public async scheduleExpiryWarnings(
    orgId: string,
    nowMs = Date.now(),
  ): Promise<{ readonly scheduledMilestones: readonly number[] }> {
    const warningDays = [14, 7, 3, 1] as const;
    return this.db.withTransaction(async (client) => {
      const orgRes = await client.query<{
        lifecycle: string;
        trial_ends_at: Date;
        entitlement_verified_through: Date | null;
      }>(
        `SELECT lifecycle, trial_ends_at, entitlement_verified_through
           FROM organisations
          WHERE id = $1`,
        [orgId],
      );
      const row = orgRes.rows[0];
      if (!row || row.lifecycle !== 'active') {
        return { scheduledMilestones: [] };
      }
      const targetEnd = row.entitlement_verified_through ?? row.trial_ends_at;
      const daysRemaining = Math.ceil((targetEnd.getTime() - nowMs) / (86400 * 1000));
      const matched = warningDays.filter((d) => daysRemaining <= d && daysRemaining > 0);
      const milestoneDateTag = targetEnd.toISOString().slice(0, 10);

      for (const day of matched) {
        await this.auditJobs.enqueueOutboxInTx(client, {
          orgId,
          topic: 'billing.expiry_warning',
          idempotencyKey: `billing-warn:${orgId}:${milestoneDateTag}:d${day}`,
          payload: {
            orgId,
            milestoneDays: day,
            entitlementEndsAtIso: targetEnd.toISOString(),
          },
        });
      }

      return { scheduledMilestones: matched };
    });
  }

  public async getEntitlementSummary(accountId: string) {
    return this.authz.withAuthorisedTx(accountId, async ({ client, org }) => {
      const orgRes = await client.query<{
        lifecycle: string;
        trial_ends_at: Date;
        entitlement_verified_through: Date | null;
      }>(
        `SELECT lifecycle, trial_ends_at, entitlement_verified_through FROM organisations WHERE id = $1`,
        [org.orgId],
      );
      const seatRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM memberships WHERE org_id = $1 AND state = 'active'`,
        [org.orgId],
      );
      const activeSeats = Number(seatRes.rows[0]?.cnt ?? 1);
      const band = evaluateCommercialSeatBand(activeSeats);
      const orgRow = orgRes.rows[0]!;
      return {
        orgId: org.orgId,
        lifecycle: orgRow.lifecycle,
        activeMemberCount: activeSeats,
        seatBand: band,
        trialEndsAtIso: orgRow.trial_ends_at.toISOString(),
        entitlementVerifiedThroughIso: orgRow.entitlement_verified_through?.toISOString() ?? null,
      };
    });
  }
}

@Controller('v1/billing')
export class SubscriptionBillingController {
  constructor(private readonly billingService: SubscriptionBillingService) {}

  @Post('webhooks/stripe')
  @HttpCode(200)
  public async handleStripeWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') stripeSignature = '',
    @Body() parsedBody: unknown,
  ) {
    const rawBody =
      req.rawBody ??
      Buffer.from(typeof parsedBody === 'string' ? parsedBody : JSON.stringify(parsedBody ?? {}), 'utf8');
    return this.billingService.processStripeWebhook({
      rawBody,
      signatureHeader: stripeSignature,
    });
  }

  @Get('entitlement')
  @UseGuards(SessionAuthGuard)
  public async getEntitlement(@AuthCtx() auth: AuthenticatedRequestContext) {
    return this.billingService.getEntitlementSummary(auth.accountId);
  }
}

@Module({
  controllers: [SubscriptionBillingController],
  providers: [
    EntitlementEvaluationService,
    StripeWebhookAdapter,
    { provide: BILLING_PROVIDER_PORT, useExisting: StripeWebhookAdapter },
    SubscriptionBillingService,
  ],
  exports: [
    EntitlementEvaluationService,
    StripeWebhookAdapter,
    BILLING_PROVIDER_PORT,
    SubscriptionBillingService,
  ],
})
export class SubscriptionBillingModule {}
