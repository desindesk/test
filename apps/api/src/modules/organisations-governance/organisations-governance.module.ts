import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Optional,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  DomainError,
  UuidSchema,
  evaluateCommercialSeatBand,
} from '@cwos/domain';
import {
  AcceptInvitationRequestSchema,
  type AcceptInvitationRequest,
  type ActiveSeatSummaryDto,
  type ConsolidatedNotificationDto,
  CreateOrganisationRequestSchema,
  type CreateOrganisationRequest,
  type CreateOrganisationResponse,
  type GovernanceRequestDto,
  InitiateAddOwnerRequestSchema,
  type InitiateAddOwnerRequest,
  InitiatePrimaryOwnerTransferRequestSchema,
  type InitiatePrimaryOwnerTransferRequest,
  type InvitationAcceptanceResponse,
  type InvitationPreviewResponse,
  InviteMemberRequestSchema,
  type InviteMemberRequest,
  LeaveOrganisationRequestSchema,
  type LeaveOrganisationRequest,
  type ManageInvitationRowDto,
  type OwnershipGovernanceOverviewDto,
  OwnerStepDownRequestSchema,
  type OwnerStepDownRequest,
  type PendingInvitationDto,
  PrimaryOwnerOwnerActionRequestSchema,
  type PrimaryOwnerOwnerActionRequest,
  RespondGovernanceRequestSchema,
  type RespondGovernanceRequest,
  TransferPrimaryOwnerRequestSchema,
  type TransferPrimaryOwnerRequest,
  VerifiedOwnershipRecoveryRequestSchema,
  type VerifiedOwnershipRecoveryRequest,
} from '@cwos/api-contracts';
import { PostgresDatabase } from '@cwos/database';
import {
  AuthCtx,
  type AuthenticatedRequestContext,
  SessionAuthGuard,
  TOKEN_VERIFIER,
  type TokenVerifierPort,
} from '../../common/auth-context.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';
import { AuthRateLimiterService } from '../identity-accounts/rate-limiter.service.js';
import { IdentityAccountsModule } from '../identity-accounts/identity-accounts.module.js';
import { MembershipLifecycleService } from './membership-lifecycle.service.js';

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

