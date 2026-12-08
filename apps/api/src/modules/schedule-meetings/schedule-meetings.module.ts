import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Post,
  UseGuards,
} from '@nestjs/common';
import { DomainError } from '@cwos/domain';
import {
  ExternalRsvpRespondRequestSchema,
  IssueExternalRsvpRequestSchema,
  type ExternalRsvpRespondRequest,
  type IssueExternalRsvpRequest,
} from '@cwos/api-contracts';
import { PostgresDatabase } from '@cwos/database';
import { AuthCtx, type AuthenticatedRequestContext, SessionAuthGuard } from '../../common/auth-context.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';

export interface CalendarInvitationAdapterPort {
  sendStandardsInvite(params: {
    readonly scheduledItemId: string;
    readonly recipientEmail: string;
    readonly icsPayload: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly acceptedByRelay: boolean }>;
}

export const CALENDAR_INVITATION_PORT = Symbol('CWOS_CALENDAR_INVITATION_PORT');

function formatIcalUtc(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    throw new DomainError('VALIDATION_ERROR', `Invalid calendar timestamp: ${iso}`, 400);
  }
  return dt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function escapeIcalText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/**
 * Generates RFC 5545 / RFC 5546 standards-compliant iCalendar (`METHOD:REQUEST` or `METHOD:CANCEL`) payload.
 */
export function buildIcalendarInvite(params: {
  readonly uid: string;
  readonly sequence: number;
  readonly method: 'REQUEST' | 'CANCEL';
  readonly summary: string;
  readonly description?: string | null;
  readonly startsAtIso: string;
  readonly endsAtIso: string;
  readonly organizerEmail: string;
  readonly attendeeEmails: readonly string[];
}): string {
  const dtStamp = formatIcalUtc(new Date().toISOString());
  const dtStart = formatIcalUtc(params.startsAtIso);
  const dtEnd = formatIcalUtc(params.endsAtIso);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Creative Work OS//Calendar Engine//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${params.method}`,
    'BEGIN:VEVENT',
    `UID:${params.uid}`,
    `SEQUENCE:${params.sequence}`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART:${dtStart}`,
    `DTEND:${dtEnd}`,
    `ORGANIZER:mailto:${params.organizerEmail}`,
    `SUMMARY:${escapeIcalText(params.summary)}`,
    ...(params.description ? [`DESCRIPTION:${escapeIcalText(params.description)}`] : []),
    `STATUS:${params.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    ...params.attendeeEmails.map(
      (email) => `ATTENDEE;RSVP=TRUE;PARTSTAT=NEEDS-ACTION:mailto:${email}`,
    ),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

function getRsvpSigningKey(): string {
  return process.env.CALENDAR_RSVP_HMAC_SECRET || 'cwos-dev-rsvp-signing-key-phase00';
}

function signRsvpTokenEnvelope(tokenId: string, expSeconds: number, secret: string): string {
  const payload = `${tokenId}.${expSeconds}`;
  const sig = createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyRsvpTokenEnvelope(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { readonly tokenId: string; readonly expSeconds: number } | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [tokenId, expStr, sigHex] = parts as [string, string, string];
  if (!tokenId || !/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return null;
  }
  const expectedHex = createHmac('sha256', secret).update(`${tokenId}.${expStr}`).digest('hex');
  if (!timingSafeEqual(Buffer.from(sigHex, 'hex'), Buffer.from(expectedHex, 'hex'))) {
    return null;
  }
  const expSeconds = Number(expStr);
  if (nowSeconds >= expSeconds) {
    return null;
  }
  return { tokenId, expSeconds };
}

@Injectable()
export class ScheduleMeetingsService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
  ) {}

  public async issueExternalRsvpToken(params: {
    readonly accountId: string;
    readonly input: IssueExternalRsvpRequest;
    readonly secretOverride?: string;
  }): Promise<{ readonly tokenId: string; readonly signedToken: string; readonly expiresAtIso: string }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.lifecycle !== 'active') {
        throw new DomainError('ORG_RESTRICTED', 'Organisation writes are suspended.', 403);
      }

      if (params.input.projectId) {
        await this.authz.requireProjectActionInTx(
          client,
          actor,
          org,
          params.input.projectId,
          'manage_tasks_schedule_meetings',
        );
      }

      const tokenId = randomUUID();
      const expSeconds = Math.floor(Date.now() / 1000) + params.input.expiresInHours * 3600;
      const expiresAtIso = new Date(expSeconds * 1000).toISOString();
      const signedToken = signRsvpTokenEnvelope(
        tokenId,
        expSeconds,
        params.secretOverride ?? getRsvpSigningKey(),
      );
      const tokenHash = createHash('sha256').update(signedToken).digest('hex');

      await client.query(
        `INSERT INTO external_rsvp_tokens (
           id, org_id, scheduled_item_id, project_id, attendee_email, token_hash, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tokenId,
          org.orgId,
          params.input.scheduledItemId,
          params.input.projectId,
          params.input.attendeeEmail,
          tokenHash,
          expiresAtIso,
        ],
      );

      return { tokenId, signedToken, expiresAtIso };
    });
  }

  /**
   * Records external recipient RSVP via signed token WITHOUT exposing any internal project/org details (CAL-RSVP-01).
   */
  public async recordExternalRsvpResponse(params: {
    readonly input: ExternalRsvpRespondRequest;
    readonly secretOverride?: string;
  }): Promise<{ readonly accepted: true; readonly rsvpStatus: string }> {
    const parsed = verifyRsvpTokenEnvelope(
      params.input.token,
      params.secretOverride ?? getRsvpSigningKey(),
    );
    if (!parsed) {
      throw new DomainError('UNAUTHENTICATED', 'RSVP token signature invalid or expired.', 401);
    }

    const tokenHash = createHash('sha256').update(params.input.token).digest('hex');

    return this.db.withTransaction(async (client) => {
      const rowRes = await client.query<{
        id: string;
        org_id: string;
        scheduled_item_id: string;
        expires_at: Date;
      }>(
        `SELECT id, org_id, scheduled_item_id, expires_at
           FROM external_rsvp_tokens
          WHERE id = $1 AND token_hash = $2`,
        [parsed.tokenId, tokenHash],
      );
      const row = rowRes.rows[0];
      if (!row || row.expires_at.getTime() <= Date.now()) {
        throw new DomainError('UNAUTHENTICATED', 'RSVP token is unknown or expired.', 401);
      }

      await client.query(
        `UPDATE external_rsvp_tokens
            SET rsvp_status = $1, responded_at = now()
          WHERE id = $2`,
        [params.input.status, row.id],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: row.org_id,
        actorAccountId: null,
        actorMembershipId: null,
        eventType: 'schedule.external_rsvp_recorded',
        targetKind: 'scheduled_item',
        targetId: row.scheduled_item_id,
        metadata: { status: params.input.status },
      });

      return { accepted: true as const, rsvpStatus: params.input.status };
    });
  }
}

@Controller('v1/schedule')
export class ScheduleMeetingsController {
  constructor(private readonly scheduleService: ScheduleMeetingsService) {}

  @Post('rsvp/tokens')
  @UseGuards(SessionAuthGuard)
  public async issueRsvpToken(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(IssueExternalRsvpRequestSchema)) body: IssueExternalRsvpRequest,
  ) {
    return this.scheduleService.issueExternalRsvpToken({
      accountId: auth.accountId,
      input: body,
    });
  }

  @Post('rsvp/respond')
  @HttpCode(200)
  public async respondExternalRsvp(
    @Body(new ZodValidationPipe(ExternalRsvpRespondRequestSchema)) body: ExternalRsvpRespondRequest,
  ) {
    return this.scheduleService.recordExternalRsvpResponse({ input: body });
  }
}

/**
 * Module boundary: Schedule and Meetings (single scheduled_item identity, Save != Send, CAL-RSVP-01).
 */
@Module({
  controllers: [ScheduleMeetingsController],
  providers: [ScheduleMeetingsService],
  exports: [ScheduleMeetingsService],
})
export class ScheduleMeetingsModule {}
