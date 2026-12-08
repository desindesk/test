import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  DomainError,
  type OrganisationRole,
  type ProjectAccessLevel,
  type TeamProjectAccessLevel,
  computeProjectAccessDeltaForTeamChange,
} from '@cwos/domain';
import type {
  ActiveMemberSummaryDto,
  AddTeamMembersRequest,
  ArchiveTeamPreviewDto,
  CreateOrgTeamRequest,
  OrgTeamDetailsDto,
  OrgTeamLinkedProjectDto,
  OrgTeamSummaryDto,
  RemoveTeamMemberRequest,
  RenameOrgTeamRequest,
  TeamImpactPreviewRequest,
  TeamMemberImpactDto,
  TeamMembershipImpactSummaryDto,
} from '@cwos/api-contracts';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';
import { MembershipLifecycleService } from '../organisations-governance/membership-lifecycle.service.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import {
  SCHEDULE_OFFBOARDING_CONTRACT_PORT,
  TASK_OFFBOARDING_CONTRACT_PORT,
  type ScheduleOffboardingContractPort,
  type TaskOffboardingContractPort,
} from '../policy-engine/downstream-contracts.js';

@Injectable()
export class TeamsService {
  constructor(
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
    @Inject(MembershipLifecycleService) private readonly lifecycle: MembershipLifecycleService,
    @Inject(TASK_OFFBOARDING_CONTRACT_PORT)
    private readonly taskOffboarding: TaskOffboardingContractPort,
    @Inject(SCHEDULE_OFFBOARDING_CONTRACT_PORT)
    private readonly scheduleOffboarding: ScheduleOffboardingContractPort,
  ) {}