@Injectable()
export class OrganisationsService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
    @Inject(MembershipLifecycleService) private readonly lifecycle: MembershipLifecycleService,
  ) {}

  /**
   * Creates an Organisation with Name only (Product §3A.2, Phase 01 §§14–16).
   * - Requires verified canonical account Email and zero active Organisation memberships.
   * - Supports idempotency keys so retries/timeouts recover the authoritative result safely.
   * - Atomically establishes Organisation + active Owner + Primary Owner + 30-day Trial + Audit + Outbox.
   */
  public async createOrganisation(params: {
    readonly accountId: string;
    readonly input: CreateOrganisationRequest;
  }): Promise<CreateOrganisationResponse> {
    const trimmedName = params.input.displayName.trim();
    if (!trimmedName) {
      throw new DomainError('VALIDATION_ERROR', 'Organisation name cannot be empty.', 400);
    }

    return this.db.withTransaction(async (client) => {
      // Serialise per-account concurrency on Org creation / joining
      const accRes = await client.query<{
        id: string;
        canonical_email: string;
        email_verified_at: Date | null;
        account_status: string;
      }>(
        `SELECT id, canonical_email, email_verified_at, account_status
           FROM accounts
          WHERE id = $1
          FOR UPDATE`,
        [params.accountId],
      );
      const account = accRes.rows[0];
      if (!account || account.account_status !== 'active') {
        throw new DomainError('UNAUTHENTICATED', 'Account is not active.', 401);
      }
      if (!account.email_verified_at) {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Verify your email address before creating an Organisation.',
          412,
        );
      }

      if (params.input.idempotencyKey) {
        const idemRes = await client.query<{
          response_payload: CreateOrganisationResponse;
        }>(
          `SELECT response_payload
             FROM org_creation_idempotency
            WHERE account_id = $1 AND idempotency_key = $2`,
          [params.accountId, params.input.idempotencyKey],
        );
        if (idemRes.rows[0]) {
          return {
            ...idemRes.rows[0].response_payload,
            idempotentReplay: true,
          };
        }
      }

      const existingActive = await client.query<{
        id: string;
        org_id: string;
        lifecycle: string;
      }>(
        `SELECT m.id, m.org_id, o.lifecycle
           FROM memberships m
           JOIN organisations o ON o.id = m.org_id
          WHERE m.account_id = $1 AND m.state = 'active'
          LIMIT 1`,
        [params.accountId],
      );
      if (existingActive.rows[0] && existingActive.rows[0].lifecycle !== 'deleted') {
        throw new DomainError(
          'DOMAIN_RULE_VIOLATION',
          'Account already has an active Organisation membership in MVP.',
          422,
          { existingOrganisationId: existingActive.rows[0].org_id },
        );
      }

      const orgId = randomUUID();
      const membershipId = randomUUID();

      const orgRes = await client.query<{ trial_ends_at: Date }>(
        `INSERT INTO organisations (id, display_name, lifecycle, primary_owner_membership_id)
         VALUES ($1, $2, 'active', $3)
         RETURNING trial_ends_at`,
        [orgId, trimmedName, membershipId],
      );

      await client.query(
        `INSERT INTO memberships (id, org_id, account_id, role, state, activation_generation)
         VALUES ($1, $2, $3, 'owner', 'active', 1)`,
        [membershipId, orgId, params.accountId],
      );

      const trialEndsAt = orgRes.rows[0]?.trial_ends_at ?? new Date(Date.now() + 30 * 86400 * 1000);
      const seatBand = evaluateCommercialSeatBand(1);

      await client.query(
        `INSERT INTO organisation_subscriptions (
           org_id, status, seat_band, current_period_end
         ) VALUES ($1, 'trialing', $2, $3)`,
        [orgId, seatBand.band, trialEndsAt],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId,
        actorAccountId: params.accountId,
        actorMembershipId: membershipId,
        eventType: 'organisation.created',
        targetKind: 'organisation',
        targetId: orgId,
        metadata: {
          displayName: trimmedName,
          trialDays: 30,
          trialEndsAtIso: trialEndsAt.toISOString(),
        },
      });

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId,
        topic: 'org.trial_started',
        idempotencyKey: `org-trial-started:${orgId}`,
        payload: {
          orgId,
          primaryOwnerAccountId: params.accountId,
          trialEndsAtIso: trialEndsAt.toISOString(),
          seatBand: seatBand.band,
        },
      });

      const response: CreateOrganisationResponse = {
        organisationId: orgId,
        displayName: trimmedName,
        lifecycle: 'active',
        primaryOwnerMembershipId: membershipId,
        role: 'owner',
        activationGeneration: 1,
        trialEndsAtIso: trialEndsAt.toISOString(),
      };

      if (params.input.idempotencyKey) {
        await client.query(
          `INSERT INTO org_creation_idempotency (account_id, idempotency_key, org_id, response_payload)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [params.accountId, params.input.idempotencyKey, orgId, JSON.stringify(response)],
        );
      }

      return response;
    });
  }

  /**
   * Atomically transfers Primary Ownership from current Primary Owner to an accepted active Member/Owner.
   * Former Primary Owner remains an ordinary Owner (Product §3A.6).
   */
  public async transferPrimaryOwner(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly input: TransferPrimaryOwnerRequest;
  }): Promise<{ readonly primaryOwnerMembershipId: string }> {
    if (!params.input.acceptedByTarget) {
      throw new DomainError(
        'PRECONDITION_FAILED',
        'Recipient acceptance is required before transferring Primary Ownership.',
        412,
      );
    }

    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        this.authz.requireOrganisationAction(actor, org, 'transfer_primary_ownership');

        const targetRes = await client.query<{
          id: string;
          org_id: string;
          role: 'member' | 'admin' | 'owner';
          state: 'active' | 'former';
        }>(
          `SELECT id, org_id, role, state
             FROM memberships
            WHERE id = $1 AND org_id = $2
            FOR UPDATE`,
          [params.input.targetMembershipId, org.orgId],
        );

        const target = targetRes.rows[0];
        if (!target || target.state !== 'active') {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Successor must be an active Member of this Organisation.',
            412,
          );
        }

        if (target.role !== 'owner') {
          await client.query(`UPDATE memberships SET role = 'owner' WHERE id = $1`, [target.id]);
        }

        await client.query(
          `UPDATE organisations
              SET primary_owner_membership_id = $1,
                  row_revision = row_revision + 1
            WHERE id = $2`,
          [target.id, org.orgId],
        );

        await this.auditJobs.recordAuditInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          eventType: 'organisation.primary_owner_transferred',
          targetKind: 'membership',
          targetId: target.id,
          metadata: { previousPrimaryOwnerMembershipId: actor.membershipId },
        });

        return { primaryOwnerMembershipId: target.id };
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Lists Owners and pending governance requests strictly for current Owners (Product §3A.6, UX §10.5).
   */
  public async getOwnershipGovernanceOverview(params: {
    readonly accountId: string;
    readonly orgId: string;
  }): Promise<OwnershipGovernanceOverviewDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      if (actor.role !== 'owner') {
        throw new DomainError('FORBIDDEN', 'Organisation Management is restricted to Owners.', 403);
      }

      const ownersRes = await client.query<{
        id: string;
        account_id: string;
        display_name: string;
        canonical_email: string;
      }>(
        `SELECT m.id, m.account_id, a.display_name, a.canonical_email
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.org_id = $1 AND m.state = 'active' AND m.role = 'owner'
          ORDER BY (m.id = $2) DESC, lower(coalesce(nullif(btrim(a.display_name), ''), a.canonical_email)) ASC`,
        [org.orgId, org.primaryOwnerMembershipId],
      );

      const reqsRes = await client.query<{
        id: string;
        request_kind: GovernanceRequestDto['requestKind'];
        status: GovernanceRequestDto['status'];
        initiated_by_membership_id: string;
        target_membership_id: string | null;
        created_at: Date;
        expires_at: Date;
      }>(
        `SELECT id, request_kind, status, initiated_by_membership_id, target_membership_id, created_at, expires_at
           FROM ownership_governance_requests
          WHERE org_id = $1 AND status = 'pending' AND expires_at > now()
          ORDER BY created_at DESC`,
        [org.orgId],
      );

      return {
        orgId: org.orgId,
        primaryOwnerMembershipId: org.primaryOwnerMembershipId,
        owners: ownersRes.rows.map((o) => ({
          membershipId: o.id,
          accountId: o.account_id,
          displayName: o.display_name.trim() || o.canonical_email,
          canonicalEmail: o.canonical_email,
          isPrimaryOwner: o.id === org.primaryOwnerMembershipId,
        })),
        pendingRequests: reqsRes.rows.map((r) => ({
          requestId: r.id,
          requestKind: r.request_kind,
          status: r.status,
          initiatedByMembershipId: r.initiated_by_membership_id,
          targetMembershipId: r.target_membership_id,
          createdAtIso: r.created_at.toISOString(),
          expiresAtIso: r.expires_at.toISOString(),
        })),
      };
    });
  }

  /**
   * Any current Owner initiates Add Owner (with reauth + recipient acceptance required before grant).
   */
  public async initiateAddOwner(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly input: InitiateAddOwnerRequest;
  }): Promise<GovernanceRequestDto> {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        this.authz.requireOrganisationAction(actor, org, 'initiate_add_owner');

        const targetRes = await client.query<{
          id: string;
          account_id: string;
          role: 'member' | 'admin' | 'owner';
          state: 'active' | 'former';
          activation_generation: string;
          display_name: string;
          canonical_email: string;
        }>(
          `SELECT m.id, m.account_id, m.role, m.state, m.activation_generation::text,
                  a.display_name, a.canonical_email
             FROM memberships m
             JOIN accounts a ON a.id = m.account_id
            WHERE m.id = $1 AND m.org_id = $2
            FOR UPDATE OF m`,
          [params.input.targetMembershipId, org.orgId],
        );
        const target = targetRes.rows[0];
        if (!target || target.state !== 'active') {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Target must be an active Member of this Organisation.',
            412,
          );
        }
        if (target.role === 'owner') {
          throw new DomainError('CONFLICT', 'Selected Member is already an Owner.', 409);
        }

        const existingReq = await client.query<{ id: string }>(
          `SELECT id FROM ownership_governance_requests
            WHERE org_id = $1 AND request_kind = 'add_owner' AND target_membership_id = $2 AND status = 'pending'
              AND expires_at > now()`,
          [org.orgId, target.id],
        );
        if (existingReq.rows[0]) {
          throw new DomainError(
            'CONFLICT',
            'An Owner invitation is already pending acceptance for this Member.',
            409,
          );
        }

        const reqId = randomUUID();
        const ins = await client.query<{ created_at: Date; expires_at: Date }>(
          `INSERT INTO ownership_governance_requests (
             id, org_id, request_kind, status, initiated_by_membership_id, target_membership_id, target_generation
           ) VALUES ($1, $2, 'add_owner', 'pending', $3, $4, $5)
           RETURNING created_at, expires_at`,
          [reqId, org.orgId, actor.membershipId, target.id, Number(target.activation_generation)],
        );

        await this.auditJobs.recordAuditInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          eventType: 'ownership.add_owner_requested',
          targetKind: 'ownership_governance_request',
          targetId: reqId,
          metadata: { targetMembershipId: target.id },
        });

        await this.lifecycle.notifyAuthorisedRolesInTx(client, {
          orgId: org.orgId,
          roles: ['owner'],
          category: 'ownership_governance',
          triggerKeyBase: `add-owner-req:${reqId}`,
          title: 'Owner promotion requested',
          body: `${target.display_name.trim() || target.canonical_email} has been invited to become an Organisation Owner (awaiting acceptance).`,
          metadata: { requestId: reqId, targetMembershipId: target.id },
        });

        return {
          requestId: reqId,
          requestKind: 'add_owner' as const,
          status: 'pending' as const,
          initiatedByMembershipId: actor.membershipId,
          targetMembershipId: target.id,
          createdAtIso: ins.rows[0]!.created_at.toISOString(),
          expiresAtIso: ins.rows[0]!.expires_at.toISOString(),
        };
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Primary Owner initiates Primary Ownership transfer (recipient retains previous role until explicit acceptance).
   */
  public async initiatePrimaryOwnerTransfer(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly input: InitiatePrimaryOwnerTransferRequest;
  }): Promise<GovernanceRequestDto> {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        this.authz.requireOrganisationAction(actor, org, 'transfer_primary_ownership');

        if (params.input.targetMembershipId === actor.membershipId) {
          throw new DomainError(
            'VALIDATION_ERROR',
            'Select another active Member or Owner as the Primary Ownership successor.',
            400,
          );
        }

        const targetRes = await client.query<{
          id: string;
          state: 'active' | 'former';
          activation_generation: string;
          display_name: string;
          canonical_email: string;
        }>(
          `SELECT m.id, m.state, m.activation_generation::text, a.display_name, a.canonical_email
             FROM memberships m
             JOIN accounts a ON a.id = m.account_id
            WHERE m.id = $1 AND m.org_id = $2
            FOR UPDATE OF m`,
          [params.input.targetMembershipId, org.orgId],
        );
        const target = targetRes.rows[0];
        if (!target || target.state !== 'active') {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Successor must be an active Member or Owner of this Organisation.',
            412,
          );
        }

        // Expire stale pending requests before checking uniqueness
        await client.query(
          `UPDATE ownership_governance_requests
              SET status = 'expired'
            WHERE org_id = $1 AND request_kind = 'transfer_primary_ownership' AND status = 'pending' AND expires_at <= now()`,
          [org.orgId],
        );

        const existingTransfer = await client.query<{ id: string }>(
          `SELECT id FROM ownership_governance_requests
            WHERE org_id = $1 AND request_kind = 'transfer_primary_ownership' AND status = 'pending'`,
          [org.orgId],
        );
        if (existingTransfer.rows[0]) {
          throw new DomainError(
            'CONFLICT',
            'A Primary Ownership transfer request is already pending.',
            409,
          );
        }

        const reqId = randomUUID();
        const ins = await client.query<{ created_at: Date; expires_at: Date }>(
          `INSERT INTO ownership_governance_requests (
             id, org_id, request_kind, status, initiated_by_membership_id, target_membership_id, target_generation
           ) VALUES ($1, $2, 'transfer_primary_ownership', 'pending', $3, $4, $5)
           RETURNING created_at, expires_at`,
          [reqId, org.orgId, actor.membershipId, target.id, Number(target.activation_generation)],
        );

        await this.auditJobs.recordAuditInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          eventType: 'ownership.primary_transfer_initiated',
          targetKind: 'ownership_governance_request',
          targetId: reqId,
          metadata: { targetMembershipId: target.id },
        });

        await this.lifecycle.notifyAuthorisedRolesInTx(client, {
          orgId: org.orgId,
          roles: ['owner'],
          category: 'ownership_governance',
          triggerKeyBase: `transfer-primary-init:${reqId}`,
          title: 'Primary Ownership transfer initiated',
          body: `Primary Ownership transfer to ${target.display_name.trim() || target.canonical_email} is awaiting acceptance.`,
          metadata: { requestId: reqId, targetMembershipId: target.id },
        });

        return {
          requestId: reqId,
          requestKind: 'transfer_primary_ownership' as const,
          status: 'pending' as const,
          initiatedByMembershipId: actor.membershipId,
          targetMembershipId: target.id,
          createdAtIso: ins.rows[0]!.created_at.toISOString(),
          expiresAtIso: ins.rows[0]!.expires_at.toISOString(),
        };
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Recipient accepts or declines Add Owner or Transfer Primary Ownership with fresh reauthentication.
   */
  public async respondToGovernanceRequest(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly requestId: string;
    readonly input: RespondGovernanceRequest;
  }): Promise<{ readonly status: 'completed' | 'declined'; readonly primaryOwnerMembershipId: string }> {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        if (org.lifecycle === 'restricted' || org.lifecycle === 'pending_deletion' || org.lifecycle === 'deleted') {
          if (!(org.lifecycle === 'restricted')) {
            throw new DomainError('FORBIDDEN', 'Organisation cannot process governance changes right now.', 403);
          }
        }
        if (!params.recentlyReauthenticated) {
          throw new DomainError('REAUTH_REQUIRED', 'Fresh reauthentication is required.', 401);
        }

        const orgRowRes = await client.query<{
          id: string;
          primary_owner_membership_id: string;
        }>(
          `SELECT id, primary_owner_membership_id FROM organisations WHERE id = $1 FOR UPDATE`,
          [org.orgId],
        );
        const orgRow = orgRowRes.rows[0]!;

        const reqRes = await client.query<{
          id: string;
          request_kind: 'add_owner' | 'transfer_primary_ownership' | 'primary_owner_recovery';
          status: string;
          initiated_by_membership_id: string;
          target_membership_id: string | null;
          target_generation: string | null;
          expires_at: Date;
        }>(
          `SELECT id, request_kind, status, initiated_by_membership_id, target_membership_id,
                  target_generation::text, expires_at
             FROM ownership_governance_requests
            WHERE id = $1 AND org_id = $2
            FOR UPDATE`,
          [params.requestId, org.orgId],
        );
        const reqRow = reqRes.rows[0];
        if (!reqRow || reqRow.status !== 'pending') {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Pending governance request not found.', 404);
        }
        if (reqRow.expires_at.getTime() <= Date.now()) {
          await client.query(
            `UPDATE ownership_governance_requests SET status = 'expired' WHERE id = $1`,
            [reqRow.id],
          );
          throw new DomainError('PRECONDITION_FAILED', 'Governance request has expired.', 412);
        }
        if (reqRow.request_kind === 'primary_owner_recovery') {
          throw new DomainError(
            'FORBIDDEN',
            'Verified Primary Owner recovery requests cannot be resolved via member self-response.',
            403,
          );
        }
        if (
          reqRow.target_membership_id !== actor.membershipId ||
          Number(reqRow.target_generation) !== actor.activationGeneration
        ) {
          throw new DomainError(
            'FORBIDDEN',
            'Only the active intended recipient may respond to this ownership request.',
            403,
          );
        }

        if (params.input.decision === 'decline') {
          await client.query(
            `UPDATE ownership_governance_requests
                SET status = 'declined', responded_at = now()
              WHERE id = $1`,
            [reqRow.id],
          );
          await this.auditJobs.recordAuditInTx(client, {
            orgId: org.orgId,
            actorAccountId: actor.accountId,
            actorMembershipId: actor.membershipId,
            eventType: `ownership.${reqRow.request_kind}_declined`,
            targetKind: 'ownership_governance_request',
            targetId: reqRow.id,
          });
          return {
            status: 'declined' as const,
            primaryOwnerMembershipId: orgRow.primary_owner_membership_id,
          };
        }

        if (reqRow.request_kind === 'add_owner') {
          if (org.lifecycle === 'restricted') {
            throw new DomainError('ORG_RESTRICTED', 'Organisation is read-only.', 403);
          }
          await client.query(
            `UPDATE memberships SET role = 'owner', row_revision = row_revision + 1 WHERE id = $1`,
            [actor.membershipId],
          );
          await client.query(
            `UPDATE ownership_governance_requests
                SET status = 'completed', responded_at = now(), completed_at = now()
              WHERE id = $1`,
            [reqRow.id],
          );
          await this.lifecycle.recordAccessInvalidationInTx(client, {
            orgId: org.orgId,
            accountId: actor.accountId,
            membershipId: actor.membershipId,
            previousGeneration: actor.activationGeneration,
            newGeneration: actor.activationGeneration,
            reason: 'role_changed',
          });
          await this.auditJobs.recordAuditInTx(client, {
            orgId: org.orgId,
            actorAccountId: actor.accountId,
            actorMembershipId: actor.membershipId,
            eventType: 'ownership.owner_added',
            targetKind: 'membership',
            targetId: actor.membershipId,
            metadata: { requestId: reqRow.id, initiatedByMembershipId: reqRow.initiated_by_membership_id },
          });
          await this.lifecycle.notifyAuthorisedRolesInTx(client, {
            orgId: org.orgId,
            roles: ['owner'],
            category: 'ownership_governance',
            triggerKeyBase: `owner-added:${reqRow.id}`,
            title: 'New Organisation Owner added',
            body: 'An active Member accepted Owner role and now holds Organisation Owner authority.',
            metadata: { membershipId: actor.membershipId, requestId: reqRow.id },
          });

          return {
            status: 'completed' as const,
            primaryOwnerMembershipId: orgRow.primary_owner_membership_id,
          };
        }

        if (reqRow.request_kind === 'transfer_primary_ownership') {
          if (orgRow.primary_owner_membership_id !== reqRow.initiated_by_membership_id) {
            await client.query(
              `UPDATE ownership_governance_requests SET status = 'cancelled' WHERE id = $1`,
              [reqRow.id],
            );
            throw new DomainError(
              'CONFLICT',
              'Primary Owner changed before acceptance; transfer request was cancelled.',
              409,
            );
          }

          if (actor.role !== 'owner') {
            await client.query(
              `UPDATE memberships SET role = 'owner', row_revision = row_revision + 1 WHERE id = $1`,
              [actor.membershipId],
            );
          }
          await client.query(
            `UPDATE organisations
                SET primary_owner_membership_id = $1,
                    row_revision = row_revision + 1
              WHERE id = $2`,
            [actor.membershipId, org.orgId],
          );
          await client.query(
            `UPDATE ownership_governance_requests
                SET status = 'completed', responded_at = now(), completed_at = now()
              WHERE id = $1`,
            [reqRow.id],
          );

          await this.auditJobs.recordAuditInTx(client, {
            orgId: org.orgId,
            actorAccountId: actor.accountId,
            actorMembershipId: actor.membershipId,
            eventType: 'organisation.primary_owner_transferred',
            targetKind: 'membership',
            targetId: actor.membershipId,
            metadata: {
              requestId: reqRow.id,
              previousPrimaryOwnerMembershipId: reqRow.initiated_by_membership_id,
            },
          });
          await this.lifecycle.notifyAuthorisedRolesInTx(client, {
            orgId: org.orgId,
            roles: ['owner'],
            category: 'ownership_governance',
            triggerKeyBase: `primary-transferred:${reqRow.id}`,
            title: 'Primary Ownership transferred',
            body: 'Primary Ownership was transferred cleanly; the previous Primary Owner remains an ordinary Owner.',
            metadata: {
              newPrimaryOwnerMembershipId: actor.membershipId,
              previousPrimaryOwnerMembershipId: reqRow.initiated_by_membership_id,
            },
          });

          return {
            status: 'completed' as const,
            primaryOwnerMembershipId: actor.membershipId,
          };
        }

        throw new DomainError('VALIDATION_ERROR', 'Unsupported governance request kind.', 400);
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Ordinary non-primary Owner voluntarily steps down (requires fresh reauth; blocked for Primary Owner).
   */
  public async voluntaryOwnerStepDown(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly input: OwnerStepDownRequest;
  }): Promise<{ readonly membershipId: string; readonly newRole: 'member' | 'admin' }> {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        this.authz.requireOrganisationAction(actor, org, 'voluntary_owner_step_down');

        await client.query(
          `UPDATE memberships
              SET role = $2, row_revision = row_revision + 1
            WHERE id = $1`,
          [actor.membershipId, params.input.targetRole],
        );

        await this.lifecycle.recordAccessInvalidationInTx(client, {
          orgId: org.orgId,
          accountId: actor.accountId,
          membershipId: actor.membershipId,
          previousGeneration: actor.activationGeneration,
          newGeneration: actor.activationGeneration,
          reason: 'owner_demoted',
        });

        await this.auditJobs.recordAuditInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          eventType: 'ownership.voluntary_step_down',
          targetKind: 'membership',
          targetId: actor.membershipId,
          metadata: { newRole: params.input.targetRole },
        });

        await this.lifecycle.notifyAuthorisedRolesInTx(client, {
          orgId: org.orgId,
          roles: ['owner'],
          category: 'ownership_governance',
          triggerKeyBase: `step-down:${actor.membershipId}:${Date.now()}`,
          title: 'Owner stepped down voluntarily',
          body: `An Owner stepped down to ${params.input.targetRole}.`,
          metadata: { membershipId: actor.membershipId, newRole: params.input.targetRole },
        });

        return { membershipId: actor.membershipId, newRole: params.input.targetRole };
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Primary Owner demotes another Owner to Member (retains membership & preserves independent grants/Teams).
   */
  public async primaryOwnerDemoteOwner(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly targetMembershipId: string;
    readonly _input: PrimaryOwnerOwnerActionRequest;
  }): Promise<{ readonly membershipId: string; readonly newRole: 'member' }> {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        this.authz.requireOrganisationAction(actor, org, 'remove_or_demote_other_owner');

        if (params.targetMembershipId === actor.membershipId) {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Primary Owner cannot demote self; complete an accepted transfer first.',
            412,
          );
        }

        const targetRes = await client.query<{
          id: string;
          account_id: string;
          role: 'member' | 'admin' | 'owner';
          state: 'active' | 'former';
          activation_generation: string;
        }>(
          `SELECT id, account_id, role, state, activation_generation::text
             FROM memberships
            WHERE id = $1 AND org_id = $2
            FOR UPDATE`,
          [params.targetMembershipId, org.orgId],
        );
        const target = targetRes.rows[0];
        if (!target || target.state !== 'active' || target.role !== 'owner') {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Target must be another active Owner in this Organisation.',
            412,
          );
        }

        await client.query(
          `UPDATE memberships
              SET role = 'member', row_revision = row_revision + 1
            WHERE id = $1`,
          [target.id],
        );

        await this.lifecycle.recordAccessInvalidationInTx(client, {
          orgId: org.orgId,
          accountId: target.account_id,
          membershipId: target.id,
          previousGeneration: Number(target.activation_generation),
          newGeneration: Number(target.activation_generation),
          reason: 'owner_demoted',
        });

        await this.auditJobs.recordAuditInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          eventType: 'ownership.owner_demoted',
          targetKind: 'membership',
          targetId: target.id,
        });

        await this.lifecycle.notifyAuthorisedRolesInTx(client, {
          orgId: org.orgId,
          roles: ['owner'],
          category: 'ownership_governance',
          triggerKeyBase: `owner-demoted:${target.id}:${Date.now()}`,
          title: 'Owner authority removed',
          body: 'The Primary Owner demoted an Owner to ordinary Member.',
          metadata: { targetMembershipId: target.id },
        });

        return { membershipId: target.id, newRole: 'member' as const };
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Primary Owner removes another Owner from the Organisation cleanly via authoritative offboarding.
   */
  public async primaryOwnerRemoveOwner(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly targetMembershipId: string;
    readonly _input: PrimaryOwnerOwnerActionRequest;
  }) {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        this.authz.requireOrganisationAction(actor, org, 'remove_or_demote_other_owner');

        if (params.targetMembershipId === actor.membershipId) {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Primary Owner cannot leave before transferring Primary Ownership.',
            412,
          );
        }

        const targetCheck = await client.query<{ role: string; state: string }>(
          `SELECT role, state FROM memberships WHERE id = $1 AND org_id = $2`,
          [params.targetMembershipId, org.orgId],
        );
        const t = targetCheck.rows[0];
        if (!t || t.state !== 'active' || t.role !== 'owner') {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Target must be another active Owner in this Organisation.',
            412,
          );
        }

        return this.lifecycle.offboardMembershipInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          targetMembershipId: params.targetMembershipId,
          endedReason: 'owner_removed',
        });
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Verified Primary Owner recovery request contract when Primary Owner is unavailable (no voting/self-takeover).
   */
  public async requestVerifiedOwnershipRecovery(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly input: VerifiedOwnershipRecoveryRequest;
  }): Promise<GovernanceRequestDto> {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        if (actor.role !== 'owner' && actor.role !== 'admin') {
          throw new DomainError(
            'FORBIDDEN',
            'Only authorised Owners or Admins may submit verified Primary Owner recovery requests.',
            403,
          );
        }
        if (!params.recentlyReauthenticated) {
          throw new DomainError('REAUTH_REQUIRED', 'Fresh reauthentication is required.', 401);
        }

        const successorRes = await client.query<{
          id: string;
          state: string;
          activation_generation: string;
        }>(
          `SELECT id, state, activation_generation::text
             FROM memberships
            WHERE id = $1 AND org_id = $2`,
          [params.input.proposedSuccessorMembershipId, org.orgId],
        );
        const succ = successorRes.rows[0];
        if (!succ || succ.state !== 'active') {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Proposed successor must be an active Organisation Member.',
            412,
          );
        }

        const reqId = randomUUID();
        const ins = await client.query<{ created_at: Date; expires_at: Date }>(
          `INSERT INTO ownership_governance_requests (
             id, org_id, request_kind, status, initiated_by_membership_id,
             target_membership_id, target_generation, verification_evidence
           ) VALUES ($1, $2, 'primary_owner_recovery', 'pending', $3, $4, $5, $6::jsonb)
           RETURNING created_at, expires_at`,
          [
            reqId,
            org.orgId,
            actor.membershipId,
            succ.id,
            Number(succ.activation_generation),
            JSON.stringify({
              reasonSummary: params.input.reasonSummary,
              supportTicketRef: params.input.supportTicketRef,
            }),
          ],
        );

        await this.auditJobs.recordAuditInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          eventType: 'ownership.primary_recovery_requested',
          targetKind: 'ownership_governance_request',
          targetId: reqId,
          metadata: {
            supportTicketRef: params.input.supportTicketRef,
            proposedSuccessorMembershipId: succ.id,
          },
        });

        await this.auditJobs.enqueueOutboxInTx(client, {
          orgId: org.orgId,
          topic: 'ownership.governance_notice',
          idempotencyKey: `primary-recovery:${reqId}`,
          payload: {
            orgId: org.orgId,
            requestId: reqId,
            supportTicketRef: params.input.supportTicketRef,
          },
        });

        return {
          requestId: reqId,
          requestKind: 'primary_owner_recovery' as const,
          status: 'pending' as const,
          initiatedByMembershipId: actor.membershipId,
          targetMembershipId: succ.id,
          createdAtIso: ins.rows[0]!.created_at.toISOString(),
          expiresAtIso: ins.rows[0]!.expires_at.toISOString(),
        };
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }

  /**
   * Self-service Leave [Organisation Name] (Product §§3A.2, 3A.7, 6.1; UX §35.3).
   * - Preserves personal Creative Work OS account & private Boards.
   * - Rejects Primary Owner until accepted Primary Ownership transfer completes.
   * - Requires fresh reauthentication if caller is an ordinary Owner.
   */
  public async leaveOrganisation(params: {
    readonly accountId: string;
    readonly recentlyReauthenticated: boolean;
    readonly orgId: string;
    readonly _input: LeaveOrganisationRequest;
  }) {
    return this.authz.withAuthorisedTx(
      params.accountId,
      async ({ client, actor, org }) => {
        if (org.orgId !== params.orgId) {
          throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
        }
        this.authz.requireOrganisationAction(actor, org, 'leave_organisation');
        if (actor.role === 'owner' && !params.recentlyReauthenticated) {
          throw new DomainError(
            'REAUTH_REQUIRED',
            'Fresh reauthentication is required for Owners leaving an Organisation.',
            401,
          );
        }

        return this.lifecycle.offboardMembershipInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          targetMembershipId: actor.membershipId,
          endedReason: 'left',
        });
      },
      { recentlyReauthenticated: params.recentlyReauthenticated },
    );
  }
}

/**
 * Organisation Invitation Service (Product §3A.3, UX §41.3, Phase 01 §§17–20):
 * - Owner/Admin only; requires Email only; always creates ordinary Member without Teams/Projects/Files.
 * - Pending invitations do not consume paid seats.
 * - Acceptance verifies canonical verified Email match, handles Former Member reactivation (incrementing
 *   activation_generation without restoring prior privileges), enforces single active Org membership,
 *   and allows joining Restricted Organisations without disclosing billing reasons to the invitee.
 */
@Injectable()
export class InvitationsService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
  ) {}

  public async createInvitation(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly input: InviteMemberRequest;
  }): Promise<{
    readonly invitationId: string;
    readonly invitationToken: string;
    readonly invitedEmail: string;
    readonly status: 'pending';
    readonly expiresAtIso: string;
  }> {
    const invitedEmail = normalizeEmail(params.input.email);

    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');

      const activeMemRes = await client.query<{ id: string }>(
        `SELECT m.id
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.org_id = $1 AND m.state = 'active' AND a.canonical_email = $2
          LIMIT 1`,
        [org.orgId, invitedEmail],
      );
      if (activeMemRes.rows[0]) {
        throw new DomainError(
          'CONFLICT',
          'That verified email already belongs to an active Member of this Organisation.',
          409,
        );
      }

      // Expire any stale pending invitation past expires_at first
      await client.query(
        `UPDATE organisation_invitations
            SET status = 'expired'
          WHERE org_id = $1 AND invited_email = $2 AND status = 'pending' AND expires_at <= now()`,
        [org.orgId, invitedEmail],
      );

      const dupPending = await client.query<{ id: string }>(
        `SELECT id
           FROM organisation_invitations
          WHERE org_id = $1 AND invited_email = $2 AND status = 'pending'
          FOR UPDATE`,
        [org.orgId, invitedEmail],
      );
      if (dupPending.rows[0]) {
        throw new DomainError(
          'CONFLICT',
          'A pending invitation already exists for this email address.',
          409,
        );
      }

      const invitationId = randomUUID();
      const rawToken = randomBytes(32).toString('base64url');
      const tokenHash = sha256Hex(rawToken);
      const expiresAt = new Date(Date.now() + 14 * 86400 * 1000);

      await client.query(
        `INSERT INTO organisation_invitations (
           id, org_id, invited_email, status, invited_by_membership_id, expires_at, token_hash
         ) VALUES ($1, $2, $3, 'pending', $4, $5, $6)`,
        [invitationId, org.orgId, invitedEmail, actor.membershipId, expiresAt, tokenHash],
      );

      const orgRow = await client.query<{ display_name: string }>(
        `SELECT display_name FROM organisations WHERE id = $1`,
        [org.orgId],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'invitation.created',
        targetKind: 'organisation_invitation',
        targetId: invitationId,
        metadata: { invitedEmail },
      });

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId: org.orgId,
        topic: 'org.invitation_send',
        idempotencyKey: `invite-send:${invitationId}`,
        payload: {
          invitationId,
          orgId: org.orgId,
          organisationName: orgRow.rows[0]?.display_name ?? '',
          invitedEmail,
          invitationTokenForDelivery: rawToken,
          expiresAtIso: expiresAt.toISOString(),
        },
      });

      return {
        invitationId,
        invitationToken: rawToken,
        invitedEmail,
        status: 'pending' as const,
        expiresAtIso: expiresAt.toISOString(),
      };
    });
  }

  public async resendInvitation(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly invitationId: string;
  }): Promise<{ readonly resent: true; readonly invitationToken: string; readonly expiresAtIso: string }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');

      const invRes = await client.query<{
        id: string;
        invited_email: string;
        status: string;
      }>(
        `SELECT id, invited_email, status
           FROM organisation_invitations
          WHERE id = $1 AND org_id = $2
          FOR UPDATE`,
        [params.invitationId, org.orgId],
      );
      const inv = invRes.rows[0];
      if (!inv || (inv.status !== 'pending' && inv.status !== 'expired')) {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Only pending or expired invitations can be resent.',
          412,
        );
      }

      const rawToken = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + 14 * 86400 * 1000);
      await client.query(
        `UPDATE organisation_invitations
            SET status = 'pending',
                token_hash = $1,
                expires_at = $2,
                last_sent_at = now()
          WHERE id = $3`,
        [sha256Hex(rawToken), expiresAt, inv.id],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'invitation.resent',
        targetKind: 'organisation_invitation',
        targetId: inv.id,
      });

      const orgRow = await client.query<{ display_name: string }>(
        `SELECT display_name FROM organisations WHERE id = $1`,
        [org.orgId],
      );

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId: org.orgId,
        topic: 'org.invitation_send',
        idempotencyKey: `invite-resend:${inv.id}:${Date.now()}`,
        payload: {
          invitationId: inv.id,
          orgId: org.orgId,
          organisationName: orgRow.rows[0]?.display_name ?? '',
          invitedEmail: inv.invited_email,
          invitationTokenForDelivery: rawToken,
          expiresAtIso: expiresAt.toISOString(),
        },
      });

      return { resent: true as const, invitationToken: rawToken, expiresAtIso: expiresAt.toISOString() };
    });
  }

  public async cancelInvitation(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly invitationId: string;
  }): Promise<{ readonly cancelled: true }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');

      const res = await client.query<{ id: string }>(
        `UPDATE organisation_invitations
            SET status = 'cancelled', cancelled_at = now()
          WHERE id = $1 AND org_id = $2 AND status = 'pending'
          RETURNING id`,
        [params.invitationId, org.orgId],
      );
      if (!res.rows[0]) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Pending invitation not found.', 404);
      }

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'invitation.cancelled',
        targetKind: 'organisation_invitation',
        targetId: params.invitationId,
      });

      return { cancelled: true as const };
    });
  }

  /**
   * Lists pending and expired Organisation invitations for Manage Members -> Invitations (Owner/Admin only).
   * Zero raw tokens or token hashes are ever returned in directory lists.
   */
  public async listInvitationsForManagement(params: {
    readonly accountId: string;
    readonly orgId: string;
  }): Promise<readonly ManageInvitationRowDto[]> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');

      await client.query(
        `UPDATE organisation_invitations
            SET status = 'expired'
          WHERE org_id = $1 AND status = 'pending' AND expires_at <= now()`,
        [org.orgId],
      );

      const res = await client.query<{
        id: string;
        invited_email: string;
        status: 'pending' | 'expired';
        created_at: Date;
        last_sent_at: Date;
        expires_at: Date;
        inviter_name: string | null;
        inviter_email: string | null;
        outbox_status: string | null;
        outbox_attempts: number | null;
      }>(
        `SELECT i.id,
                i.invited_email,
                i.status,
                i.created_at,
                i.last_sent_at,
                i.expires_at,
                a.display_name AS inviter_name,
                a.canonical_email AS inviter_email,
                ob.status AS outbox_status,
                ob.attempts AS outbox_attempts
           FROM organisation_invitations i
           LEFT JOIN memberships m ON m.id = i.invited_by_membership_id
           LEFT JOIN accounts a ON a.id = m.account_id
           LEFT JOIN LATERAL (
             SELECT status, attempts
               FROM transactional_outbox o
              WHERE o.topic = 'org.invitation_send'
                AND (o.payload->>'invitationId') = i.id::text
              ORDER BY o.created_at DESC
              LIMIT 1
           ) ob ON true
          WHERE i.org_id = $1
            AND i.status IN ('pending', 'expired')
          ORDER BY i.created_at DESC`,
        [org.orgId],
      );

      return res.rows.map((r) => {
        let outboxDeliveryStatus: ManageInvitationRowDto['outboxDeliveryStatus'] = 'queued';
        if (r.outbox_status === 'completed') {
          outboxDeliveryStatus = 'delivered';
        } else if (r.outbox_status === 'dead_letter') {
          outboxDeliveryStatus = 'failed_unconfigured';
        } else if ((r.outbox_attempts ?? 0) > 0) {
          outboxDeliveryStatus = 'retrying';
        }

        return {
          invitationId: r.id,
          invitedEmail: r.invited_email,
          status: r.status,
          invitedByDisplayName:
            (r.inviter_name && r.inviter_name.trim()) || r.inviter_email || 'Organisation Admin',
          createdAtIso: r.created_at.toISOString(),
          lastSentAtIso: r.last_sent_at.toISOString(),
          expiresAtIso: r.expires_at.toISOString(),
          outboxDeliveryStatus,
        };
      });
    });
  }

  /**
   * Lists pending invitations strictly matching the caller's verified canonical Email.
   */
  public async listPendingForAccount(accountId: string): Promise<readonly PendingInvitationDto[]> {
    const accRes = await this.db.query<{ canonical_email: string; email_verified_at: Date | null }>(
      `SELECT canonical_email, email_verified_at FROM accounts WHERE id = $1`,
      [accountId],
    );
    const acc = accRes.rows[0];
    if (!acc || !acc.email_verified_at) {
      return [];
    }

    const res = await this.db.query<{
      id: string;
      org_id: string;
      org_name: string;
      invited_email: string;
      expires_at: Date;
      created_at: Date;
    }>(
      `SELECT i.id, i.org_id, o.display_name AS org_name, i.invited_email, i.expires_at, i.created_at
         FROM organisation_invitations i
         JOIN organisations o ON o.id = i.org_id
        WHERE i.invited_email = $1
          AND i.status = 'pending'
          AND i.expires_at > now()
          AND o.lifecycle IN ('active', 'restricted')
        ORDER BY i.created_at DESC`,
      [acc.canonical_email],
    );

    return res.rows.map((r) => ({
      invitationId: r.id,
      orgId: r.org_id,
      organisationName: r.org_name,
      invitedEmail: r.invited_email,
      expiresAtIso: r.expires_at.toISOString(),
      createdAtIso: r.created_at.toISOString(),
    }));
  }

  /**
   * Privacy-safe invitation preview (Phase 01 §§18–19, UX §41.3):
   * - Never discloses Organisation name or target Email before authentication + verified identity match.
   * - Never discloses Restricted billing status.
   */
  public async previewInvitationToken(params: {
    readonly token: string;
    readonly authenticatedAccountId: string | null;
  }): Promise<InvitationPreviewResponse> {
    if (!params.token || params.token.trim().length < 16) {
      return {
        state: 'unavailable',
        message: 'This invitation link is unavailable, expired, or invalid.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    const tokenHash = sha256Hex(params.token.trim());
    const invRes = await this.db.query<{
      id: string;
      org_id: string;
      org_name: string;
      org_lifecycle: string;
      invited_email: string;
      status: string;
      expires_at: Date;
    }>(
      `SELECT i.id, i.org_id, o.display_name AS org_name, o.lifecycle AS org_lifecycle,
              i.invited_email, i.status, i.expires_at
         FROM organisation_invitations i
         JOIN organisations o ON o.id = i.org_id
        WHERE i.token_hash = $1`,
      [tokenHash],
    );
    const inv = invRes.rows[0];
    if (!inv || inv.org_lifecycle === 'deleted' || inv.org_lifecycle === 'pending_deletion') {
      return {
        state: 'unavailable',
        message: 'This invitation link is unavailable, expired, or has been cancelled.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    const expired = inv.expires_at.getTime() <= Date.now() || inv.status === 'expired';
    if (inv.status === 'cancelled' || (inv.status === 'pending' && expired)) {
      return {
        state: 'unavailable',
        message: 'This invitation has expired or been cancelled. Ask an Organisation Admin or Owner to send a new invitation.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    if (!params.authenticatedAccountId) {
      return {
        state: 'requires_auth',
        message: 'Sign in or create an account with your invited email address to review this invitation.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    const accRes = await this.db.query<{
      canonical_email: string;
      email_verified_at: Date | null;
      account_status: string;
    }>(`SELECT canonical_email, email_verified_at, account_status FROM accounts WHERE id = $1`, [
      params.authenticatedAccountId,
    ]);
    const acc = accRes.rows[0];
    if (!acc || acc.account_status !== 'active') {
      return {
        state: 'requires_auth',
        message: 'Sign in to review this invitation.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    if (!acc.email_verified_at) {
      return {
        state: 'requires_verification',
        message: 'Verify your email address before reviewing or accepting an invitation.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    if (normalizeEmail(acc.canonical_email) !== normalizeEmail(inv.invited_email)) {
      return {
        state: 'identity_mismatch',
        message:
          'This invitation was sent to a different verified email identity. Sign out or switch accounts to authenticate with the invited address.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    const activeMemRes = await this.db.query<{ org_id: string }>(
      `SELECT m.org_id
         FROM memberships m
         JOIN organisations o ON o.id = m.org_id
        WHERE m.account_id = $1 AND m.state = 'active' AND o.lifecycle <> 'deleted'
        LIMIT 1`,
      [params.authenticatedAccountId],
    );
    const activeMem = activeMemRes.rows[0];

    if (inv.status === 'accepted') {
      if (activeMem && activeMem.org_id === inv.org_id) {
        return {
          state: 'already_member',
          message: 'You are already an active Member of this Organisation.',
          invitationId: inv.id,
          organisationName: inv.org_name,
          verifiedTargetEmail: inv.invited_email,
        };
      }
      return {
        state: 'unavailable',
        message: 'This invitation is no longer active.',
        invitationId: null,
        organisationName: null,
        verifiedTargetEmail: null,
      };
    }

    if (activeMem) {
      if (activeMem.org_id === inv.org_id) {
        return {
          state: 'already_member',
          message: 'You are already an active Member of this Organisation.',
          invitationId: inv.id,
          organisationName: inv.org_name,
          verifiedTargetEmail: inv.invited_email,
        };
      }
      return {
        state: 'active_membership_conflict',
        message:
          'Your account already holds an active Organisation membership in Creative Work OS. Leave your current Organisation before accepting a different invitation.',
        invitationId: inv.id,
        organisationName: inv.org_name,
        verifiedTargetEmail: inv.invited_email,
      };
    }

    return {
      state: 'ready',
      message: `You have been invited to join ${inv.org_name} as a Member.`,
      invitationId: inv.id,
      organisationName: inv.org_name,
      verifiedTargetEmail: inv.invited_email,
    };
  }

  /**
   * Authoritative Invitation Acceptance Transaction (Product §3A.3, Phase 01 §20):
   * - Validates verified Email match, invitation status/expiry, and single-active-Org constraint.
   * - Reactivates Former Members as ordinary Members (incrementing activation_generation) without restoring old privileges.
   * - Grants ZERO Teams, Project Teams, Project rights, Task assignments, or Storage access.
   */
  public async acceptInvitation(params: {
    readonly accountId: string;
    readonly input: AcceptInvitationRequest;
  }): Promise<InvitationAcceptanceResponse> {
    return this.db.withTransaction(async (client) => {
      const accRes = await client.query<{
        id: string;
        canonical_email: string;
        email_verified_at: Date | null;
        account_status: string;
      }>(
        `SELECT id, canonical_email, email_verified_at, account_status
           FROM accounts WHERE id = $1 FOR UPDATE`,
        [params.accountId],
      );
      const account = accRes.rows[0];
      if (!account || account.account_status !== 'active') {
        throw new DomainError('UNAUTHENTICATED', 'Account unavailable.', 401);
      }
      if (!account.email_verified_at) {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Verify your email address before accepting an invitation.',
          412,
        );
      }

      const invRes = params.input.token
        ? await client.query<{
            id: string;
            org_id: string;
            invited_email: string;
            status: string;
            expires_at: Date;
          }>(
            `SELECT id, org_id, invited_email, status, expires_at
               FROM organisation_invitations
              WHERE token_hash = $1
              FOR UPDATE`,
            [sha256Hex(params.input.token.trim())],
          )
        : await client.query<{
            id: string;
            org_id: string;
            invited_email: string;
            status: string;
            expires_at: Date;
          }>(
            `SELECT id, org_id, invited_email, status, expires_at
               FROM organisation_invitations
              WHERE id = $1
              FOR UPDATE`,
            [params.input.invitationId],
          );

      const inv = invRes.rows[0];
      if (!inv) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Invitation unavailable.', 404);
      }

      if (normalizeEmail(account.canonical_email) !== normalizeEmail(inv.invited_email)) {
        throw new DomainError(
          'FORBIDDEN',
          'This invitation belongs to a different verified email address.',
          403,
        );
      }

      const orgRes = await client.query<{
        lifecycle: 'active' | 'restricted' | 'pending_deletion' | 'deleted';
      }>(`SELECT lifecycle FROM organisations WHERE id = $1 FOR UPDATE`, [inv.org_id]);
      const org = orgRes.rows[0];
      if (!org || org.lifecycle === 'pending_deletion' || org.lifecycle === 'deleted') {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'This Organisation is not accepting invitations.',
          412,
        );
      }

      // Check existing active membership across all Organisations
      const activeMemRes = await client.query<{
        id: string;
        org_id: string;
        role: 'member' | 'admin' | 'owner';
        activation_generation: string;
      }>(
        `SELECT m.id, m.org_id, m.role, m.activation_generation::text
           FROM memberships m
           JOIN organisations o ON o.id = m.org_id
          WHERE m.account_id = $1 AND m.state = 'active' AND o.lifecycle <> 'deleted'
          FOR UPDATE`,
        [params.accountId],
      );
      const existingActive = activeMemRes.rows[0];

      if (inv.status === 'accepted') {
        if (existingActive && existingActive.org_id === inv.org_id) {
          return {
            accepted: true,
            outcome: 'already_member',
            organisationId: inv.org_id,
            membershipId: existingActive.id,
            role: existingActive.role,
            activationGeneration: Number(existingActive.activation_generation),
            orgLifecycle: org.lifecycle,
          };
        }
        throw new DomainError(
          'PRECONDITION_FAILED',
          'This invitation has already been used.',
          412,
        );
      }

      if (inv.status === 'cancelled') {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'This invitation has been cancelled. Request a new invitation from an Admin or Owner.',
          412,
        );
      }

      if (inv.status === 'expired' || inv.expires_at.getTime() <= Date.now()) {
        await client.query(`UPDATE organisation_invitations SET status = 'expired' WHERE id = $1`, [
          inv.id,
        ]);
        throw new DomainError(
          'PRECONDITION_FAILED',
          'This invitation has expired. Request a new invitation from an Admin or Owner.',
          412,
        );
      }

      if (existingActive) {
        if (existingActive.org_id === inv.org_id) {
          await client.query(
            `UPDATE organisation_invitations
                SET status = 'accepted', accepted_at = now(), accepted_by_membership_id = $2
              WHERE id = $1`,
            [inv.id, existingActive.id],
          );
          return {
            accepted: true,
            outcome: 'already_member',
            organisationId: inv.org_id,
            membershipId: existingActive.id,
            role: existingActive.role,
            activationGeneration: Number(existingActive.activation_generation),
            orgLifecycle: org.lifecycle,
          };
        }

        throw new DomainError(
          'CONFLICT',
          'Your account already has an active membership in another Organisation.',
          409,
          { code: 'ACTIVE_MEMBERSHIP_CONFLICT' },
        );
      }

      // Check for historical Former Member row in THIS Organisation
      const priorFormerRes = await client.query<{
        id: string;
        activation_generation: string;
      }>(
        `SELECT id, activation_generation::text
           FROM memberships
          WHERE org_id = $1 AND account_id = $2
          FOR UPDATE`,
        [inv.org_id, params.accountId],
      );
      const priorFormer = priorFormerRes.rows[0];

      let membershipId: string;
      let nextGeneration: number;
      let outcome: 'joined_new' | 'reactivated_former';

      if (priorFormer) {
        // Reactivate Former Member strictly as ordinary 'member' with incremented generation
        nextGeneration = Number(priorFormer.activation_generation) + 1;
        membershipId = priorFormer.id;
        outcome = 'reactivated_former';
        await client.query(
          `UPDATE memberships
              SET state = 'active',
                  role = 'member',
                  activation_generation = $2,
                  joined_at = now(),
                  ended_at = NULL,
                  ended_reason = NULL,
                  row_revision = row_revision + 1
            WHERE id = $1`,
          [membershipId, nextGeneration],
        );
      } else {
        membershipId = randomUUID();
        nextGeneration = 1;
        outcome = 'joined_new';
        await client.query(
          `INSERT INTO memberships (id, org_id, account_id, role, state, activation_generation)
           VALUES ($1, $2, $3, 'member', 'active', 1)`,
          [membershipId, inv.org_id, params.accountId],
        );
      }

      await client.query(
        `UPDATE organisation_invitations
            SET status = 'accepted',
                accepted_at = now(),
                accepted_by_membership_id = $2
          WHERE id = $1`,
        [inv.id, membershipId],
      );

      // Update active seat count & seat band in organisation_subscriptions
      const seatCountRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM memberships WHERE org_id = $1 AND state = 'active'`,
        [inv.org_id],
      );
      const activeSeats = Number(seatCountRes.rows[0]?.cnt ?? 1);
      const seatBand = evaluateCommercialSeatBand(activeSeats);

      await client.query(
        `INSERT INTO organisation_subscriptions (org_id, status, seat_band)
         VALUES ($1, 'trialing', $2)
         ON CONFLICT (org_id) DO UPDATE SET seat_band = excluded.seat_band`,
        [inv.org_id, seatBand.band],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: inv.org_id,
        actorAccountId: params.accountId,
        actorMembershipId: membershipId,
        eventType: outcome === 'reactivated_former' ? 'membership.reactivated' : 'membership.joined',
        targetKind: 'membership',
        targetId: membershipId,
        metadata: {
          invitationId: inv.id,
          activationGeneration: nextGeneration,
          activeSeatsAfter: activeSeats,
          seatBandAfter: seatBand.band,
        },
      });

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId: inv.org_id,
        topic: 'billing.seat_count_changed',
        idempotencyKey: `seat-change:${inv.org_id}:${membershipId}:g${nextGeneration}`,
        payload: {
          orgId: inv.org_id,
          membershipId,
          activeMemberCount: activeSeats,
          seatBand: seatBand.band,
          requiresContactUsPricing: seatBand.requiresContactUs,
        },
      });

      return {
        accepted: true,
        outcome,
        organisationId: inv.org_id,
        membershipId,
        role: 'member',
        activationGeneration: nextGeneration,
        orgLifecycle: org.lifecycle,
      };
    });
  }
}

