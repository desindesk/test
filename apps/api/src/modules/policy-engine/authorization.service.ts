import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  DomainError,
  type EffectiveProjectAccess,
  type OrganisationAction,
  type OrganisationLifecycle,
  type OrganisationPolicyState,
  type PolicyActor,
  type PrivateResourceDescriptor,
  type ProjectAction,
  type ProjectPolicyInput,
  evaluateEffectiveProjectAccess,
  evaluateOrganisationAction,
  evaluatePrivateRecordAccess,
  evaluateProjectAction,
} from '@cwos/domain';
import { PostgresDatabase } from '@cwos/database';

/**
 * Centralised, transaction-aware server-side authorisation service (Prompt §7, Tech §3.1, §33.1).
 * Revalidates actor, active membership generation, organisation lifecycle, direct/team Project grants,
 * and private ownership inside the active PostgreSQL transaction.
 */
@Injectable()
export class AuthorizationService {
  constructor(@Inject(PostgresDatabase) private readonly db: PostgresDatabase) {}

  public async loadActorAndOrgInTx(
    client: PoolClient,
    accountId: string,
    options: { readonly recentlyReauthenticated?: boolean } = {},
  ): Promise<{ actor: PolicyActor; org: OrganisationPolicyState } | null> {
    const res = await client.query<{
      membership_id: string;
      org_id: string;
      role: 'member' | 'admin' | 'owner';
      state: 'active' | 'former';
      activation_generation: string;
      org_lifecycle: OrganisationLifecycle;
      primary_owner_membership_id: string;
    }>(
      `SELECT m.id AS membership_id,
              m.org_id,
              m.role,
              m.state,
              m.activation_generation::text,
              o.lifecycle AS org_lifecycle,
              o.primary_owner_membership_id
         FROM memberships m
         JOIN organisations o ON o.id = m.org_id
        WHERE m.account_id = $1 AND m.state = 'active'
        LIMIT 1`,
      [accountId],
    );

    const row = res.rows[0];
    if (!row) {
      return null;
    }

    const actor: PolicyActor = {
      accountId,
      orgId: row.org_id,
      membershipId: row.membership_id,
      role: row.role,
      membershipState: row.state,
      activationGeneration: Number(row.activation_generation),
      isPrimaryOwner: row.primary_owner_membership_id === row.membership_id,
      recentlyReauthenticated: options.recentlyReauthenticated ?? false,
    };

    const org: OrganisationPolicyState = {
      orgId: row.org_id,
      lifecycle: row.org_lifecycle,
      primaryOwnerMembershipId: row.primary_owner_membership_id,
    };

    return { actor, org };
  }

  public async resolveProjectPolicyInputInTx(
    client: PoolClient,
    projectId: string,
    actor: PolicyActor,
  ): Promise<ProjectPolicyInput | null> {
    const projRes = await client.query<{
      id: string;
      org_id: string;
      lifecycle: 'active' | 'archived' | 'trashed';
    }>(
      `SELECT id, org_id, lifecycle
         FROM projects
        WHERE id = $1`,
      [projectId],
    );

    const proj = projRes.rows[0];
    if (!proj) {
      return null;
    }

    // Never disclose projects across Organisation boundaries
    if (proj.org_id !== actor.orgId) {
      return null;
    }

    const directRes = await client.query<{
      membership_id: string;
      member_generation: string;
      level: 'view' | 'edit' | 'full';
      is_active: boolean;
    }>(
      `SELECT membership_id, member_generation::text, level, is_active
         FROM project_direct_grants
        WHERE project_id = $1
          AND org_id = $2
          AND membership_id = $3
          AND member_generation = $4
          AND is_active = true
        LIMIT 1`,
      [projectId, actor.orgId, actor.membershipId, actor.activationGeneration],
    );

    const teamRes = await client.query<{
      team_id: string;
      team_archived: boolean;
      level: 'view' | 'edit';
      member_generation: string;
    }>(
      `SELECT plt.team_id,
              (ot.archived_at IS NOT NULL) AS team_archived,
              plt.level,
              tm.member_generation::text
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
          AND plt.is_active = true`,
      [projectId, actor.orgId, actor.membershipId, actor.activationGeneration],
    );

    const directRow = directRes.rows[0];
    return {
      projectId: proj.id,
      orgId: proj.org_id,
      lifecycle: proj.lifecycle,
      directGrant: directRow
        ? {
            membershipId: directRow.membership_id,
            memberGeneration: Number(directRow.member_generation),
            level: directRow.level,
            isActive: directRow.is_active,
          }
        : null,
      linkedTeamGrants: teamRes.rows.map((r) => ({
        teamId: r.team_id,
        teamArchived: r.team_archived,
        actorMemberOfTeam: true,
        memberGeneration: Number(r.member_generation),
        level: r.level,
      })),
    };
  }