  public async listTeams(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly archived?: boolean;
    readonly search?: string;
  }): Promise<readonly OrgTeamSummaryDto[]> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'view_org_workspace');

      const searchTerm = params.search?.trim() || '';
      const likePattern = `%${searchTerm}%`;
      const showArchived = params.archived === true;

      const res = await client.query<{
        id: string;
        org_id: string;
        name: string;
        archived_at: Date | null;
        row_revision: string;
        active_member_count: string;
      }>(
        `SELECT t.id,
                t.org_id,
                t.name,
                t.archived_at,
                t.row_revision::text,
                count(m.id)::text AS active_member_count
           FROM org_teams t
           LEFT JOIN team_memberships tm
             ON tm.team_id = t.id
            AND tm.org_id = t.org_id
            AND tm.is_active = true
           LEFT JOIN memberships m
             ON m.id = tm.membership_id
            AND m.org_id = tm.org_id
            AND m.state = 'active'
            AND m.activation_generation = tm.member_generation
          WHERE t.org_id = $1
            AND (($2 = false AND t.archived_at IS NULL) OR ($2 = true AND t.archived_at IS NOT NULL))
            AND ($3 = '' OR t.name ILIKE $4)
          GROUP BY t.id
          ORDER BY lower(t.name) ASC, t.id ASC`,
        [org.orgId, showArchived, searchTerm, likePattern],
      );

      return res.rows.map((r) => ({
        teamId: r.id,
        orgId: r.org_id,
        name: r.name,
        activeMemberCount: Number(r.active_member_count),
        archivedAtIso: r.archived_at?.toISOString() ?? null,
        rowRevision: Number(r.row_revision),
      }));
    });
  }

  public async createTeam(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly input: CreateOrgTeamRequest;
  }): Promise<OrgTeamSummaryDto> {
    const trimmedName = params.input.name.trim();
    if (!trimmedName) {
      throw new DomainError('VALIDATION_ERROR', 'Team name cannot be empty.', 400);
    }

    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamId = randomUUID();
      const ins = await client.query<{ row_revision: string }>(
        `INSERT INTO org_teams (id, org_id, name, row_revision)
         VALUES ($1, $2, $3, 1)
         RETURNING row_revision::text`,
        [teamId, org.orgId, trimmedName],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'team.created',
        targetKind: 'org_team',
        targetId: teamId,
        metadata: { name: trimmedName },
      });

      return {
        teamId,
        orgId: org.orgId,
        name: trimmedName,
        activeMemberCount: 0,
        archivedAtIso: null,
        rowRevision: Number(ins.rows[0]?.row_revision ?? 1),
      };
    });
  }

  public async getTeamDetails(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
  }): Promise<OrgTeamDetailsDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'view_org_workspace');

      const teamRes = await client.query<{
        id: string;
        org_id: string;
        name: string;
        archived_at: Date | null;
        row_revision: string;
      }>(
        `SELECT id, org_id, name, archived_at, row_revision::text
           FROM org_teams
          WHERE id = $1 AND org_id = $2`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation Team not found.', 404);
      }

      const memRes = await client.query<{
        membership_id: string;
        account_id: string;
        display_name: string;
        canonical_email: string;
        designation: string | null;
        avatar_url: string | null;
      }>(
        `SELECT m.id AS membership_id,
                m.account_id,
                a.display_name,
                a.canonical_email,
                a.designation,
                a.avatar_url
           FROM team_memberships tm
           JOIN memberships m ON m.id = tm.membership_id AND m.org_id = tm.org_id
           JOIN accounts a ON a.id = m.account_id
          WHERE tm.team_id = $1
            AND tm.org_id = $2
            AND tm.is_active = true
            AND m.state = 'active'
            AND m.activation_generation = tm.member_generation
          ORDER BY lower(coalesce(nullif(btrim(a.display_name), ''), a.canonical_email)) ASC, m.id ASC`,
        [team.id, org.orgId],
      );

      const linkedProjRes = await client.query<{
        project_id: string;
        name: string;
        level: TeamProjectAccessLevel;
      }>(
        `SELECT plt.project_id, p.name, plt.level
           FROM project_linked_teams plt
           JOIN projects p ON p.id = plt.project_id AND p.org_id = plt.org_id
          WHERE plt.org_id = $1
            AND plt.team_id = $2
            AND plt.is_active = true
            AND p.lifecycle <> 'trashed'
          ORDER BY lower(p.name) ASC`,
        [org.orgId, team.id],
      );

      const visibleProjects: OrgTeamLinkedProjectDto[] = [];
      for (const p of linkedProjRes.rows) {
        const eff = await this.authz.getEffectiveProjectAccessInTx(client, actor, org, p.project_id);
        if (eff?.level) {
          visibleProjects.push({
            projectId: p.project_id,
            name: p.name,
            linkLevel: p.level,
          });
        }
      }

      return {
        teamId: team.id,
        orgId: team.org_id,
        name: team.name,
        archivedAtIso: team.archived_at?.toISOString() ?? null,
        rowRevision: Number(team.row_revision),
        members: memRes.rows.map((r) => ({
          membershipId: r.membership_id,
          accountId: r.account_id,
          displayName: r.display_name,
          resolvedDisplayName: r.display_name.trim() || r.canonical_email,
          designation: r.designation,
          avatarUrl: r.avatar_url,
          isCurrentUser: r.membership_id === actor.membershipId,
        })),
        linkedProjects: visibleProjects,
      };
    });
  }

  /**
   * Lists eligible active Organisation Members for `+ Add Members` picker:
   * - Excludes pending invitees, Former Members, other Organisations, External Contacts, and existing Team Members.
   */
  public async listEligibleMembersForTeam(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
    readonly search?: string;
  }): Promise<readonly ActiveMemberSummaryDto[]> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const searchTerm = params.search?.trim() || '';
      const likePattern = `%${searchTerm}%`;

      const res = await client.query<{
        membership_id: string;
        account_id: string;
        display_name: string;
        canonical_email: string;
        designation: string | null;
        avatar_url: string | null;
      }>(
        `SELECT m.id AS membership_id,
                m.account_id,
                a.display_name,
                a.canonical_email,
                a.designation,
                a.avatar_url
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.org_id = $1
            AND m.state = 'active'
            AND NOT EXISTS (
              SELECT 1 FROM team_memberships tm
               WHERE tm.team_id = $2
                 AND tm.org_id = m.org_id
                 AND tm.membership_id = m.id
                 AND tm.member_generation = m.activation_generation
                 AND tm.is_active = true
            )
            AND (
              $3 = ''
              OR a.display_name ILIKE $4
              OR coalesce(a.designation, '') ILIKE $4
              OR a.canonical_email ILIKE $4
            )
          ORDER BY lower(coalesce(nullif(btrim(a.display_name), ''), a.canonical_email)) ASC, m.id ASC`,
        [org.orgId, params.teamId, searchTerm, likePattern],
      );

      return res.rows.map((r) => ({
        membershipId: r.membership_id,
        accountId: r.account_id,
        displayName: r.display_name,
        resolvedDisplayName: r.display_name.trim() || r.canonical_email,
        designation: r.designation,
        avatarUrl: r.avatar_url,
        isCurrentUser: r.membership_id === actor.membershipId,
      }));
    });
  }

  public async renameTeam(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
    readonly input: RenameOrgTeamRequest;
  }): Promise<OrgTeamSummaryDto> {
    const trimmed = params.input.name.trim();
    if (!trimmed) {
      throw new DomainError('VALIDATION_ERROR', 'Team name cannot be empty.', 400);
    }

    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamRes = await client.query<{
        id: string;
        name: string;
        archived_at: Date | null;
        row_revision: string;
      }>(
        `SELECT id, name, archived_at, row_revision::text
           FROM org_teams
          WHERE id = $1 AND org_id = $2
          FOR UPDATE`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation Team not found.', 404);
      }
      if (team.archived_at !== null) {
        throw new DomainError('PRECONDITION_FAILED', 'Archived Teams must be restored before renaming.', 412);
      }
      if (
        params.input.expectedRevision !== undefined &&
        Number(team.row_revision) !== params.input.expectedRevision
      ) {
        throw new DomainError('CONFLICT', 'Team was updated elsewhere; reload and retry.', 409);
      }

      const upd = await client.query<{ row_revision: string }>(
        `UPDATE org_teams
            SET name = $2, row_revision = row_revision + 1
          WHERE id = $1
          RETURNING row_revision::text`,
        [team.id, trimmed],
      );

      const cntRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM team_memberships tm
           JOIN memberships m ON m.id = tm.membership_id AND m.org_id = tm.org_id
          WHERE tm.team_id = $1 AND tm.is_active = true AND m.state = 'active' AND m.activation_generation = tm.member_generation`,
        [team.id],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'team.renamed',
        targetKind: 'org_team',
        targetId: team.id,
        metadata: { previousName: team.name, newName: trimmed },
      });

      return {
        teamId: team.id,
        orgId: org.orgId,
        name: trimmed,
        activeMemberCount: Number(cntRes.rows[0]?.cnt ?? 0),
        archivedAtIso: null,
        rowRevision: Number(upd.rows[0]?.row_revision ?? Number(team.row_revision) + 1),
      };
    });
  }

  private async computeTeamImpactInTx(
    client: PoolClient,
    params: {
      readonly orgId: string;
      readonly teamId: string;
      readonly teamName: string;
      readonly operation: 'add_members' | 'remove_member';
      readonly membershipIds: readonly string[];
      readonly actorCanViewProject: (projectId: string) => Promise<boolean>;
      readonly actorCanManageProjectTeam: (projectId: string) => Promise<boolean>;
    },
  ): Promise<TeamMembershipImpactSummaryDto> {
    const linkedProjRes = await client.query<{
      project_id: string;
      name: string;
      level: TeamProjectAccessLevel;
    }>(
      `SELECT plt.project_id, p.name, plt.level
         FROM project_linked_teams plt
         JOIN projects p ON p.id = plt.project_id AND p.org_id = plt.org_id
        WHERE plt.org_id = $1
          AND plt.team_id = $2
          AND plt.is_active = true
          AND p.lifecycle <> 'trashed'
        ORDER BY lower(p.name) ASC`,
      [params.orgId, params.teamId],
    );

    const visibleLinkedProjects: Array<{
      project_id: string;
      name: string;
      level: TeamProjectAccessLevel;
      canRetain: boolean;
    }> = [];
    for (const lp of linkedProjRes.rows) {
      if (await params.actorCanViewProject(lp.project_id)) {
        visibleLinkedProjects.push({
          ...lp,
          canRetain: await params.actorCanManageProjectTeam(lp.project_id),
        });
      }
    }

    const taskImpact = await this.taskOffboarding.previewTeamChangeImpactInTx(client, {
      orgId: params.orgId,
      teamId: params.teamId,
    });
    const scheduleImpact = await this.scheduleOffboarding.previewTeamChangeImpactInTx(client, {
      orgId: params.orgId,
      teamId: params.teamId,
    });

    const uniqueIds = [...new Set(params.membershipIds)].sort();
    const memberImpacts: TeamMemberImpactDto[] = [];

    for (const memId of uniqueIds) {
      const memRes = await client.query<{
        id: string;
        role: OrganisationRole;
        state: 'active' | 'former';
        activation_generation: string;
        display_name: string;
        canonical_email: string;
      }>(
        `SELECT m.id, m.role, m.state, m.activation_generation::text, a.display_name, a.canonical_email
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.id = $1 AND m.org_id = $2`,
        [memId, params.orgId],
      );
      const m = memRes.rows[0];
      if (!m || m.state !== 'active') {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Only active Members of this Organisation can belong to Organisation Teams.',
          412,
        );
      }

      const gen = Number(m.activation_generation);
      const linkedInput = [];
      for (const proj of visibleLinkedProjects) {
        const directRes = await client.query<{ level: ProjectAccessLevel }>(
          `SELECT level
             FROM project_direct_grants
            WHERE project_id = $1
              AND org_id = $2
              AND membership_id = $3
              AND member_generation = $4
              AND is_active = true
            LIMIT 1`,
          [proj.project_id, params.orgId, m.id, gen],
        );

        const otherTeamRes = await client.query<{ level: TeamProjectAccessLevel }>(
          `SELECT plt.level
             FROM project_linked_teams plt
             JOIN org_teams ot ON ot.id = plt.team_id AND ot.org_id = plt.org_id
             JOIN team_memberships tm
               ON tm.team_id = plt.team_id
              AND tm.org_id = plt.org_id
              AND tm.membership_id = $3
              AND tm.member_generation = $4
              AND tm.is_active = true
            WHERE plt.project_id = $1
              AND plt.org_id = $2
              AND plt.team_id <> $5
              AND plt.is_active = true
              AND ot.archived_at IS NULL`,
          [proj.project_id, params.orgId, m.id, gen, params.teamId],
        );

        let highestOther: TeamProjectAccessLevel | null = null;
        for (const row of otherTeamRes.rows) {
          if (row.level === 'edit') {
            highestOther = 'edit';
            break;
          }
          highestOther = 'view';
        }

        linkedInput.push({
          projectId: proj.project_id,
          projectName: proj.name,
          teamLinkLevel: proj.level,
          directGrantLevel: directRes.rows[0]?.level ?? null,
          highestOtherActiveTeamLevel: highestOther,
        });
      }

      const deltas = computeProjectAccessDeltaForTeamChange({
        targetRole: m.role,
        operation: params.operation === 'add_members' ? 'add_member' : 'remove_member',
        linkedProjects: linkedInput,
      });

      const retainMap = new Map(visibleLinkedProjects.map((p) => [p.project_id, p.canRetain]));

      memberImpacts.push({
        membershipId: m.id,
        displayName: m.display_name.trim() || m.canonical_email,
        projectDeltas: deltas.map((d) => ({
          ...d,
          actorCanRetainIndividually: retainMap.get(d.projectId) ?? false,
        })),
        downstreamContractSummary: {
          affectedTeamTaskCount: taskImpact.affectedTeamTaskCount,
          affectedFutureScheduleCount: scheduleImpact.affectedFutureScheduleCount,
        },
      });
    }

    const requiresMaterialImpactConfirmation =
      visibleLinkedProjects.length > 0 ||
      taskImpact.affectedTeamTaskCount > 0 ||
      scheduleImpact.affectedFutureScheduleCount > 0;

    return {
      teamId: params.teamId,
      teamName: params.teamName,
      operation: params.operation,
      requiresMaterialImpactConfirmation,
      memberImpacts,
    };
  }

  public async previewTeamMembershipImpact(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
    readonly input: TeamImpactPreviewRequest;
  }): Promise<TeamMembershipImpactSummaryDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamRes = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM org_teams WHERE id = $1 AND org_id = $2`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation Team not found.', 404);
      }

      return this.computeTeamImpactInTx(client, {
        orgId: org.orgId,
        teamId: team.id,
        teamName: team.name,
        operation: params.input.operation,
        membershipIds: params.input.membershipIds,
        actorCanViewProject: async (projectId) => {
          const eff = await this.authz.getEffectiveProjectAccessInTx(client, actor, org, projectId);
          return Boolean(eff?.level);
        },
        actorCanManageProjectTeam: async (projectId) => {
          const eff = await this.authz.getEffectiveProjectAccessInTx(client, actor, org, projectId);
          return eff?.level === 'full';
        },
      });
    });
  }

  public async addTeamMembers(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
    readonly input: AddTeamMembersRequest;
  }): Promise<{ readonly addedMembershipIds: readonly string[]; readonly teamRevision: number }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamRes = await client.query<{
        id: string;
        name: string;
        archived_at: Date | null;
      }>(
        `SELECT id, name, archived_at FROM org_teams WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team || team.archived_at !== null) {
        throw new DomainError('PRECONDITION_FAILED', 'Active Organisation Team not found.', 412);
      }

      const sortedIds = [...new Set(params.input.membershipIds)].sort();
      const added: string[] = [];

      const linkedProjectsRes = await client.query<{ project_id: string }>(
        `SELECT project_id FROM project_linked_teams WHERE org_id = $1 AND team_id = $2 AND is_active = true`,
        [org.orgId, team.id],
      );
      const linkedProjectIds = linkedProjectsRes.rows.map((r) => r.project_id);

      for (const memId of sortedIds) {
        const memRes = await client.query<{
          id: string;
          account_id: string;
          state: 'active' | 'former';
          activation_generation: string;
        }>(
          `SELECT id, account_id, state, activation_generation::text
             FROM memberships
            WHERE id = $1 AND org_id = $2
            FOR UPDATE`,
          [memId, org.orgId],
        );
        const target = memRes.rows[0];
        if (!target || target.state !== 'active') {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Only active Organisation Members can be added to a Team.',
            412,
          );
        }

        const gen = Number(target.activation_generation);
        const ins = await client.query<{ id: string }>(
          `INSERT INTO team_memberships (org_id, team_id, membership_id, member_generation, is_active, removed_at)
           VALUES ($1, $2, $3, $4, true, NULL)
           ON CONFLICT (team_id, membership_id, member_generation)
           DO UPDATE SET is_active = true, removed_at = NULL
           RETURNING id`,
          [org.orgId, team.id, target.id, gen],
        );
        if (ins.rows[0]) {
          added.push(target.id);
        }

        await this.lifecycle.recordAccessInvalidationInTx(client, {
          orgId: org.orgId,
          accountId: target.account_id,
          membershipId: target.id,
          previousGeneration: gen,
          newGeneration: gen,
          reason: 'team_membership_changed',
          affectedProjectIds: linkedProjectIds,
        });
      }

      const upd = await client.query<{ row_revision: string }>(
        `UPDATE org_teams SET row_revision = row_revision + 1 WHERE id = $1 RETURNING row_revision::text`,
        [team.id],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'team.members_added',
        targetKind: 'org_team',
        targetId: team.id,
        metadata: { membershipIds: added, affectedProjectIds: linkedProjectIds },
      });

      if (linkedProjectIds.length > 0 && added.length > 0) {
        await this.auditJobs.enqueueOutboxInTx(client, {
          orgId: org.orgId,
          topic: 'team.impact_reconciliation',
          idempotencyKey: `team-add:${team.id}:${Date.now()}:${added.length}`,
          payload: {
            orgId: org.orgId,
            teamId: team.id,
            action: 'add_members',
            membershipIds: added,
            affectedProjectIds: linkedProjectIds,
          },
        });
      }

      return {
        addedMembershipIds: added,
        teamRevision: Number(upd.rows[0]?.row_revision ?? 1),
      };
    });
  }

  public async removeTeamMember(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
    readonly input: RemoveTeamMemberRequest;
  }): Promise<{
    readonly removedMembershipId: string;
    readonly retainedProjectIds: readonly string[];
  }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamRes = await client.query<{ id: string; archived_at: Date | null }>(
        `SELECT id, archived_at FROM org_teams WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation Team not found.', 404);
      }

      const memRes = await client.query<{
        id: string;
        account_id: string;
        state: 'active' | 'former';
        activation_generation: string;
      }>(
        `SELECT id, account_id, state, activation_generation::text
           FROM memberships
          WHERE id = $1 AND org_id = $2
          FOR UPDATE`,
        [params.input.membershipId, org.orgId],
      );
      const target = memRes.rows[0];
      if (!target) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation Member not found.', 404);
      }
      const targetGen = Number(target.activation_generation);

      const linkedProjectsRes = await client.query<{
        project_id: string;
        level: TeamProjectAccessLevel;
      }>(
        `SELECT project_id, level
           FROM project_linked_teams
          WHERE org_id = $1 AND team_id = $2 AND is_active = true`,
        [org.orgId, team.id],
      );
      const linkedMap = new Map(linkedProjectsRes.rows.map((r) => [r.project_id, r.level]));

      // Optional authorised retention onto Project Team as individual member
      const retainedProjectIds: string[] = [];
      for (const projId of [...new Set(params.input.retainOnProjectIds)]) {
        const linkedLevel = linkedMap.get(projId);
        if (!linkedLevel || target.state !== 'active') {
          continue;
        }
        await this.authz.requireProjectActionInTx(client, actor, org, projId, 'manage_project_team');

        await client.query(
          `INSERT INTO project_team_members (org_id, project_id, membership_id, member_generation, is_active)
           VALUES ($1, $2, $3, $4, true)
           ON CONFLICT (project_id, membership_id, member_generation)
           DO UPDATE SET is_active = true`,
          [org.orgId, projId, target.id, targetGen],
        );

        // Create explicit individual Project direct grant ONLY if none already exists
        await client.query(
          `INSERT INTO project_direct_grants (org_id, project_id, membership_id, member_generation, level, is_active)
           VALUES ($1, $2, $3, $4, $5, true)
           ON CONFLICT (project_id, membership_id, member_generation) DO NOTHING`,
          [org.orgId, projId, target.id, targetGen, linkedLevel],
        );
        retainedProjectIds.push(projId);
      }

      await client.query(
        `UPDATE team_memberships
            SET is_active = false, removed_at = now()
          WHERE org_id = $1 AND team_id = $2 AND membership_id = $3 AND is_active = true`,
        [org.orgId, team.id, target.id],
      );

      await client.query(
        `UPDATE org_teams SET row_revision = row_revision + 1 WHERE id = $1`,
        [team.id],
      );

      const affectedProjectIds = linkedProjectsRes.rows.map((r) => r.project_id);
      await this.lifecycle.recordAccessInvalidationInTx(client, {
        orgId: org.orgId,
        accountId: target.account_id,
        membershipId: target.id,
        previousGeneration: targetGen,
        newGeneration: targetGen,
        reason: 'team_membership_changed',
        affectedProjectIds,
      });

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'team.member_removed',
        targetKind: 'org_team',
        targetId: team.id,
        metadata: {
          removedMembershipId: target.id,
          retainedProjectIds,
          affectedProjectIds,
        },
      });

      if (affectedProjectIds.length > 0) {
        await this.auditJobs.enqueueOutboxInTx(client, {
          orgId: org.orgId,
          topic: 'team.impact_reconciliation',
          idempotencyKey: `team-remove:${team.id}:${target.id}:${Date.now()}`,
          payload: {
            orgId: org.orgId,
            teamId: team.id,
            action: 'remove_member',
            membershipIds: [target.id],
            affectedProjectIds,
          },
        });
      }

      return { removedMembershipId: target.id, retainedProjectIds };
    });
  }

  public async previewArchiveTeam(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
  }): Promise<ArchiveTeamPreviewDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamRes = await client.query<{ id: string; name: string; archived_at: Date | null }>(
        `SELECT id, name, archived_at FROM org_teams WHERE id = $1 AND org_id = $2`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team || team.archived_at !== null) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Active Organisation Team not found.', 404);
      }

      const cntRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM team_memberships tm
           JOIN memberships m ON m.id = tm.membership_id AND m.org_id = tm.org_id
          WHERE tm.team_id = $1 AND tm.is_active = true AND m.state = 'active' AND m.activation_generation = tm.member_generation`,
        [team.id],
      );

      const linkedProjRes = await client.query<{
        project_id: string;
        name: string;
        level: TeamProjectAccessLevel;
      }>(
        `SELECT plt.project_id, p.name, plt.level
           FROM project_linked_teams plt
           JOIN projects p ON p.id = plt.project_id AND p.org_id = plt.org_id
          WHERE plt.org_id = $1 AND plt.team_id = $2 AND plt.is_active = true AND p.lifecycle <> 'trashed'
          ORDER BY lower(p.name) ASC`,
        [org.orgId, team.id],
      );

      const taskImpact = await this.taskOffboarding.previewTeamChangeImpactInTx(client, {
        orgId: org.orgId,
        teamId: team.id,
      });
      const scheduleImpact = await this.scheduleOffboarding.previewTeamChangeImpactInTx(client, {
        orgId: org.orgId,
        teamId: team.id,
      });

      return {
        teamId: team.id,
        teamName: team.name,
        activeMemberCount: Number(cntRes.rows[0]?.cnt ?? 0),
        linkedProjectCount: linkedProjRes.rows.length,
        linkedProjects: linkedProjRes.rows.map((r) => ({
          projectId: r.project_id,
          name: r.name,
          linkLevel: r.level,
        })),
        downstreamTaskTeamCount: taskImpact.affectedTeamTaskCount,
        downstreamScheduleTeamCount: scheduleImpact.affectedFutureScheduleCount,
      };
    });
  }

  /**
   * Archives an Organisation Team:
   * - Disables live `project_linked_teams` so Team-derived Project access/participation stops immediately
   *   AND never auto-reactivates upon future Restore.
   * - Preserves historical `team_memberships` and Team identity.
   */
  public async archiveTeam(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
  }): Promise<OrgTeamSummaryDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamRes = await client.query<{
        id: string;
        name: string;
        archived_at: Date | null;
      }>(
        `SELECT id, name, archived_at FROM org_teams WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team || team.archived_at !== null) {
        throw new DomainError('PRECONDITION_FAILED', 'Active Organisation Team not found.', 412);
      }

      const updRes = await client.query<{ archived_at: Date; row_revision: string }>(
        `UPDATE org_teams
            SET archived_at = now(), row_revision = row_revision + 1
          WHERE id = $1
          RETURNING archived_at, row_revision::text`,
        [team.id],
      );

      // Disable live Project links explicitly so Restore never auto-resumes former Project access
      const deactivatedLinks = await client.query<{ project_id: string }>(
        `UPDATE project_linked_teams
            SET is_active = false
          WHERE org_id = $1 AND team_id = $2 AND is_active = true
          RETURNING project_id`,
        [org.orgId, team.id],
      );
      const affectedProjectIds = deactivatedLinks.rows.map((r) => r.project_id);

      await this.taskOffboarding.handleTeamArchivedInTx(client, {
        orgId: org.orgId,
        teamId: team.id,
      });
      await this.scheduleOffboarding.handleTeamArchivedInTx(client, {
        orgId: org.orgId,
        teamId: team.id,
      });

      const activeMemRes = await client.query<{
        id: string;
        account_id: string;
        activation_generation: string;
      }>(
        `SELECT m.id, m.account_id, m.activation_generation::text
           FROM team_memberships tm
           JOIN memberships m ON m.id = tm.membership_id AND m.org_id = tm.org_id
          WHERE tm.org_id = $1 AND tm.team_id = $2 AND tm.is_active = true AND m.state = 'active'`,
        [org.orgId, team.id],
      );

      for (const m of activeMemRes.rows) {
        const gen = Number(m.activation_generation);
        await this.lifecycle.recordAccessInvalidationInTx(client, {
          orgId: org.orgId,
          accountId: m.account_id,
          membershipId: m.id,
          previousGeneration: gen,
          newGeneration: gen,
          reason: 'team_archived',
          affectedProjectIds,
        });
      }

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'team.archived',
        targetKind: 'org_team',
        targetId: team.id,
        metadata: { name: team.name, affectedProjectIds },
      });

      if (affectedProjectIds.length > 0) {
        await this.lifecycle.notifyAuthorisedRolesInTx(client, {
          orgId: org.orgId,
          roles: ['admin', 'owner'],
          category: 'team_impact',
          triggerKeyBase: `team-archived:${team.id}:${updRes.rows[0]!.row_revision}`,
          title: `Team "${team.name}" archived`,
          body: `Derived Team participation ended across ${affectedProjectIds.length} linked project(s). Independent grants and shared records remain intact.`,
          metadata: { teamId: team.id, affectedProjectIds },
        });
      }

      return {
        teamId: team.id,
        orgId: org.orgId,
        name: team.name,
        activeMemberCount: activeMemRes.rows.length,
        archivedAtIso: updRes.rows[0]!.archived_at.toISOString(),
        rowRevision: Number(updRes.rows[0]!.row_revision),
      };
    });
  }

  /**
   * Restores an archived Organisation Team using same stable Team ID.
   * Revalidates current Member active states/generations (never resurrects Former Members)
   * and NEVER auto-reactivates prior Project links, grants, or Task/Schedule assignments.
   */
  public async restoreTeam(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly teamId: string;
  }): Promise<OrgTeamSummaryDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'manage_teams');

      const teamRes = await client.query<{
        id: string;
        name: string;
        archived_at: Date | null;
      }>(
        `SELECT id, name, archived_at FROM org_teams WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team || team.archived_at === null) {
        throw new DomainError('PRECONDITION_FAILED', 'Archived Organisation Team not found.', 412);
      }

      // Prune stale / Former Member rows before restoring team availability
      await client.query(
        `UPDATE team_memberships tm
            SET is_active = false, removed_at = COALESCE(tm.removed_at, now())
           FROM memberships m
          WHERE tm.team_id = $1
            AND tm.org_id = $2
            AND tm.membership_id = m.id
            AND tm.is_active = true
            AND (m.state <> 'active' OR m.activation_generation <> tm.member_generation)`,
        [team.id, org.orgId],
      );

      const updRes = await client.query<{ row_revision: string }>(
        `UPDATE org_teams
            SET archived_at = NULL, row_revision = row_revision + 1
          WHERE id = $1
          RETURNING row_revision::text`,
        [team.id],
      );

      const cntRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM team_memberships tm
           JOIN memberships m ON m.id = tm.membership_id AND m.org_id = tm.org_id
          WHERE tm.team_id = $1 AND tm.is_active = true AND m.state = 'active' AND m.activation_generation = tm.member_generation`,
        [team.id],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'team.restored',
        targetKind: 'org_team',
        targetId: team.id,
        metadata: { name: team.name },
      });

      return {
        teamId: team.id,
        orgId: org.orgId,
        name: team.name,
        activeMemberCount: Number(cntRes.rows[0]?.cnt ?? 0),
        archivedAtIso: null,
        rowRevision: Number(updRes.rows[0]?.row_revision ?? 1),
      };
    });
  }
}