@Controller('v1/orgs')
@UseGuards(SessionAuthGuard)
export class OrganisationsController {
  constructor(
    @Inject(OrganisationsService) private readonly orgService: OrganisationsService,
    @Inject(InvitationsService) private readonly invitationsService: InvitationsService,
    @Inject(MembershipLifecycleService) private readonly lifecycleService: MembershipLifecycleService,
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
  ) {}

  @Post()
  public async create(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(CreateOrganisationRequestSchema)) body: CreateOrganisationRequest,
  ) {
    return this.orgService.createOrganisation({
      accountId: auth.accountId,
      input: body,
    });
  }

  @Get('current')
  public async getCurrent(@AuthCtx() auth: AuthenticatedRequestContext) {
    if (!auth.actor || !auth.org) {
      return { organisation: null };
    }
    const res = await this.db.query<{
      id: string;
      display_name: string;
      lifecycle: string;
      primary_owner_membership_id: string;
      trial_ends_at: Date;
      entitlement_verified_through: Date | null;
    }>(
      `SELECT id, display_name, lifecycle, primary_owner_membership_id, trial_ends_at, entitlement_verified_through
         FROM organisations WHERE id = $1`,
      [auth.org.orgId],
    );
    const org = res.rows[0];
    if (!org) {
      return { organisation: null };
    }
    return {
      organisation: {
        id: org.id,
        displayName: org.display_name,
        lifecycle: org.lifecycle,
        isCurrentUserPrimaryOwner: auth.actor.isPrimaryOwner,
        currentUserRole: auth.actor.role,
        trialEndsAtIso: org.trial_ends_at.toISOString(),
        entitlementVerifiedThroughIso: org.entitlement_verified_through?.toISOString() ?? null,
      },
    };
  }

  @Post(':orgId/primary-owner/transfer')
  public async transferPrimaryOwner(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(TransferPrimaryOwnerRequestSchema)) body: TransferPrimaryOwnerRequest,
  ) {
    return this.orgService.transferPrimaryOwner({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      input: body,
    });
  }

  @Post(':orgId/invite')
  public async inviteMember(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(InviteMemberRequestSchema)) body: InviteMemberRequest,
  ) {
    return this.invitationsService.createInvitation({
      accountId: auth.accountId,
      orgId,
      input: body,
    });
  }

  @Post(':orgId/invitations/:invitationId/resend')
  @HttpCode(200)
  public async resendInvite(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('invitationId', new ZodValidationPipe(UuidSchema)) invitationId: string,
  ) {
    return this.invitationsService.resendInvitation({
      accountId: auth.accountId,
      orgId,
      invitationId,
    });
  }

  @Post(':orgId/invitations/:invitationId/cancel')
  @HttpCode(200)
  public async cancelInvite(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('invitationId', new ZodValidationPipe(UuidSchema)) invitationId: string,
  ) {
    return this.invitationsService.cancelInvitation({
      accountId: auth.accountId,
      orgId,
      invitationId,
    });
  }

  @Get(':orgId/invitations')
  public async listOrgInvitations(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
  ): Promise<{ readonly invitations: readonly ManageInvitationRowDto[] }> {
    const invitations = await this.invitationsService.listInvitationsForManagement({
      accountId: auth.accountId,
      orgId,
    });
    return { invitations };
  }

  @Get(':orgId/manage/seat-summary')
  public async getSeatSummary(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
  ): Promise<ActiveSeatSummaryDto> {
    return this.lifecycleService.getSeatSummaryForManagement({
      accountId: auth.accountId,
      orgId,
    });
  }

  @Get(':orgId/notifications')
  public async listNotifications(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
  ): Promise<{
    readonly unreadCount: number;
    readonly notifications: readonly ConsolidatedNotificationDto[];
  }> {
    return this.lifecycleService.listNotificationsForActiveMember({
      accountId: auth.accountId,
      orgId,
    });
  }

  @Post(':orgId/notifications/read-all')
  @HttpCode(200)
  public async markNotificationsRead(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
  ) {
    return this.lifecycleService.markAllNotificationsRead({
      accountId: auth.accountId,
      orgId,
    });
  }

  @Post(':orgId/leave')
  @HttpCode(200)
  public async leaveOrganisation(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(LeaveOrganisationRequestSchema)) body: LeaveOrganisationRequest,
  ) {
    return this.orgService.leaveOrganisation({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      _input: body,
    });
  }

  @Get(':orgId/ownership')
  public async getOwnershipOverview(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
  ): Promise<OwnershipGovernanceOverviewDto> {
    return this.orgService.getOwnershipGovernanceOverview({
      accountId: auth.accountId,
      orgId,
    });
  }

  @Post(':orgId/ownership/add-owner')
  @HttpCode(201)
  public async initiateAddOwner(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(InitiateAddOwnerRequestSchema)) body: InitiateAddOwnerRequest,
  ): Promise<GovernanceRequestDto> {
    return this.orgService.initiateAddOwner({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      input: body,
    });
  }

  @Post(':orgId/ownership/transfer-primary/initiate')
  @HttpCode(201)
  public async initiatePrimaryOwnerTransfer(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(InitiatePrimaryOwnerTransferRequestSchema))
    body: InitiatePrimaryOwnerTransferRequest,
  ): Promise<GovernanceRequestDto> {
    return this.orgService.initiatePrimaryOwnerTransfer({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      input: body,
    });
  }

  @Post(':orgId/ownership/requests/:requestId/respond')
  @HttpCode(200)
  public async respondGovernanceRequest(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('requestId', new ZodValidationPipe(UuidSchema)) requestId: string,
    @Body(new ZodValidationPipe(RespondGovernanceRequestSchema)) body: RespondGovernanceRequest,
  ) {
    return this.orgService.respondToGovernanceRequest({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      requestId,
      input: body,
    });
  }

  @Post(':orgId/ownership/step-down')
  @HttpCode(200)
  public async voluntaryStepDown(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(OwnerStepDownRequestSchema)) body: OwnerStepDownRequest,
  ) {
    return this.orgService.voluntaryOwnerStepDown({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      input: body,
    });
  }

  @Post(':orgId/ownership/owners/:membershipId/demote')
  @HttpCode(200)
  public async primaryDemoteOwner(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
    @Body(new ZodValidationPipe(PrimaryOwnerOwnerActionRequestSchema))
    body: PrimaryOwnerOwnerActionRequest,
  ) {
    return this.orgService.primaryOwnerDemoteOwner({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      targetMembershipId: membershipId,
      _input: body,
    });
  }

  @Post(':orgId/ownership/owners/:membershipId/remove')
  @HttpCode(200)
  public async primaryRemoveOwner(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
    @Body(new ZodValidationPipe(PrimaryOwnerOwnerActionRequestSchema))
    body: PrimaryOwnerOwnerActionRequest,
  ) {
    return this.orgService.primaryOwnerRemoveOwner({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      targetMembershipId: membershipId,
      _input: body,
    });
  }

  @Post(':orgId/ownership/recovery-requests')
  @HttpCode(201)
  public async requestOwnershipRecovery(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(VerifiedOwnershipRecoveryRequestSchema))
    body: VerifiedOwnershipRecoveryRequest,
  ): Promise<GovernanceRequestDto> {
    return this.orgService.requestVerifiedOwnershipRecovery({
      accountId: auth.accountId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      orgId,
      input: body,
    });
  }
}

