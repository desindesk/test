import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  type OrganisationRole,
  evaluateMemberProfileFieldEditAuthority,
  evaluateOrdinaryRoleTransition,
} from '@cwos/domain';
import type {
  ActiveMemberSummaryDto,
  ChangeMemberRoleRequest,
  FormerMemberRowDto,
  ManageMemberRowDto,
  MemberDetailsDto,
  OffboardingImpactSummaryDto,
  UpdateMemberProfileRequest,
} from '@cwos/api-contracts';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';
import { MembershipLifecycleService } from '../organisations-governance/membership-lifecycle.service.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';

@Injectable()
export class PeopleService {
  constructor(
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
    @Inject(MembershipLifecycleService) private readonly lifecycle: MembershipLifecycleService,
  ) {}

  /**
   * Lists active Organisation Members alphabetically without duplicating rows for multiple Teams.
   * Excludes pending invitees and Former Members. Allows duplicate display names (distinguished by membershipId).
   */
  public async listActiveMembers(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly search?: string;
  }): Promise<readonly ActiveMemberSummaryDto[]> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'view_org_workspace');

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
            AND (
              $2 = ''
              OR a.display_name ILIKE $3
              OR coalesce(a.designation, '') ILIKE $3
              OR a.canonical_email ILIKE $3
            )
          ORDER BY lower(coalesce(nullif(btrim(a.display_name), ''), a.canonical_email)) ASC, m.id ASC`,
        [org.orgId, searchTerm, likePattern],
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

  /**
   * Reads authoritative Member Details from shared `accounts` + `memberships` + active `org_teams`.
   */
  public async getMemberDetails(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly membershipId: string;
  }): Promise<MemberDetailsDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'view_org_workspace');

      const memRes = await client.query<{
        membership_id: string;
        account_id: string;
        role: OrganisationRole;
        state: 'active' | 'former';
        activation_generation: string;
        extension: string | null;
        employee_id: string | null;
        display_name: string;
        canonical_email: string;
        designation: string | null;
        phone: string | null;
        avatar_url: string | null;
        profile_revision: string;
      }>(
        `SELECT m.id AS membership_id,
                m.account_id,
                m.role,
                m.state,
                m.activation_generation::text,
                m.extension,
                m.employee_id,
                a.display_name,
                a.canonical_email,
                a.designation,
                a.phone,
                a.avatar_url,
                a.profile_revision::text
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.id = $1 AND m.org_id = $2`,
        [params.membershipId, org.orgId],
      );

      const m = memRes.rows[0];
      if (!m || m.state !== 'active') {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Active Member not found.', 404);
      }

      const teamsRes = await client.query<{
        team_id: string;
        name: string;
        archived_at: Date | null;
      }>(
        `SELECT ot.id AS team_id, ot.name, ot.archived_at
           FROM team_memberships tm
           JOIN org_teams ot ON ot.id = tm.team_id AND ot.org_id = tm.org_id
          WHERE tm.org_id = $1
            AND tm.membership_id = $2
            AND tm.member_generation = $3
            AND tm.is_active = true
            AND ot.archived_at IS NULL
          ORDER BY lower(ot.name) ASC`,
        [org.orgId, m.membership_id, Number(m.activation_generation)],
      );

      const authEval = evaluateMemberProfileFieldEditAuthority({
        actorMembershipId: actor.membershipId,
        actorRole: actor.role,
        actorState: actor.membershipState,
        targetMembershipId: m.membership_id,
        targetState: m.state,
        orgLifecycle: org.lifecycle,
        requestedFields: [],
      });

      return {
        membershipId: m.membership_id,
        accountId: m.account_id,
        displayName: m.display_name,
        resolvedDisplayName: m.display_name.trim() || m.canonical_email,
        canonicalEmail: m.canonical_email,
        designation: m.designation,
        phone: m.phone,
        avatarUrl: m.avatar_url,
        extension: m.extension,
        employeeId: m.employee_id,
        profileRevision: Number(m.profile_revision),
        isCurrentUser: m.membership_id === actor.membershipId,
        isPrimaryOwner: m.membership_id === org.primaryOwnerMembershipId,
        role: m.role,
        teams: teamsRes.rows.map((t) => ({
          teamId: t.team_id,
          name: t.name,
          archivedAtIso: t.archived_at?.toISOString() ?? null,
        })),
        editableFields: authEval.allowed ? authEval.allowedFields : [],
        canLeaveOrganisation:
          m.membership_id === actor.membershipId &&
          m.membership_id !== org.primaryOwnerMembershipId,
      };
    });
  }

  /**
   * Updates authoritative Member Details / Profile Information enforcing field-level authority
   * and refusing canonical Email changes (account holder Account & Security only).
   */
  public async updateMemberProfile(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly membershipId: string;
    readonly input: UpdateMemberProfileRequest;
  }): Promise<MemberDetailsDto> {
    await this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }

      const targetRes = await client.query<{
        membership_id: string;
        account_id: string;
        state: 'active' | 'former';
        profile_revision: string;
        display_name: string;
        designation: string | null;
        phone: string | null;
        avatar_url: string | null;
        extension: string | null;
        employee_id: string | null;
      }>(
        `SELECT m.id AS membership_id,
                m.account_id,
                m.state,
                a.profile_revision::text,
                a.display_name,
                a.designation,
                a.phone,
                a.avatar_url,
                m.extension,
                m.employee_id
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.id = $1 AND m.org_id = $2
          FOR UPDATE OF m, a`,
        [params.membershipId, org.orgId],
      );
      const target = targetRes.rows[0];
      if (!target || target.state !== 'active') {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Active Member not found.', 404);
      }

      const requestedFields = Object.entries(params.input)
        .filter(([k, v]) => k !== 'expectedProfileRevision' && v !== undefined)
        .map(([k]) => k);

      const authEval = evaluateMemberProfileFieldEditAuthority({
        actorMembershipId: actor.membershipId,
        actorRole: actor.role,
        actorState: actor.membershipState,
        targetMembershipId: target.membership_id,
        targetState: target.state,
        orgLifecycle: org.lifecycle,
        requestedFields,
      });

      if (!authEval.allowed) {
        if (authEval.reason === 'ORG_RESTRICTED_READ_ONLY') {
          throw new DomainError('ORG_RESTRICTED', 'Organisation is read-only.', 403);
        }
        throw new DomainError(
          'FORBIDDEN',
          'You do not have permission to edit one or more selected profile fields.',
          403,
          { reason: authEval.reason },
        );
      }

      if (
        params.input.expectedProfileRevision !== undefined &&
        Number(target.profile_revision) !== params.input.expectedProfileRevision
      ) {
        throw new DomainError(
          'CONFLICT',
          'This profile was updated elsewhere. Review the latest values and save again.',
          409,
        );
      }

      const nextDisplayName =
        params.input.displayName !== undefined ? params.input.displayName.trim() : target.display_name;
      const nextDesignation =
        params.input.designation !== undefined
          ? (params.input.designation?.trim() || null)
          : target.designation;
      const nextPhone =
        params.input.phone !== undefined ? (params.input.phone?.trim() || null) : target.phone;
      const nextAvatarUrl =
        params.input.avatarUrl !== undefined
          ? (params.input.avatarUrl?.trim() || null)
          : target.avatar_url;
      const nextExtension =
        params.input.extension !== undefined
          ? (params.input.extension?.trim() || null)
          : target.extension;
      const nextEmployeeId =
        params.input.employeeId !== undefined
          ? (params.input.employeeId?.trim() || null)
          : target.employee_id;

      await client.query(
        `UPDATE accounts
            SET display_name = $2,
                designation = $3,
                phone = $4,
                avatar_url = $5,
                profile_revision = profile_revision + 1
          WHERE id = $1`,
        [target.account_id, nextDisplayName, nextDesignation, nextPhone, nextAvatarUrl],
      );

      await client.query(
        `UPDATE memberships
            SET extension = $2,
                employee_id = $3,
                row_revision = row_revision + 1
          WHERE id = $1`,
        [target.membership_id, nextExtension, nextEmployeeId],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'member.profile_updated',
        targetKind: 'membership',
        targetId: target.membership_id,
        metadata: { updatedFields: requestedFields },
      });
    });

    return this.getMemberDetails({
      accountId: params.accountId,
      orgId: params.orgId,
      membershipId: params.membershipId,
    });
  }

  public async listManageMembers(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly search?: string;
  }): Promise<readonly ManageMemberRowDto[]> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');

      const searchTerm = params.search?.trim() || '';
      const likePattern = `%${searchTerm}%`;

      const res = await client.query<{
        membership_id: string;
        account_id: string;
        display_name: string;
        canonical_email: string;
        designation: string | null;
        role: OrganisationRole;
        joined_at: Date;
      }>(
        `SELECT m.id AS membership_id,
                m.account_id,
                a.display_name,
                a.canonical_email,
                a.designation,
                m.role,
                m.joined_at
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.org_id = $1
            AND m.state = 'active'
            AND (
              $2 = ''
              OR a.display_name ILIKE $3
              OR coalesce(a.designation, '') ILIKE $3
              OR a.canonical_email ILIKE $3
            )
          ORDER BY lower(coalesce(nullif(btrim(a.display_name), ''), a.canonical_email)) ASC, m.id ASC`,
        [org.orgId, searchTerm, likePattern],
      );

      return res.rows.map((r) => ({
        membershipId: r.membership_id,
        accountId: r.account_id,
        displayName: r.display_name,
        resolvedDisplayName: r.display_name.trim() || r.canonical_email,
        canonicalEmail: r.canonical_email,
        designation: r.designation,
        role: r.role,
        isPrimaryOwner: r.membership_id === org.primaryOwnerMembershipId,
        joinedAtIso: r.joined_at.toISOString(),
        canPromoteToAdmin: org.lifecycle === 'active' && r.role === 'member',
        canDemoteToMember: org.lifecycle === 'active' && r.role === 'admin',
        canRemoveFromOrg: org.lifecycle === 'active' && r.role !== 'owner',
      }));
    });
  }

  public async listFormerMembers(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly search?: string;
  }): Promise<readonly FormerMemberRowDto[]> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');

      const searchTerm = params.search?.trim() || '';
      const likePattern = `%${searchTerm}%`;

      const res = await client.query<{
        membership_id: string;
        account_id: string;
        display_name: string;
        canonical_email: string;
        employee_id: string | null;
        ended_at: Date | null;
        ended_reason: string | null;
        has_pending_reinvite: boolean;
      }>(
        `SELECT m.id AS membership_id,
                m.account_id,
                a.display_name,
                a.canonical_email,
                m.employee_id,
                m.ended_at,
                m.ended_reason,
                EXISTS (
                  SELECT 1 FROM organisation_invitations i
                   WHERE i.org_id = m.org_id
                     AND i.invited_email = a.canonical_email
                     AND i.status = 'pending'
                     AND i.expires_at > now()
                ) AS has_pending_reinvite
           FROM memberships m
           JOIN accounts a ON a.id = m.account_id
          WHERE m.org_id = $1
            AND m.state = 'former'
            AND (
              $2 = ''
              OR a.display_name ILIKE $3
              OR a.canonical_email ILIKE $3
              OR coalesce(m.employee_id, '') ILIKE $3
            )
          ORDER BY m.ended_at DESC NULLS LAST, lower(a.canonical_email) ASC`,
        [org.orgId, searchTerm, likePattern],
      );

      return res.rows.map((r) => ({
        membershipId: r.membership_id,
        accountId: r.account_id,
        displayName: r.display_name,
        resolvedDisplayName: r.display_name.trim() || r.canonical_email,
        canonicalEmail: r.canonical_email,
        employeeId: r.employee_id,
        endedAtIso: r.ended_at?.toISOString() ?? null,
        endedReason: r.ended_reason,
        hasPendingReinvite: r.has_pending_reinvite,
      }));
    });
  }

  /**
   * Promotes Member -> Admin or demotes Admin -> Member (Owner changes belong in Organisation Management).
   * Immediate effective role update (no sign-out required) while preserving independent direct/Team grants.
   */
  public async changeMemberRole(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly targetMembershipId: string;
    readonly input: ChangeMemberRoleRequest;
  }): Promise<{ readonly membershipId: string; readonly role: 'member' | 'admin' }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'promote_member_or_demote_admin');

      const targetRes = await client.query<{
        id: string;
        account_id: string;
        role: OrganisationRole;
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
      if (!target || target.state !== 'active') {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Active Member not found.', 404);
      }

      const roleEval = evaluateOrdinaryRoleTransition({
        actorRole: actor.role,
        actorState: actor.membershipState,
        orgLifecycle: org.lifecycle,
        targetCurrentRole: target.role,
        targetState: target.state,
        requestedNextRole: params.input.targetRole,
      });

      if (!roleEval.allowed) {
        if (roleEval.reason === 'OWNER_GOVERNANCE_REQUIRED') {
          throw new DomainError(
            'FORBIDDEN',
            'Owner changes must use protected Organisation Management workflows.',
            403,
          );
        }
        if (roleEval.reason === 'ORG_RESTRICTED_READ_ONLY') {
          throw new DomainError('ORG_RESTRICTED', 'Organisation is read-only.', 403);
        }
        throw new DomainError('FORBIDDEN', 'Role change rejected.', 403, { reason: roleEval.reason });
      }

      if (roleEval.reason !== 'NO_OP') {
        await client.query(
          `UPDATE memberships
              SET role = $2,
                  row_revision = row_revision + 1
            WHERE id = $1`,
          [target.id, params.input.targetRole],
        );

        await this.lifecycle.recordAccessInvalidationInTx(client, {
          orgId: org.orgId,
          accountId: target.account_id,
          membershipId: target.id,
          previousGeneration: Number(target.activation_generation),
          newGeneration: Number(target.activation_generation),
          reason: 'role_changed',
        });

        await this.auditJobs.recordAuditInTx(client, {
          orgId: org.orgId,
          actorAccountId: actor.accountId,
          actorMembershipId: actor.membershipId,
          eventType: 'membership.role_changed',
          targetKind: 'membership',
          targetId: target.id,
          metadata: {
            previousRole: target.role,
            newRole: params.input.targetRole,
          },
        });
      }

      return { membershipId: target.id, role: params.input.targetRole };
    });
  }

  public async previewOffboardingImpact(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly targetMembershipId: string;
  }): Promise<OffboardingImpactSummaryDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      const isSelf = params.targetMembershipId === actor.membershipId;
      if (isSelf) {
        this.authz.requireOrganisationAction(actor, org, 'leave_organisation');
      } else {
        this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');
      }

      const impact = await this.lifecycle.buildOffboardingImpactInTx(client, {
        orgId: org.orgId,
        targetMembershipId: params.targetMembershipId,
      });
      if (!isSelf && impact.targetRole === 'owner') {
        throw new DomainError(
          'FORBIDDEN',
          'Owners cannot be removed via People; use protected Organisation Management.',
          403,
        );
      }
      if (isSelf && params.targetMembershipId === org.primaryOwnerMembershipId) {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'The Primary Owner must transfer Primary Ownership before leaving the Organisation.',
          412,
        );
      }
      return impact;
    });
  }

  public async offboardMember(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly targetMembershipId: string;
  }) {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.orgId !== params.orgId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
      }
      this.authz.requireOrganisationAction(actor, org, 'invite_or_manage_members');
      if (org.lifecycle === 'restricted') {
        throw new DomainError(
          'ORG_RESTRICTED',
          'Removing active Members is disabled while the Organisation is read-only.',
          403,
        );
      }

      const roleCheck = await client.query<{ role: OrganisationRole; state: string }>(
        `SELECT role, state FROM memberships WHERE id = $1 AND org_id = $2`,
        [params.targetMembershipId, org.orgId],
      );
      const t = roleCheck.rows[0];
      if (!t || t.state !== 'active') {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Active Member not found.', 404);
      }
      if (t.role === 'owner') {
        throw new DomainError(
          'FORBIDDEN',
          'Owners cannot be removed via People; only the Primary Owner may remove another Owner.',
          403,
        );
      }

      return this.lifecycle.offboardMembershipInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        targetMembershipId: params.targetMembershipId,
        endedReason: 'removed',
      });
    });
  }
}