  public async getEffectiveProjectAccessInTx(
    client: PoolClient,
    actor: PolicyActor,
    org: OrganisationPolicyState,
    projectId: string,
  ): Promise<EffectiveProjectAccess | null> {
    const projectInput = await this.resolveProjectPolicyInputInTx(client, projectId, actor);
    if (!projectInput) {
      return null;
    }
    return evaluateEffectiveProjectAccess(actor, org, projectInput);
  }

  public async requireProjectActionInTx(
    client: PoolClient,
    actor: PolicyActor,
    org: OrganisationPolicyState,
    projectId: string,
    action: ProjectAction,
  ): Promise<EffectiveProjectAccess> {
    const projectInput = await this.resolveProjectPolicyInputInTx(client, projectId, actor);
    if (!projectInput) {
      // Return neutral 404 to prevent cross-tenant or inaccessible Project ID enumeration
      throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Project not found or not accessible.', 404);
    }
    const effective = evaluateEffectiveProjectAccess(actor, org, projectInput);
    const decision = evaluateProjectAction(actor, org, projectInput, action);
    if (!decision.allowed || !effective.level) {
      if (!effective.level) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Project not found or not accessible.', 404);
      }
      if (decision.reason === 'ORG_RESTRICTED_READ_ONLY') {
        throw new DomainError(
          'ORG_RESTRICTED',
          'This organisation is read-only. You can still view and search existing work.',
          403,
        );
      }
      if (decision.reason === 'ORG_PENDING_DELETION') {
        throw new DomainError(
          'ORG_PENDING_DELETION',
          'Organisation is pending deletion; workspace writes are suspended.',
          403,
        );
      }
      throw new DomainError('FORBIDDEN', `Action ${action} is not permitted.`, 403, {
        reason: decision.reason,
      });
    }
    return effective;
  }

  public requireOrganisationAction(
    actor: PolicyActor,
    org: OrganisationPolicyState,
    action: OrganisationAction,
  ): void {
    const decision = evaluateOrganisationAction(actor, org, action);
    if (!decision.allowed) {
      if (decision.reason === 'REAUTH_REQUIRED') {
        throw new DomainError('REAUTH_REQUIRED', 'Fresh reauthentication is required.', 401);
      }
      if (decision.reason === 'ORG_RESTRICTED_READ_ONLY') {
        throw new DomainError(
          'ORG_RESTRICTED',
          'This organisation is read-only. Normal shared writes are disabled.',
          403,
        );
      }
      if (decision.reason === 'PRIMARY_OWNER_MUST_TRANSFER_BEFORE_EXIT') {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'The Primary Owner must complete an accepted Primary Ownership transfer before exiting.',
          412,
        );
      }
      throw new DomainError('FORBIDDEN', `Organisation action ${action} is not permitted.`, 403, {
        reason: decision.reason,
      });
    }
  }

  public requirePrivateRecordAccess(
    actor: PolicyActor,
    resource: PrivateResourceDescriptor,
  ): void {
    const decision = evaluatePrivateRecordAccess(actor, resource);
    if (!decision.allowed) {
      throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Resource not found or not accessible.', 404);
    }
  }

  public async withAuthorisedTx<T>(
    accountId: string,
    fn: (ctx: {
      client: PoolClient;
      actor: PolicyActor;
      org: OrganisationPolicyState;
    }) => Promise<T>,
    options: { readonly recentlyReauthenticated?: boolean } = {},
  ): Promise<T> {
    return this.db.withTransaction(async (client) => {
      const loaded = await this.loadActorAndOrgInTx(client, accountId, options);
      if (!loaded) {
        throw new DomainError(
          'FORBIDDEN',
          'An active Organisation membership is required for this action.',
          403,
        );
      }
      return fn({ client, actor: loaded.actor, org: loaded.org });
    });
  }
}