@Controller('v1/invitations')
export class InvitationsController {
  constructor(
    @Inject(InvitationsService) private readonly invitationsService: InvitationsService,
    @Inject(AuthRateLimiterService) private readonly rateLimiter: AuthRateLimiterService,
    @Optional() @Inject(TOKEN_VERIFIER) private readonly tokenVerifier?: TokenVerifierPort,
  ) {}

  @Get('pending')
  @UseGuards(SessionAuthGuard)
  public async listPending(@AuthCtx() auth: AuthenticatedRequestContext) {
    const invitations = await this.invitationsService.listPendingForAccount(auth.accountId);
    return { invitations };
  }

  @Get('preview')
  public async preview(
    @Req() req: Request,
    @Query('token') token = '',
  ) {
    this.rateLimiter.checkOrThrow({
      key: `invite-preview:${req.ip || 'unknown'}`,
      maxRequests: 30,
      windowMs: 60_000,
    });
    const caller = this.tokenVerifier
      ? await this.tokenVerifier.verifyRequest(req).catch(() => null)
      : null;
    return this.invitationsService.previewInvitationToken({
      token,
      authenticatedAccountId: caller?.accountId ?? null,
    });
  }

  @Post('accept')
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  public async accept(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(AcceptInvitationRequestSchema)) body: AcceptInvitationRequest,
  ) {
    return this.invitationsService.acceptInvitation({
      accountId: auth.accountId,
      input: body,
    });
  }
}

@Module({
  imports: [IdentityAccountsModule],
  controllers: [OrganisationsController, InvitationsController],
  providers: [OrganisationsService, InvitationsService, MembershipLifecycleService],
  exports: [OrganisationsService, InvitationsService, MembershipLifecycleService],
})
export class OrganisationsGovernanceModule {}
