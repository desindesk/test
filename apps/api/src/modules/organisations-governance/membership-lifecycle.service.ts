import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  DomainError,
  type OrganisationRole,
  evaluateCommercialSeatBand,
} from '@cwos/domain';
import type {
  ActiveSeatSummaryDto,
  ConsolidatedNotificationDto,
  OffboardingImpactSummaryDto,
} from '@cwos/api-contracts';
import { PostgresDatabase } from '@cwos/database';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';
import {
  SCHEDULE_OFFBOARDING_CONTRACT_PORT,
  TASK_OFFBOARDING_CONTRACT_PORT,
  type ScheduleOffboardingContractPort,
  type TaskOffboardingContractPort,
} from '../policy-engine/downstream-contracts.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';

export type AccessInvalidationReason =
  | 'offboarded'
  | 'left_organisation'
  | 'role_changed'
  | 'team_membership_changed'
  | 'team_archived'
  | 'owner_removed'
  | 'owner_demoted';

/**
 * Authoritative Membership Lifecycle, Offboarding, Seat Reconciliation & Consolidated Notification Engine
 * (Product §§3A.2–3A.6, 6.1–6.2; Tech §§21.1, 26.1–26.2).
 */
@Injectable()
export class MembershipLifecycleService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
    @Inject(TASK_OFFBOARDING_CONTRACT_PORT)
    private readonly taskOffboarding: TaskOffboardingContractPort,
    @Inject(SCHEDULE_OFFBOARDING_CONTRACT_PORT)
    private readonly scheduleOffboarding: ScheduleOffboardingContractPort,
  ) {}

  public async reconcileActiveSeatsInTx(
    client: PoolClient,
    params: {
      readonly orgId: string;
      readonly triggerMembershipId: string;
      readonly generation: number;
      readonly reason: string;
    },
  ): Promise<ActiveSeatSummaryDto> {
    const countsRes = await client.query<{
      active_cnt: string;
      former_cnt: string;
      pending_inv_cnt: string;
    }>(
      `SELECT
         (SELECT count(*)::text FROM memberships WHERE org_id = $1 AND state = 'active') AS active_cnt,
         (SELECT count(*)::text FROM memberships WHERE org_id = $1 AND state = 'former') AS former_cnt,
         (SELECT count(*)::text FROM organisation_invitations WHERE org_id = $1 AND status = 'pending' AND expires_at > now()) AS pending_inv_cnt`,
      [params.orgId],
    );

    const activeMemberCount = Number(countsRes.rows[0]?.active_cnt ?? 0);
    const formerMemberCount = Number(countsRes.rows[0]?.former_cnt ?? 0);
    const pendingInvitationCount = Number(countsRes.rows[0]?.pending_inv_cnt ?? 0);
    const seatEval = evaluateCommercialSeatBand(Math.max(1, activeMemberCount));

    await client.query(
      `INSERT INTO organisation_subscriptions (org_id, status, seat_band)
       VALUES ($1, 'trialing', $2)
       ON CONFLICT (org_id) DO UPDATE SET seat_band = excluded.seat_band`,
      [params.orgId, seatEval.band],
    );

    await this.auditJobs.enqueueOutboxInTx(client, {
      orgId: params.orgId,
      topic: 'billing.seat_count_changed',
      idempotencyKey: `seat-reconcile:${params.orgId}:${params.reason}:${params.triggerMembershipId}:g${params.generation}:${activeMemberCount}`,
      payload: {
        orgId: params.orgId,
        membershipId: params.triggerMembershipId,
        activeMemberCount,
        pendingInvitationCount,
        seatBand: seatEval.band,
        requiresContactUs: seatEval.requiresContactUs,
        reason: params.reason,
      },
    });

    return {
      activeMemberCount,
      pendingInvitationCount,
      formerMemberCount,
      seatBand: seatEval.band,
      selfServiceEligible: seatEval.selfServiceEligible,
      requiresContactUs: seatEval.requiresContactUs,
    };
  }

  public async recordAccessInvalidationInTx(
    client: PoolClient,
    params: {
      readonly orgId: string;
      readonly accountId: string;
      readonly membershipId: string;
      readonly previousGeneration: number;
      readonly newGeneration: number;
      readonly reason: AccessInvalidationReason;
      readonly affectedProjectIds?: readonly string[];
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO access_invalidation_events (
         org_id, account_id, membership_id, previous_generation, new_generation, reason, affected_project_ids
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[])`,
      [
        params.orgId,
        params.accountId,
        params.membershipId,
        params.previousGeneration,
        params.newGeneration,
        params.reason,
        params.affectedProjectIds ?? [],
      ],
    );
  }

  public async notifyAuthorisedRolesInTx(
    client: PoolClient,
    params: {
      readonly orgId: string;
      readonly roles: readonly OrganisationRole[];
      readonly excludeMembershipId?: string;
      readonly category:
        | 'membership_offboarding'
        | 'team_impact'
        | 'ownership_governance'
        | 'billing_mandatory'
        | 'invitation_notice';
      readonly triggerKeyBase: string;
      readonly title: string;
      readonly body: string;
      readonly metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const recipients = await client.query<{
      id: string;
      account_id: string;
    }>(
      `SELECT id, account_id
         FROM memberships
        WHERE org_id = $1
          AND state = 'active'
          AND role = ANY($2::text[])`,
      [params.orgId, params.roles],
    );

    for (const r of recipients.rows) {
      if (params.excludeMembershipId && r.id === params.excludeMembershipId) {
        continue;
      }
      await client.query(
        `INSERT INTO notifications (
           org_id, recipient_account_id, recipient_membership_id, category, trigger_key, title, body, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (recipient_account_id, trigger_key) DO NOTHING`,
        [
          params.orgId,
          r.account_id,
          r.id,
          params.category,
          `${params.triggerKeyBase}:${r.account_id}`,
          params.title,
          params.body,
          JSON.stringify(params.metadata ?? {}),
        ],
      );
    }
  }

  public async buildOffboardingImpactInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly targetMembershipId: string },
  ): Promise<OffboardingImpactSummaryDto> {
    const targetRes = await client.query<{
      id: string;
      role: OrganisationRole;
      state: 'active' | 'former';
      display_name: string;
      canonical_email: string;
    }>(
      `SELECT m.id, m.role, m.state, a.display_name, a.canonical_email
         FROM memberships m
         JOIN accounts a ON a.id = m.account_id
        WHERE m.id = $1 AND m.org_id = $2`,
      [params.targetMembershipId, params.orgId],
    );
    const target = targetRes.rows[0];
    if (!target || target.state !== 'active') {
      throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Active Member not found.', 404);
    }

    const teamsRes = await client.query<{ name: string }>(
      `SELECT ot.name
         FROM team_memberships tm
         JOIN org_teams ot ON ot.id = tm.team_id AND ot.org_id = tm.org_id
        WHERE tm.org_id = $1 AND tm.membership_id = $2 AND tm.is_active = true
        ORDER BY lower(ot.name) ASC`,
      [params.orgId, target.id],
    );

    const ptRes = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt
         FROM project_team_members
        WHERE org_id = $1 AND membership_id = $2 AND is_active = true`,
      [params.orgId, target.id],
    );

    const dgRes = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt
         FROM project_direct_grants
        WHERE org_id = $1 AND membership_id = $2 AND is_active = true`,
      [params.orgId, target.id],
    );

    const taskPreview = await this.taskOffboarding.previewMemberOffboardingInTx(client, {
      orgId: params.orgId,
      membershipId: target.id,
    });
    const schedulePreview = await this.scheduleOffboarding.previewMemberOffboardingInTx(client, {
      orgId: params.orgId,
      membershipId: target.id,
    });

    return {
      targetMembershipId: target.id,
      targetDisplayName: target.display_name.trim() || target.canonical_email,
      targetRole: target.role,
      activeTeamNames: teamsRes.rows.map((r) => r.name),
      removedProjectTeamCount: Number(ptRes.rows[0]?.cnt ?? 0),
      revokedDirectGrantCount: Number(dgRes.rows[0]?.cnt ?? 0),
      affectedTasks: {
        ...taskPreview,
        integrationStatus: 'contract_fixture_ready',
      },
      affectedMeetings: {
        ...schedulePreview,
        externalInvitationsUntouched: true,
        integrationStatus: 'contract_fixture_ready',
      },
      sharedRecordsPreserved: true,
      accountRemainsIntact: true,
    };
  }

  /**
   * Authoritative transactional offboarding (Tech §21.1):
   * - Single transaction sets membership -> 'former' AND increments activation_generation immediately.
   * - Removes active Team memberships, Project Team participation, direct Project grants, and revokes offline leases.
   * - Reconciles active seats, invokes downstream Task/Schedule cleanup contracts, preserves personal Boards/Tasks,
   *   and emits ONE consolidated notification to Owner/Admin (zero per-task spam).
   */
  public async offboardMembershipInTx(
    client: PoolClient,
    params: {
      readonly orgId: string;
      readonly actorAccountId: string;
      readonly actorMembershipId: string;
      readonly targetMembershipId: string;
      readonly endedReason: 'left' | 'removed' | 'owner_removed';
    },
  ): Promise<{
    readonly membershipId: string;
    readonly accountId: string;
    readonly previousGeneration: number;
    readonly newGeneration: number;
    readonly seatSummary: ActiveSeatSummaryDto;
    readonly impact: OffboardingImpactSummaryDto;
  }> {
    const targetRes = await client.query<{
      id: string;
      account_id: string;
      role: OrganisationRole;
      state: 'active' | 'former';
      activation_generation: string;
      display_name: string;
      canonical_email: string;
      primary_owner_membership_id: string;
    }>(
      `SELECT m.id,
              m.account_id,
              m.role,
              m.state,
              m.activation_generation::text,
              a.display_name,
              a.canonical_email,
              o.primary_owner_membership_id
         FROM memberships m
         JOIN accounts a ON a.id = m.account_id
         JOIN organisations o ON o.id = m.org_id
        WHERE m.id = $1 AND m.org_id = $2
        FOR UPDATE OF m, o`,
      [params.targetMembershipId, params.orgId],
    );

    const target = targetRes.rows[0];
    if (!target || target.state !== 'active') {
      throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Active Member not found.', 404);
    }

    if (target.id === target.primary_owner_membership_id) {
      throw new DomainError(
        'PRECONDITION_FAILED',
        'The Primary Owner must complete an accepted Primary Ownership transfer before departing.',
        412,
      );
    }

    const impact = await this.buildOffboardingImpactInTx(client, {
      orgId: params.orgId,
      targetMembershipId: target.id,
    });

    const affectedProjRes = await client.query<{ project_id: string }>(
      `SELECT DISTINCT project_id
         FROM (
           SELECT project_id FROM project_direct_grants WHERE org_id = $1 AND membership_id = $2 AND is_active = true
           UNION
           SELECT project_id FROM project_team_members WHERE org_id = $1 AND membership_id = $2 AND is_active = true
           UNION
           SELECT plt.project_id
             FROM project_linked_teams plt
             JOIN team_memberships tm ON tm.team_id = plt.team_id AND tm.org_id = plt.org_id
            WHERE plt.org_id = $1 AND plt.is_active = true AND tm.membership_id = $2 AND tm.is_active = true
         ) q`,
      [params.orgId, target.id],
    );
    const affectedProjectIds = affectedProjRes.rows.map((r) => r.project_id);

    const prevGen = Number(target.activation_generation);
    const nextGen = prevGen + 1;

    // 1. Atomic authoritative access revocation + generation bump
    await client.query(
      `UPDATE memberships
          SET state = 'former',
              ended_at = now(),
              ended_reason = $2,
              activation_generation = $3,
              row_revision = row_revision + 1
        WHERE id = $1`,
      [target.id, params.endedReason, nextGen],
    );

    // 2. Deactivate active Org Teams, individual Project Team rows, and direct grants
    await client.query(
      `UPDATE team_memberships
          SET is_active = false, removed_at = now()
        WHERE org_id = $1 AND membership_id = $2 AND is_active = true`,
      [params.orgId, target.id],
    );

    await client.query(
      `UPDATE project_team_members
          SET is_active = false
        WHERE org_id = $1 AND membership_id = $2 AND is_active = true`,
      [params.orgId, target.id],
    );

    await client.query(
      `UPDATE project_direct_grants
          SET is_active = false
        WHERE org_id = $1 AND membership_id = $2 AND is_active = true`,
      [params.orgId, target.id],
    );

    // 3. Revoke SEC-OFF-01 offline leases & cancel stale pending ownership requests
    await client.query(
      `UPDATE offline_workspace_leases
          SET revoked_at = now()
        WHERE org_id = $1 AND account_id = $2 AND revoked_at IS NULL`,
      [params.orgId, target.account_id],
    );

    await client.query(
      `UPDATE ownership_governance_requests
          SET status = 'cancelled'
        WHERE org_id = $1
          AND status = 'pending'
          AND (target_membership_id = $2 OR initiated_by_membership_id = $2)`,
      [params.orgId, target.id],
    );

    // 4. Invoke downstream Task & Schedule continuity contracts transactionally
    const taskCleanup = await this.taskOffboarding.reconcileMemberOffboardingInTx(client, {
      orgId: params.orgId,
      membershipId: target.id,
      nextGeneration: nextGen,
    });
    const scheduleCleanup = await this.scheduleOffboarding.reconcileMemberOffboardingInTx(client, {
      orgId: params.orgId,
      membershipId: target.id,
      nextGeneration: nextGen,
    });

    // 5. Reconcile active seats & record access invalidation + audit + single consolidated notice
    const seatSummary = await this.reconcileActiveSeatsInTx(client, {
      orgId: params.orgId,
      triggerMembershipId: target.id,
      generation: nextGen,
      reason: params.endedReason,
    });

    const invalidationReason =
      params.endedReason === 'left'
        ? 'left_organisation'
        : params.endedReason === 'owner_removed'
          ? 'owner_removed'
          : 'offboarded';

    await this.recordAccessInvalidationInTx(client, {
      orgId: params.orgId,
      accountId: target.account_id,
      membershipId: target.id,
      previousGeneration: prevGen,
      newGeneration: nextGen,
      reason: invalidationReason,
      affectedProjectIds,
    });

    await this.auditJobs.recordAuditInTx(client, {
      orgId: params.orgId,
      actorAccountId: params.actorAccountId,
      actorMembershipId: params.actorMembershipId,
      eventType:
        params.endedReason === 'left'
          ? 'membership.left_organisation'
          : params.endedReason === 'owner_removed'
            ? 'ownership.owner_removed'
            : 'membership.removed_from_organisation',
      targetKind: 'membership',
      targetId: target.id,
      metadata: {
        targetAccountId: target.account_id,
        previousGeneration: prevGen,
        newGeneration: nextGen,
        removedTeamCount: impact.activeTeamNames.length,
        removedProjectTeamCount: impact.removedProjectTeamCount,
        revokedDirectGrantCount: impact.revokedDirectGrantCount,
        unassignedTaskIds: taskCleanup.unassignedTaskIds,
        flaggedScheduledItemIds: scheduleCleanup.flaggedScheduledItemIds,
        activeMemberCountAfter: seatSummary.activeMemberCount,
      },
    });

    const displayLabel = target.display_name.trim() || target.canonical_email;
    const summaryParts: string[] = [];
    if (impact.activeTeamNames.length > 0) {
      summaryParts.push(`removed from ${impact.activeTeamNames.length} team(s)`);
    }
    if (impact.affectedTasks.soleAssigneeBecomingUnassignedCount > 0) {
      summaryParts.push(
        `${impact.affectedTasks.soleAssigneeBecomingUnassignedCount} unfinished task(s) now unassigned`,
      );
    }
    if (impact.affectedMeetings.futureItemsFlaggedForReviewCount > 0) {
      summaryParts.push(
        `${impact.affectedMeetings.futureItemsFlaggedForReviewCount} future meeting(s) flagged for review`,
      );
    }

    await this.notifyAuthorisedRolesInTx(client, {
      orgId: params.orgId,
      roles: params.endedReason === 'owner_removed' ? ['owner'] : ['admin', 'owner'],
      excludeMembershipId: target.id,
      category: params.endedReason === 'owner_removed' ? 'ownership_governance' : 'membership_offboarding',
      triggerKeyBase: `offboard:${target.id}:g${nextGen}`,
      title:
        params.endedReason === 'left'
          ? `${displayLabel} left the Organisation`
          : `${displayLabel} was removed from the Organisation`,
      body:
        summaryParts.length > 0
          ? `Access ended cleanly (${summaryParts.join('; ')}). Shared records and history remain intact.`
          : 'Access and Team memberships ended cleanly. Shared records and history remain intact.',
      metadata: {
        targetMembershipId: target.id,
        affectedProjectIds,
        unassignedTaskIds: taskCleanup.unassignedTaskIds,
        flaggedScheduledItemIds: scheduleCleanup.flaggedScheduledItemIds,
      },
    });

    await this.auditJobs.enqueueOutboxInTx(client, {
      orgId: params.orgId,
      topic: 'membership.offboarded_cleanup',
      idempotencyKey: `offboard-cleanup:${target.id}:g${nextGen}`,
      payload: {
        orgId: params.orgId,
        membershipId: target.id,
        nextGeneration: nextGen,
        affectedProjectIds,
        unassignedTaskIds: taskCleanup.unassignedTaskIds,
        flaggedScheduledItemIds: scheduleCleanup.flaggedScheduledItemIds,
      },
    });

    return {
      membershipId: target.id,
      accountId: target.account_id,
      previousGeneration: prevGen,
      newGeneration: nextGen,
      seatSummary,
      impact,
    };
  }

  /**
   * Lists notifications strictly for currently active members matching the recipient's active Org scope
   * (prevents Former Members or unauthorised actors from viewing protected notification metadata).
   */
  public async listNotificationsForActiveMember(params: {
    readonly accountId: string;
    readonly orgId: string;
  }): Promise<{
    readonly unreadCount: number;
    readonly notifications: readonly ConsolidatedNotificationDto[];
  }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }

      const res = await client.query<{
        id: string;
        org_id: string | null;
        category: ConsolidatedNotificationDto['category'];
        title: string;
        body: string;
        metadata: Record<string, unknown>;
        read_at: Date | null;
        created_at: Date;
      }>(
        `SELECT n.id, n.org_id, n.category, n.title, n.body, n.metadata, n.read_at, n.created_at
           FROM notifications n
          WHERE n.recipient_account_id = $1
            AND (n.org_id IS NULL OR n.org_id = $2)
            AND (n.recipient_membership_id IS NULL OR n.recipient_membership_id = $3)
            AND n.cleared_at IS NULL
          ORDER BY n.created_at DESC
          LIMIT 50`,
        [actor.accountId, org.orgId, actor.membershipId],
      );

      const notifications: ConsolidatedNotificationDto[] = res.rows.map((r) => ({
        id: r.id,
        orgId: r.org_id,
        category: r.category,
        title: r.title,
        body: r.body,
        metadata: r.metadata,
        readAtIso: r.read_at?.toISOString() ?? null,
        createdAtIso: r.created_at.toISOString(),
      }));

      const unreadCount = notifications.filter((n) => n.readAtIso === null).length;
      return { unreadCount, notifications };
    });
  }

  public async markAllNotificationsRead(params: {
    readonly accountId: string;
    readonly orgId: string;
  }): Promise<{ readonly updatedCount: number }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      const res = await client.query<{ id: string }>(
        `UPDATE notifications
            SET read_at = now()
          WHERE recipient_account_id = $1
            AND (org_id IS NULL OR org_id = $2)
            AND read_at IS NULL
          RETURNING id`,
        [actor.accountId, org.orgId],
      );
      return { updatedCount: res.rowCount ?? res.rows.length };
    });
  }

  public async getSeatSummaryForManagement(params: {
    readonly accountId: string;
    readonly orgId: string;
  }): Promise<ActiveSeatSummaryDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');

      const countsRes = await client.query<{
        active_cnt: string;
        former_cnt: string;
        pending_inv_cnt: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM memberships WHERE org_id = $1 AND state = 'active') AS active_cnt,
           (SELECT count(*)::text FROM memberships WHERE org_id = $1 AND state = 'former') AS former_cnt,
           (SELECT count(*)::text FROM organisation_invitations WHERE org_id = $1 AND status = 'pending' AND expires_at > now()) AS pending_inv_cnt`,
        [org.orgId],
      );

      const activeMemberCount = Number(countsRes.rows[0]?.active_cnt ?? 0);
      const formerMemberCount = Number(countsRes.rows[0]?.former_cnt ?? 0);
      const pendingInvitationCount = Number(countsRes.rows[0]?.pending_inv_cnt ?? 0);
      const seatEval = evaluateCommercialSeatBand(Math.max(1, activeMemberCount));

      return {
        activeMemberCount,
        pendingInvitationCount,
        formerMemberCount,
        seatBand: seatEval.band,
        selfServiceEligible: seatEval.selfServiceEligible,
        requiresContactUs: seatEval.requiresContactUs,
      };
    });
  }
}
