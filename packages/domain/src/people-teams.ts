import type {
  MembershipState,
  OrganisationLifecycle,
  OrganisationRole,
  ProjectAccessLevel,
  TeamProjectAccessLevel,
} from './identity.js';

export interface MemberProfilePatchFields {
  readonly displayName?: string | undefined;
  readonly designation?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly extension?: string | null | undefined;
  readonly employeeId?: string | null | undefined;
}

export interface ProfileEditAuthorityDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly allowedFields: readonly (keyof MemberProfilePatchFields)[];
}

/**
 * Evaluates Member Details / Profile Information field-level edit authority (Product §§3A.7, 6.1; UX §35.1).
 * - Email is NEVER editable via Member Details (account-holder-only via Account & Security).
 * - Self edits: ordinary fields (`displayName`, `designation`, `phone`, `avatarUrl`).
 * - Owner/Admin edits: ordinary fields + Organisation-maintained (`extension`, `employeeId`).
 */
export function evaluateMemberProfileFieldEditAuthority(params: {
  readonly actorMembershipId: string;
  readonly actorRole: OrganisationRole;
  readonly actorState: MembershipState;
  readonly targetMembershipId: string;
  readonly targetState: MembershipState;
  readonly orgLifecycle: OrganisationLifecycle;
  readonly requestedFields: readonly string[];
}): ProfileEditAuthorityDecision {
  if (params.orgLifecycle === 'deleted' || params.orgLifecycle === 'pending_deletion') {
    return { allowed: false, reason: 'ORG_UNAVAILABLE', allowedFields: [] };
  }
  if (params.orgLifecycle === 'restricted') {
    return { allowed: false, reason: 'ORG_RESTRICTED_READ_ONLY', allowedFields: [] };
  }
  if (params.actorState !== 'active' || params.targetState !== 'active') {
    return { allowed: false, reason: 'MEMBERSHIP_INACTIVE', allowedFields: [] };
  }

  const isAdminOrOwner = params.actorRole === 'admin' || params.actorRole === 'owner';
  const isSelf = params.actorMembershipId === params.targetMembershipId;

  if (!isSelf && !isAdminOrOwner) {
    return { allowed: false, reason: 'FORBIDDEN_OTHER_MEMBER_EDIT', allowedFields: [] };
  }

  const allowedFields: (keyof MemberProfilePatchFields)[] = [
    'displayName',
    'designation',
    'phone',
    'avatarUrl',
    ...(isAdminOrOwner ? (['extension', 'employeeId'] as const) : []),
  ];

  const allowedSet = new Set<string>(allowedFields);
  for (const field of params.requestedFields) {
    if (!allowedSet.has(field)) {
      return {
        allowed: false,
        reason:
          field === 'email' || field === 'canonicalEmail'
            ? 'CANONICAL_EMAIL_ACCOUNT_HOLDER_ONLY'
            : field === 'role' || field === 'teams'
              ? 'USE_DEDICATED_ROLE_OR_TEAM_WORKFLOW'
              : `FIELD_NOT_PERMITTED:${field}`,
        allowedFields,
      };
    }
  }

  return { allowed: true, reason: 'ALLOWED', allowedFields };
}

export interface ManageRoleTransitionDecision {
  readonly allowed: boolean;
  readonly reason: string;
}

/**
 * Evaluates ordinary Member <-> Admin transitions inside People -> Manage Members (Product §3A.2, §6.1).
 * Never permits promoting to Owner or touching existing Owners (reserved for Organisation Management).
 */
export function evaluateOrdinaryRoleTransition(params: {
  readonly actorRole: OrganisationRole;
  readonly actorState: MembershipState;
  readonly orgLifecycle: OrganisationLifecycle;
  readonly targetCurrentRole: OrganisationRole;
  readonly targetState: MembershipState;
  readonly requestedNextRole: OrganisationRole;
}): ManageRoleTransitionDecision {
  if (params.orgLifecycle === 'deleted' || params.orgLifecycle === 'pending_deletion') {
    return { allowed: false, reason: 'ORG_UNAVAILABLE' };
  }
  if (params.orgLifecycle === 'restricted') {
    return { allowed: false, reason: 'ORG_RESTRICTED_READ_ONLY' };
  }
  if (params.actorState !== 'active' || params.targetState !== 'active') {
    return { allowed: false, reason: 'MEMBERSHIP_INACTIVE' };
  }
  if (params.actorRole !== 'admin' && params.actorRole !== 'owner') {
    return { allowed: false, reason: 'REQUIRES_ADMIN_OR_OWNER' };
  }
  if (params.targetCurrentRole === 'owner' || params.requestedNextRole === 'owner') {
    return { allowed: false, reason: 'OWNER_GOVERNANCE_REQUIRED' };
  }
  if (params.targetCurrentRole === params.requestedNextRole) {
    return { allowed: true, reason: 'NO_OP' };
  }
  return { allowed: true, reason: 'ALLOWED' };
}

export interface TeamLinkedProjectAccessInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly teamLinkLevel: TeamProjectAccessLevel;
  readonly directGrantLevel: ProjectAccessLevel | null;
  readonly highestOtherActiveTeamLevel: TeamProjectAccessLevel | null;
}

export interface TeamProjectImpactDelta {
  readonly projectId: string;
  readonly projectName: string;
  readonly beforeLevel: ProjectAccessLevel | null;
  readonly afterLevel: ProjectAccessLevel | null;
  readonly accessChanged: boolean;
  readonly losesAllAccess: boolean;
  readonly retainedByPath: 'org_role' | 'direct_grant' | 'other_linked_team' | 'changed_team' | 'none';
}

const RANK: Record<ProjectAccessLevel, number> = {
  view: 1,
  edit: 2,
  full: 3,
};

function resolveWithoutTeam(
  targetRole: OrganisationRole,
  directLevel: ProjectAccessLevel | null,
  otherTeamLevel: TeamProjectAccessLevel | null,
): { level: ProjectAccessLevel | null; path: 'org_role' | 'direct_grant' | 'other_linked_team' | 'none' } {
  if (targetRole === 'admin' || targetRole === 'owner') {
    return { level: 'full', path: 'org_role' };
  }
  if (directLevel) {
    return { level: directLevel, path: 'direct_grant' };
  }
  if (otherTeamLevel) {
    return { level: otherTeamLevel, path: 'other_linked_team' };
  }
  return { level: null, path: 'none' };
}

function resolveWithTeam(
  targetRole: OrganisationRole,
  directLevel: ProjectAccessLevel | null,
  otherTeamLevel: TeamProjectAccessLevel | null,
  teamLinkLevel: TeamProjectAccessLevel,
): {
  level: ProjectAccessLevel | null;
  path: 'org_role' | 'direct_grant' | 'other_linked_team' | 'changed_team' | 'none';
} {
  if (targetRole === 'admin' || targetRole === 'owner') {
    return { level: 'full', path: 'org_role' };
  }
  if (directLevel) {
    return { level: directLevel, path: 'direct_grant' };
  }
  const otherRank = otherTeamLevel ? RANK[otherTeamLevel] : 0;
  const teamRank = RANK[teamLinkLevel];
  if (teamRank > otherRank) {
    return { level: teamLinkLevel, path: 'changed_team' };
  }
  if (otherTeamLevel) {
    return { level: otherTeamLevel, path: 'other_linked_team' };
  }
  return { level: teamLinkLevel, path: 'changed_team' };
}

/**
 * Computes exact before/after effective Project access delta for adding/removing a Member on a Team
 * or archiving a Team (Product §6.2, §22; Tech §21.2).
 */
export function computeProjectAccessDeltaForTeamChange(params: {
  readonly targetRole: OrganisationRole;
  readonly operation: 'add_member' | 'remove_member' | 'archive_team';
  readonly linkedProjects: readonly TeamLinkedProjectAccessInput[];
}): readonly TeamProjectImpactDelta[] {
  return params.linkedProjects.map((proj) => {
    const withTeam = resolveWithTeam(
      params.targetRole,
      proj.directGrantLevel,
      proj.highestOtherActiveTeamLevel,
      proj.teamLinkLevel,
    );
    const withoutTeam = resolveWithoutTeam(
      params.targetRole,
      proj.directGrantLevel,
      proj.highestOtherActiveTeamLevel,
    );

    const before = params.operation === 'add_member' ? withoutTeam : withTeam;
    const after = params.operation === 'add_member' ? withTeam : withoutTeam;

    return {
      projectId: proj.projectId,
      projectName: proj.projectName,
      beforeLevel: before.level,
      afterLevel: after.level,
      accessChanged: before.level !== after.level,
      losesAllAccess: before.level !== null && after.level === null,
      retainedByPath: after.path,
    };
  });
}
