import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Post, Query, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  DomainError,
  type OfflineWorkspaceLease,
  type OrganisationPolicyState,
  type PolicyActor,
  computeOfflineLeaseExpiryIso,
  evaluateEffectiveProjectAccess,
  evaluateProjectAction,
} from '@cwos/domain';
import {
  QuarantineEvaluateRequestSchema,
  type QuarantineEvaluateRequest,
  type QuarantineEvaluateResponse,
  type QuarantineEvaluationItem,
  SYNC_PROTOCOL_VERSION,
  SyncPullRequestSchema,
  SyncPushRequestSchema,
  type SyncBootstrapResponse,
  type SyncDeltaEntry,
  type SyncOperation,
  type SyncPullRequest,
  type SyncPullResponse,
  type SyncPushOperationResult,
  type SyncPushRequest,
  type SyncPushResponse,
  computeCanonicalPayloadDigest,
} from '@cwos/sync-contracts';
import { IssueOfflineLeaseRequestSchema, type IssueOfflineLeaseRequest } from '@cwos/api-contracts';
import { PostgresDatabase } from '@cwos/database';
import { AuthCtx, type AuthenticatedRequestContext, SessionAuthGuard } from '../../common/auth-context.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';

@Injectable()
export class SyncService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
  ) {}

  /**
   * Issues or renews a SEC-OFF-01 offline workspace lease (14 days from online validation,
   * bounded by last verified entitlement end).
   */
  public async issueOfflineLease(params: {
    readonly accountId: string;
    readonly deviceId: string;
  }): Promise<OfflineWorkspaceLease> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.lifecycle === 'deleted' || org.lifecycle === 'pending_deletion') {
        throw new DomainError('FORBIDDEN', 'Cannot issue lease for inactive Organisation.', 403);
      }

      const orgRes = await client.query<{
        trial_ends_at: Date;
        entitlement_verified_through: Date | null;
      }>(
        `SELECT trial_ends_at, entitlement_verified_through FROM organisations WHERE id = $1`,
        [org.orgId],
      );
      const row = orgRes.rows[0]!;
      const entitlementDate = row.entitlement_verified_through ?? row.trial_ends_at;
      const issuedAtIso = new Date().toISOString();
      const entitlementIso = entitlementDate ? entitlementDate.toISOString() : null;
      const expiresAtIso = computeOfflineLeaseExpiryIso(issuedAtIso, entitlementIso);
      const leaseId = randomUUID();

      await client.query(
        `INSERT INTO offline_workspace_leases (
           lease_id, account_id, org_id, membership_id, activation_generation,
           device_id, issued_at, expires_at, entitlement_verified_through,
           authorization_epoch, signature_key_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 'phase00-server-lease-v1')`,
        [
          leaseId,
          actor.accountId,
          actor.orgId,
          actor.membershipId,
          actor.activationGeneration,
          params.deviceId,
          issuedAtIso,
          expiresAtIso,
          entitlementIso,
        ],
      );

      return {
        leaseId,
        accountId: actor.accountId,
        orgId: actor.orgId,
        membershipId: actor.membershipId,
        activationGeneration: actor.activationGeneration,
        deviceId: params.deviceId,
        issuedAtIso,
        expiresAtIso,
        entitlementVerifiedThroughIso: entitlementIso,
        authorizationEpoch: 1,
        signatureKeyId: 'phase00-server-lease-v1',
      };
    });
  }

  /**
   * Server Sync Admission Pipeline (Technical Spec §35.2):
   * - Validates actor, active membership generation, org entitlement, and operation scope
   * - Checks (issuer_account_id, device_id, op_id) idempotency ledger + payload digest
   * - Rejects tampered op reuse with different payload digest
   * - Enforces optimistic row_revision concurrency; preserves explicit conflict records (never blind LWW)
   * - Atomically commits aggregate, sync_change_log, idempotency ledger, audit, and outbox
   */
  public async pushOperations(params: {
    readonly accountId: string;
    readonly request: SyncPushRequest;
  }): Promise<SyncPushResponse> {
    const results: SyncPushOperationResult[] = [];
    let latestCursor: string | null = null;

    for (const op of params.request.operations) {
      const { result, cursor } = await this.processSingleOperation(params.accountId, op);
      results.push(result);
      if (cursor) {
        latestCursor = cursor;
      }
    }

    return {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      serverTimeIso: new Date().toISOString(),
      results,
      nextPullHint: latestCursor,
    };
  }

  private async processSingleOperation(
    authenticatedAccountId: string,
    op: SyncOperation,
  ): Promise<{ readonly result: SyncPushOperationResult; readonly cursor: string | null }> {
    const payloadDigest = await computeCanonicalPayloadDigest({
      recordKind: op.recordKind,
      recordId: op.recordId,
      baseRevision: op.baseRevision,
      change: op.change,
      dependsOn: op.dependsOn,
      schemaVersion: op.schemaVersion,
    });

    return this.db.withTransaction(async (client) => {
      // 1. Check idempotency ledger first within this transaction
      const ledgerRes = await client.query<{
        payload_digest: string;
        outcome: SyncPushOperationResult['outcome'];
        response_payload: SyncPushOperationResult;
      }>(
        `SELECT payload_digest, outcome, response_payload
           FROM sync_operations
          WHERE issuer_account_id = $1 AND device_id = $2 AND op_id = $3
          FOR UPDATE`,
        [authenticatedAccountId, op.deviceId, op.opId],
      );

      const actorContext = await this.authz.loadActorAndOrgInTx(client, authenticatedAccountId);

      const priorLedger = ledgerRes.rows[0];
      if (priorLedger) {
        if (priorLedger.payload_digest !== payloadDigest) {
          throw new DomainError(
            'TAMPERED_OP_REUSE',
            'Operation ID was reused with a modified payload digest.',
            409,
          );
        }
        // Re-check current membership before returning stored response (Tech §35.2)
        if (!actorContext || actorContext.actor.orgId !== op.orgId) {
          return {
            result: {
              opId: op.opId,
              recordKind: op.recordKind,
              recordId: op.recordId,
              outcome: 'held_revoked',
              authoritativeRevision: null,
              idempotentReplay: true,
              conflict: null,
              rejectionCode: 'MEMBERSHIP_REVOKED',
              rejectionMessage: 'Current rights no longer permit viewing prior operation outcome.',
            },
            cursor: null,
          };
        }
        return {
          result: { ...priorLedger.response_payload, idempotentReplay: true },
          cursor: null,
        };
      }

      // 2. Verify actor identity, org scope, and active membership generation
      if (
        op.actorAccountId !== authenticatedAccountId ||
        !actorContext ||
        actorContext.actor.orgId !== op.orgId ||
        actorContext.actor.activationGeneration !== op.activationGeneration
      ) {
        const heldResult: SyncPushOperationResult = {
          opId: op.opId,
          recordKind: op.recordKind,
          recordId: op.recordId,
          outcome: 'held_revoked',
          authoritativeRevision: null,
          idempotentReplay: false,
          conflict: null,
          rejectionCode: 'MEMBERSHIP_REVOKED',
          rejectionMessage: 'Active membership generation or Organisation access is no longer valid.',
        };
        await this.recordOperationResult(client, authenticatedAccountId, op, payloadDigest, heldResult);
        return { result: heldResult, cursor: null };
      }

      const { actor, org } = actorContext;

      // 3. Enforce Restricted / Pending Deletion organisation lifecycle
      if (org.lifecycle === 'restricted') {
        const restrictedResult: SyncPushOperationResult = {
          opId: op.opId,
          recordKind: op.recordKind,
          recordId: op.recordId,
          outcome: 'held_restricted',
          authoritativeRevision: null,
          idempotentReplay: false,
          conflict: null,
          rejectionCode: 'ORG_RESTRICTED',
          rejectionMessage: 'Organisation is in read-only Restricted mode.',
        };
        await this.recordOperationResult(
          client,
          authenticatedAccountId,
          op,
          payloadDigest,
          restrictedResult,
        );
        return { result: restrictedResult, cursor: null };
      }

      if (org.lifecycle === 'pending_deletion' || org.lifecycle === 'deleted') {
        const deletedResult: SyncPushOperationResult = {
          opId: op.opId,
          recordKind: op.recordKind,
          recordId: op.recordId,
          outcome: 'held_revoked',
          authoritativeRevision: null,
          idempotentReplay: false,
          conflict: null,
          rejectionCode: 'ORG_UNAVAILABLE',
          rejectionMessage: 'Organisation writes are suspended.',
        };
        await this.recordOperationResult(
          client,
          authenticatedAccountId,
          op,
          payloadDigest,
          deletedResult,
        );
        return { result: deletedResult, cursor: null };
      }

      // 4. Verify dependency ops have already succeeded if declared
      if (op.dependsOn.length > 0) {
        const depRes = await client.query<{ op_id: string; outcome: string }>(
          `SELECT op_id, outcome
             FROM sync_operations
            WHERE issuer_account_id = $1 AND device_id = $2 AND op_id = ANY($3::uuid[])`,
          [authenticatedAccountId, op.deviceId, op.dependsOn],
        );
        const acceptedDeps = new Set(
          depRes.rows.filter((d) => d.outcome === 'server_accepted').map((d) => d.op_id),
        );
        const missingDep = op.dependsOn.find((id) => !acceptedDeps.has(id));
        if (missingDep) {
          const depFail: SyncPushOperationResult = {
            opId: op.opId,
            recordKind: op.recordKind,
            recordId: op.recordId,
            outcome: 'permanent_validation_failure',
            authoritativeRevision: null,
            idempotentReplay: false,
            conflict: null,
            rejectionCode: 'DEPENDENCY_NOT_ACCEPTED',
            rejectionMessage: `Required dependency operation ${missingDep} has not been accepted.`,
          };
          await this.recordOperationResult(client, authenticatedAccountId, op, payloadDigest, depFail);
          return { result: depFail, cursor: null };
        }
      }

      // 5. Execute record-kind admission handler
      if (op.change.kind === 'project.create') {
        return this.admitProjectCreate(client, actor, org, op, payloadDigest);
      }

      if (op.change.kind === 'project.rename' || op.change.kind === 'project.set_lifecycle') {
        return this.admitProjectUpdate(client, actor, org, op, payloadDigest);
      }

      if (op.change.kind === 'personal_board_draft.upsert') {
        return this.admitPersonalBoardDraftUpsert(client, actor, op, payloadDigest);
      }

      const unsupportedResult: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'permanent_validation_failure',
        authoritativeRevision: null,
        idempotentReplay: false,
        conflict: null,
        rejectionCode: 'UNSUPPORTED_OPERATION_KIND',
        rejectionMessage: `Operation kind ${op.change.kind} is not implemented in this phase.`,
      };
      await this.recordOperationResult(
        client,
        authenticatedAccountId,
        op,
        payloadDigest,
        unsupportedResult,
      );
      return { result: unsupportedResult, cursor: null };
    });
  }

  private async admitProjectCreate(
    client: PoolClient,
    actor: PolicyActor,
    org: OrganisationPolicyState,
    op: SyncOperation,
    payloadDigest: string,
  ): Promise<{ readonly result: SyncPushOperationResult; readonly cursor: string | null }> {
    if (op.change.kind !== 'project.create' || op.recordKind !== 'project') {
      throw new DomainError('VALIDATION_ERROR', 'Mismatched recordKind and change kind.', 400);
    }
    this.authz.requireOrganisationAction(actor, org, 'create_project');

    const existing = await client.query<{ id: string; row_revision: string }>(
      `SELECT id, row_revision::text FROM projects WHERE id = $1 FOR UPDATE`,
      [op.recordId],
    );

    if (existing.rows[0]) {
      const conflictId = randomUUID();
      const serverRev = Number(existing.rows[0].row_revision);
      const conflictResult: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'conflict',
        authoritativeRevision: serverRev,
        idempotentReplay: false,
        conflict: {
          conflictId,
          recordKind: op.recordKind,
          recordId: op.recordId,
          serverRevision: serverRev,
          expectedBaseRevision: op.baseRevision,
          serverSnapshot: { id: op.recordId, rowRevision: serverRev },
          recoverableLocalPayload: op.change,
          reason: 'Project already exists on server.',
        },
        rejectionCode: 'CONFLICT',
        rejectionMessage: 'Project already exists.',
      };
      await this.recordOperationResult(client, actor.accountId, op, payloadDigest, conflictResult);
      return { result: conflictResult, cursor: null };
    }

    await client.query(
      `INSERT INTO projects (
         id, org_id, name, section_id, subsection_id, lifecycle, creator_membership_id, row_revision, schema_version
       ) VALUES ($1, $2, $3, $4, $5, 'active', $6, 1, $7)`,
      [
        op.recordId,
        org.orgId,
        op.change.name,
        op.change.sectionId,
        op.change.subsectionId,
        actor.membershipId,
        op.schemaVersion,
      ],
    );

    await client.query(
      `INSERT INTO project_direct_grants (
         org_id, project_id, membership_id, member_generation, level, is_active
       ) VALUES ($1, $2, $3, $4, 'full', true)`,
      [org.orgId, op.recordId, actor.membershipId, actor.activationGeneration],
    );

    const deltaRes = await client.query<{ seq_cursor: string }>(
      `INSERT INTO sync_change_log (
         org_id, stream_scope, record_kind, record_id, project_id, change_kind, row_revision, schema_version, payload
       ) VALUES ($1, 'org_shared', 'project', $2, $2, 'upsert', 1, $3, $4::jsonb)
       RETURNING seq_cursor::text`,
      [
        org.orgId,
        op.recordId,
        op.schemaVersion,
        JSON.stringify({
          id: op.recordId,
          name: op.change.name,
          sectionId: op.change.sectionId,
          subsectionId: op.change.subsectionId,
          lifecycle: 'active',
        }),
      ],
    );

    await this.auditJobs.recordAuditInTx(client, {
      orgId: org.orgId,
      actorAccountId: actor.accountId,
      actorMembershipId: actor.membershipId,
      eventType: 'sync.project_created',
      targetKind: 'project',
      targetId: op.recordId,
      metadata: { opId: op.opId, name: op.change.name },
    });

    await this.auditJobs.enqueueOutboxInTx(client, {
      orgId: org.orgId,
      topic: 'sync.project_materialised',
      idempotencyKey: `sync:${op.opId}`,
      payload: { projectId: op.recordId, orgId: org.orgId },
    });

    const accepted: SyncPushOperationResult = {
      opId: op.opId,
      recordKind: op.recordKind,
      recordId: op.recordId,
      outcome: 'server_accepted',
      authoritativeRevision: 1,
      idempotentReplay: false,
      conflict: null,
      rejectionCode: null,
      rejectionMessage: null,
    };
    await this.recordOperationResult(client, actor.accountId, op, payloadDigest, accepted);
    return { result: accepted, cursor: deltaRes.rows[0]?.seq_cursor ?? null };
  }

  private async admitProjectUpdate(
    client: PoolClient,
    actor: PolicyActor,
    org: OrganisationPolicyState,
    op: SyncOperation,
    payloadDigest: string,
  ): Promise<{ readonly result: SyncPushOperationResult; readonly cursor: string | null }> {
    const projectInput = await this.authz.resolveProjectPolicyInputInTx(client, op.recordId, actor);
    if (!projectInput) {
      const revoked: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'held_revoked',
        authoritativeRevision: null,
        idempotentReplay: false,
        conflict: null,
        rejectionCode: 'PROJECT_ACCESS_REVOKED_OR_MISSING',
        rejectionMessage: 'Project is not accessible under current permissions.',
      };
      await this.recordOperationResult(client, actor.accountId, op, payloadDigest, revoked);
      return { result: revoked, cursor: null };
    }

    const actionNeeded =
      op.change.kind === 'project.set_lifecycle'
        ? 'archive_or_trash_or_restore_project'
        : 'move_project_hierarchy';
    const effective = evaluateEffectiveProjectAccess(actor, org, projectInput);
    const decision = evaluateProjectAction(actor, org, projectInput, actionNeeded);

    if (!effective.level || !decision.allowed) {
      const revoked: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'held_revoked',
        authoritativeRevision: null,
        idempotentReplay: false,
        conflict: null,
        rejectionCode: decision.reason,
        rejectionMessage: 'Current permissions do not allow this Project mutation.',
      };
      await this.recordOperationResult(client, actor.accountId, op, payloadDigest, revoked);
      return { result: revoked, cursor: null };
    }

    const projRes = await client.query<{
      id: string;
      name: string;
      lifecycle: 'active' | 'archived' | 'trashed';
      section_id: string | null;
      subsection_id: string | null;
      row_revision: string;
    }>(
      `SELECT id, name, lifecycle, section_id, subsection_id, row_revision::text
         FROM projects
        WHERE id = $1 AND org_id = $2
        FOR UPDATE`,
      [op.recordId, org.orgId],
    );

    const current = projRes.rows[0]!;
    const currentRev = Number(current.row_revision);

    // Do not silently resurrect trashed projects on stale rename edits (Tech §6.3, §38 SYNC-04)
    if (current.lifecycle === 'trashed' && op.change.kind === 'project.rename') {
      const conflictId = randomUUID();
      const conflictResult: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'conflict',
        authoritativeRevision: currentRev,
        idempotentReplay: false,
        conflict: {
          conflictId,
          recordKind: op.recordKind,
          recordId: op.recordId,
          serverRevision: currentRev,
          expectedBaseRevision: op.baseRevision,
          serverSnapshot: {
            id: current.id,
            name: current.name,
            lifecycle: current.lifecycle,
            rowRevision: currentRev,
          },
          recoverableLocalPayload: op.change,
          reason: 'Project was moved to Trash on server; offline edit preserved for recovery.',
        },
        rejectionCode: 'TRASHED_PARENT_CONFLICT',
        rejectionMessage: 'Project is trashed on server.',
      };
      await client.query(
        `INSERT INTO sync_conflicts (
           id, org_id, record_kind, record_id, actor_account_id, op_id,
           server_revision, expected_base_revision, server_snapshot, recoverable_local_payload
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb)`,
        [
          conflictId,
          org.orgId,
          op.recordKind,
          op.recordId,
          actor.accountId,
          op.opId,
          currentRev,
          op.baseRevision,
          JSON.stringify(conflictResult.conflict!.serverSnapshot),
          JSON.stringify(op.change),
        ],
      );
      await this.recordOperationResult(client, actor.accountId, op, payloadDigest, conflictResult);
      return { result: conflictResult, cursor: null };
    }

    // Optimistic version check: reject same-field / revision mismatch with recoverable conflict (no blind LWW!)
    if (op.baseRevision !== currentRev) {
      const conflictId = randomUUID();
      const serverSnapshot = {
        id: current.id,
        name: current.name,
        lifecycle: current.lifecycle,
        sectionId: current.section_id,
        subsectionId: current.subsection_id,
        rowRevision: currentRev,
      };
      const conflictResult: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'conflict',
        authoritativeRevision: currentRev,
        idempotentReplay: false,
        conflict: {
          conflictId,
          recordKind: op.recordKind,
          recordId: op.recordId,
          serverRevision: currentRev,
          expectedBaseRevision: op.baseRevision,
          serverSnapshot,
          recoverableLocalPayload: op.change,
          reason: `Base revision ${op.baseRevision} does not match authoritative server revision ${currentRev}.`,
        },
        rejectionCode: 'CONFLICT',
        rejectionMessage: 'Concurrent modification conflict detected.',
      };

      await client.query(
        `INSERT INTO sync_conflicts (
           id, org_id, record_kind, record_id, actor_account_id, op_id,
           server_revision, expected_base_revision, server_snapshot, recoverable_local_payload
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb)`,
        [
          conflictId,
          org.orgId,
          op.recordKind,
          op.recordId,
          actor.accountId,
          op.opId,
          currentRev,
          op.baseRevision,
          JSON.stringify(serverSnapshot),
          JSON.stringify(op.change),
        ],
      );

      await this.recordOperationResult(client, actor.accountId, op, payloadDigest, conflictResult);
      return { result: conflictResult, cursor: null };
    }

    const nextRev = currentRev + 1;
    let nextName = current.name;
    let nextLifecycle = current.lifecycle;

    if (op.change.kind === 'project.rename') {
      nextName = op.change.name;
    } else if (op.change.kind === 'project.set_lifecycle') {
      nextLifecycle = op.change.lifecycle;
    }

    await client.query(
      `UPDATE projects
          SET name = $1,
              lifecycle = $2,
              trashed_at = CASE WHEN $2 = 'trashed' THEN now() ELSE NULL END,
              archived_at = CASE WHEN $2 = 'archived' THEN now() ELSE NULL END,
              row_revision = $3
        WHERE id = $4 AND org_id = $5`,
      [nextName, nextLifecycle, nextRev, op.recordId, org.orgId],
    );

    const changeKind = nextLifecycle === 'trashed' ? 'tombstone' : 'upsert';
    const deltaRes = await client.query<{ seq_cursor: string }>(
      `INSERT INTO sync_change_log (
         org_id, stream_scope, record_kind, record_id, project_id, change_kind, row_revision, schema_version, payload
       ) VALUES ($1, 'org_shared', 'project', $2, $2, $3, $4, $5, $6::jsonb)
       RETURNING seq_cursor::text`,
      [
        org.orgId,
        op.recordId,
        changeKind,
        nextRev,
        op.schemaVersion,
        changeKind === 'tombstone'
          ? null
          : JSON.stringify({
              id: op.recordId,
              name: nextName,
              sectionId: current.section_id,
              subsectionId: current.subsection_id,
              lifecycle: nextLifecycle,
            }),
      ],
    );

    const accepted: SyncPushOperationResult = {
      opId: op.opId,
      recordKind: op.recordKind,
      recordId: op.recordId,
      outcome: 'server_accepted',
      authoritativeRevision: nextRev,
      idempotentReplay: false,
      conflict: null,
      rejectionCode: null,
      rejectionMessage: null,
    };
    await this.recordOperationResult(client, actor.accountId, op, payloadDigest, accepted);
    return { result: accepted, cursor: deltaRes.rows[0]?.seq_cursor ?? null };
  }

  private async admitPersonalBoardDraftUpsert(
    client: PoolClient,
    actor: PolicyActor,
    op: SyncOperation,
    payloadDigest: string,
  ): Promise<{ readonly result: SyncPushOperationResult; readonly cursor: string | null }> {
    if (op.change.kind !== 'personal_board_draft.upsert' || op.recordKind !== 'personal_board_draft') {
      throw new DomainError('VALIDATION_ERROR', 'Mismatched personal draft payload.', 400);
    }

    const existingRes = await client.query<{
      id: string;
      owner_account_id: string;
      title: string;
      description: string | null;
      row_revision: string;
    }>(
      `SELECT id, owner_account_id, title, description, row_revision::text
         FROM personal_board_drafts
        WHERE id = $1 AND org_id = $2
        FOR UPDATE`,
      [op.recordId, actor.orgId],
    );

    const existing = existingRes.rows[0];
    if (existing && existing.owner_account_id !== actor.accountId) {
      // Even Org Admin/Owner cannot overwrite or learn about another member's private Board draft
      const denied: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'held_revoked',
        authoritativeRevision: null,
        idempotentReplay: false,
        conflict: null,
        rejectionCode: 'PRIVATE_RECORD_OWNER_ONLY',
        rejectionMessage: 'Record not accessible.',
      };
      await this.recordOperationResult(client, actor.accountId, op, payloadDigest, denied);
      return { result: denied, cursor: null };
    }

    const currentRev = existing ? Number(existing.row_revision) : 0;
    if (op.baseRevision !== currentRev) {
      const conflictId = randomUUID();
      const conflict: SyncPushOperationResult = {
        opId: op.opId,
        recordKind: op.recordKind,
        recordId: op.recordId,
        outcome: 'conflict',
        authoritativeRevision: currentRev,
        idempotentReplay: false,
        conflict: {
          conflictId,
          recordKind: op.recordKind,
          recordId: op.recordId,
          serverRevision: currentRev,
          expectedBaseRevision: op.baseRevision,
          serverSnapshot: existing
            ? {
                id: existing.id,
                title: existing.title,
                description: existing.description,
                rowRevision: currentRev,
              }
            : {},
          recoverableLocalPayload: op.change,
          reason: 'Concurrent modification on personal Board draft.',
        },
        rejectionCode: 'CONFLICT',
        rejectionMessage: 'Concurrent edit detected.',
      };
      await this.recordOperationResult(client, actor.accountId, op, payloadDigest, conflict);
      return { result: conflict, cursor: null };
    }

    const nextRev = currentRev + 1;
    if (!existing) {
      await client.query(
        `INSERT INTO personal_board_drafts (
           id, org_id, owner_account_id, title, description, row_revision, schema_version
         ) VALUES ($1, $2, $3, $4, $5, 1, $6)`,
        [
          op.recordId,
          actor.orgId,
          actor.accountId,
          op.change.title,
          op.change.description,
          op.schemaVersion,
        ],
      );
    } else {
      await client.query(
        `UPDATE personal_board_drafts
            SET title = $1, description = $2, row_revision = $3
          WHERE id = $4 AND owner_account_id = $5`,
        [op.change.title, op.change.description, nextRev, op.recordId, actor.accountId],
      );
    }

    const deltaRes = await client.query<{ seq_cursor: string }>(
      `INSERT INTO sync_change_log (
         org_id, owner_account_id, stream_scope, record_kind, record_id, change_kind, row_revision, schema_version, payload
       ) VALUES ($1, $2, 'account_private', 'personal_board_draft', $3, 'upsert', $4, $5, $6::jsonb)
       RETURNING seq_cursor::text`,
      [
        actor.orgId,
        actor.accountId,
        op.recordId,
        nextRev,
        op.schemaVersion,
        JSON.stringify({
          id: op.recordId,
          title: op.change.title,
          description: op.change.description,
        }),
      ],
    );

    const accepted: SyncPushOperationResult = {
      opId: op.opId,
      recordKind: op.recordKind,
      recordId: op.recordId,
      outcome: 'server_accepted',
      authoritativeRevision: nextRev,
      idempotentReplay: false,
      conflict: null,
      rejectionCode: null,
      rejectionMessage: null,
    };
    await this.recordOperationResult(client, actor.accountId, op, payloadDigest, accepted);
    return { result: accepted, cursor: deltaRes.rows[0]?.seq_cursor ?? null };
  }

  private async recordOperationResult(
    client: PoolClient,
    issuerAccountId: string,
    op: SyncOperation,
    payloadDigest: string,
    result: SyncPushOperationResult,
  ): Promise<void> {
    if (result.outcome === 'auth_expired') {
      return;
    }
    await client.query(
      `INSERT INTO sync_operations (
         issuer_account_id, device_id, op_id, org_id, payload_digest,
         outcome, authoritative_revision, response_payload
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        issuerAccountId,
        op.deviceId,
        op.opId,
        op.orgId,
        payloadDigest,
        result.outcome,
        result.authoritativeRevision,
        JSON.stringify(result),
      ],
    );
  }

  /**
   * Scope-bound incremental pull (Technical Spec §35.3):
   * - Separates org_shared and account_private streams
   * - Filters every Project delta by current effective access; turns revoked entries into
   *   redaction_directive entries with null payload so revoked titles/data never leak
   * - Enforces cursor validity; rejects expired/malformed cursors with CURSOR_REBOOTSTRAP_REQUIRED
   */
  public async pullDeltas(params: {
    readonly accountId: string;
    readonly query: SyncPullRequest;
  }): Promise<SyncPullResponse> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      let sinceCursor = 0n;
      if (params.query.cursor !== null) {
        if (!/^\d+$/.test(params.query.cursor)) {
          throw new DomainError(
            'CURSOR_REBOOTSTRAP_REQUIRED',
            'Sync cursor is invalid or expired; full scoped rebootstrap required.',
            412,
          );
        }
        sinceCursor = BigInt(params.query.cursor);
      }

      const rawRows = await client.query<{
        seq_cursor: string;
        stream_scope: 'org_shared' | 'account_private';
        record_kind: SyncDeltaEntry['recordKind'];
        record_id: string;
        project_id: string | null;
        change_kind: SyncDeltaEntry['changeKind'];
        row_revision: string;
        schema_version: number;
        payload: Record<string, unknown> | null;
        redaction_reason: string | null;
        occurred_at: Date;
      }>(
        `SELECT seq_cursor::text, stream_scope, record_kind, record_id, project_id,
                change_kind, row_revision::text, schema_version, payload, redaction_reason, occurred_at
           FROM sync_change_log
          WHERE org_id = $1
            AND stream_scope = $2
            AND seq_cursor > $3
            AND ($2 = 'org_shared' OR owner_account_id = $4)
          ORDER BY seq_cursor ASC
          LIMIT $5`,
        [
          org.orgId,
          params.query.streamScope,
          sinceCursor.toString(),
          actor.accountId,
          params.query.limit + 1,
        ],
      );

      const hasMore = rawRows.rows.length > params.query.limit;
      const pageRows = rawRows.rows.slice(0, params.query.limit);
      const entries: SyncDeltaEntry[] = [];
      let lastSeq = sinceCursor.toString();

      for (const row of pageRows) {
        lastSeq = row.seq_cursor;
        if (row.stream_scope === 'org_shared' && row.project_id) {
          const effective = await this.authz.getEffectiveProjectAccessInTx(
            client,
            actor,
            org,
            row.project_id,
          );
          if (!effective?.level) {
            // Permission revoked or absent: emit redaction directive without payload!
            entries.push({
              seqCursor: row.seq_cursor,
              streamScope: row.stream_scope,
              recordKind: row.record_kind,
              recordId: row.record_id,
              projectId: row.project_id,
              changeKind: 'redaction_directive',
              rowRevision: 0,
              schemaVersion: row.schema_version,
              payload: null,
              redactionReason: 'ACCESS_REVOKED_OR_NOT_PERMITTED',
              occurredAtIso: row.occurred_at.toISOString(),
            });
            continue;
          }
        }

        entries.push({
          seqCursor: row.seq_cursor,
          streamScope: row.stream_scope,
          recordKind: row.record_kind,
          recordId: row.record_id,
          projectId: row.project_id,
          changeKind: row.change_kind,
          rowRevision: Number(row.row_revision),
          schemaVersion: row.schema_version,
          payload: row.change_kind === 'upsert' ? row.payload : null,
          redactionReason: row.redaction_reason,
          occurredAtIso: row.occurred_at.toISOString(),
        });
      }

      return {
        protocolVersion: SYNC_PROTOCOL_VERSION,
        streamScope: params.query.streamScope,
        cursor: sinceCursor.toString(),
        nextCursor: lastSeq,
        hasMore,
        serverTimeIso: new Date().toISOString(),
        entries,
      };
    });
  }

  public async bootstrap(accountId: string): Promise<SyncBootstrapResponse> {
    return this.authz.withAuthorisedTx(accountId, async ({ client, actor, org }) => {
      const maxRes = await client.query<{ max_seq: string | null }>(
        `SELECT MAX(seq_cursor)::text AS max_seq
           FROM sync_change_log
          WHERE org_id = $1`,
        [org.orgId],
      );
      const cursor = maxRes.rows[0]?.max_seq ?? '0';

      const projRes = await client.query<{
        id: string;
        org_id: string;
        name: string;
        section_id: string | null;
        subsection_id: string | null;
        lifecycle: string;
        row_revision: string;
      }>(
        `SELECT id, org_id, name, section_id, subsection_id, lifecycle, row_revision::text
           FROM projects
          WHERE org_id = $1 AND lifecycle <> 'trashed'
          ORDER BY created_at ASC`,
        [org.orgId],
      );

      const projects: Record<string, unknown>[] = [];
      for (const p of projRes.rows) {
        const effective = await this.authz.getEffectiveProjectAccessInTx(client, actor, org, p.id);
        if (effective?.level) {
          projects.push({
            id: p.id,
            orgId: p.org_id,
            name: p.name,
            sectionId: p.section_id,
            subsectionId: p.subsection_id,
            lifecycle: p.lifecycle,
            rowRevision: Number(p.row_revision),
            effectiveAccess: effective.level,
          });
        }
      }

      const privRes = await client.query<{
        id: string;
        title: string;
        description: string | null;
        row_revision: string;
        schema_version: number;
      }>(
        `SELECT id, title, description, row_revision::text, schema_version
           FROM personal_board_drafts
          WHERE org_id = $1 AND owner_account_id = $2
          ORDER BY updated_at DESC`,
        [org.orgId, actor.accountId],
      );

      return {
        protocolVersion: SYNC_PROTOCOL_VERSION,
        orgId: org.orgId,
        membershipId: actor.membershipId,
        activationGeneration: actor.activationGeneration,
        orgLifecycle: org.lifecycle,
        cursor,
        serverTimeIso: new Date().toISOString(),
        projects,
        personalDrafts: privRes.rows.map((d) => ({
          id: d.id,
          title: d.title,
          description: d.description,
          rowRevision: Number(d.row_revision),
          schemaVersion: d.schema_version,
        })),
      };
    });
  }

  /**
   * 90-day ledger retention compaction (SYNC-01): prunes expired `sync_operations` rows.
   */
  public async compactIdempotencyLedger(params?: { readonly retentionDays?: number }): Promise<{
    readonly purgedOperationRows: number;
    readonly retentionDays: number;
  }> {
    const retentionDays = Math.max(1, Math.min(3650, params?.retentionDays ?? 90));
    const res = await this.db.query<{ id: string }>(
      `DELETE FROM sync_operations
        WHERE expires_at <= now()
           OR created_at < now() - ($1 || ' days')::interval
       RETURNING id`,
      [String(retentionDays)],
    );
    return {
      purgedOperationRows: res.rowCount ?? res.rows.length,
      retentionDays,
    };
  }

  /**
   * Re-evaluates quarantined local offline mutations against authoritative server access & org state (REC-01).
   */
  public async evaluateQuarantineRecovery(params: {
    readonly accountId: string;
    readonly request: QuarantineEvaluateRequest;
  }): Promise<QuarantineEvaluateResponse> {
    return this.db.withTransaction(async (client) => {
      const actorContext = await this.authz.loadActorAndOrgInTx(client, params.accountId);
      const results: QuarantineEvaluationItem[] = [];

      for (const item of params.request.items) {
        const isPrivate = item.streamScope === 'account_private';
        if (!actorContext || actorContext.actor.orgId !== item.orgId) {
          results.push({
            opId: item.opId,
            recordId: item.recordId,
            streamScope: item.streamScope,
            ownerOnlyRecoverable: isPrivate,
            disposition: 'locked_permission_revoked',
            reason: isPrivate
              ? 'Org membership inactive for server sync, but account owner retains private local recovery.'
              : 'Active Organisation membership is no longer valid.',
          });
          continue;
        }

        const { actor, org } = actorContext;
        if (org.lifecycle === 'restricted' || org.lifecycle === 'pending_deletion' || org.lifecycle === 'deleted') {
          results.push({
            opId: item.opId,
            recordId: item.recordId,
            streamScope: item.streamScope,
            ownerOnlyRecoverable: isPrivate,
            disposition: 'locked_hold_restricted',
            reason: `Organisation lifecycle is ${org.lifecycle}; shared writes remain held.`,
          });
          continue;
        }

        if (isPrivate) {
          results.push({
            opId: item.opId,
            recordId: item.recordId,
            streamScope: item.streamScope,
            ownerOnlyRecoverable: true,
            disposition: 'resubmittable',
            reason: 'Account-private record is owned by the authenticated account.',
          });
          continue;
        }

        const effective = await this.authz.getEffectiveProjectAccessInTx(
          client,
          actor,
          org,
          item.recordId,
        );
        const canEdit = effective?.level === 'edit' || effective?.level === 'full';
        results.push({
          opId: item.opId,
          recordId: item.recordId,
          streamScope: item.streamScope,
          ownerOnlyRecoverable: false,
          disposition: canEdit ? 'resubmittable' : 'locked_permission_revoked',
          reason: canEdit
            ? 'Actor holds live Edit/Full access on target Project.'
            : 'Target Project access is View-only or revoked; edit remains quarantined.',
        });
      }

      return {
        evaluatedAtIso: new Date().toISOString(),
        results,
      };
    });
  }
}

@Controller('v1/sync')
@UseGuards(SessionAuthGuard)
export class SyncController {
  constructor(private readonly syncService: SyncService) {}

  @Post('push')
  public async push(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(SyncPushRequestSchema)) body: SyncPushRequest,
  ) {
    return this.syncService.pushOperations({ accountId: auth.accountId, request: body });
  }

  @Get('pull')
  public async pull(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Query(new ZodValidationPipe(SyncPullRequestSchema)) query: SyncPullRequest,
  ) {
    return this.syncService.pullDeltas({ accountId: auth.accountId, query });
  }

  @Get('bootstrap')
  public async bootstrap(@AuthCtx() auth: AuthenticatedRequestContext) {
    return this.syncService.bootstrap(auth.accountId);
  }

  @Post('lease/renew')
  public async renewLease(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(IssueOfflineLeaseRequestSchema)) body: IssueOfflineLeaseRequest,
  ) {
    return this.syncService.issueOfflineLease({
      accountId: auth.accountId,
      deviceId: body.deviceId,
    });
  }

  @Post('quarantine/evaluate')
  @HttpCode(200)
  public async evaluateQuarantine(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(QuarantineEvaluateRequestSchema)) body: QuarantineEvaluateRequest,
  ) {
    return this.syncService.evaluateQuarantineRecovery({
      accountId: auth.accountId,
      request: body,
    });
  }
}

@Module({
  controllers: [SyncController],
  providers: [SyncService],
  exports: [SyncService],
})
export class SyncModule {}
