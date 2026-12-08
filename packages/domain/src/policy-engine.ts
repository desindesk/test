import type {
  MembershipState,
  OrganisationLifecycle,
  OrganisationRole,
  ProjectAccessLevel,
  ProjectLifecycle,
  TeamProjectAccessLevel,
} from './identity.js';

export interface PolicyActor {
  readonly accountId: string;
  readonly orgId: string;
  readonly membershipId: string;
  readonly role: OrganisationRole;
  readonly membershipState: MembershipState;
  readonly activationGeneration: number;
  readonly isPrimaryOwner: boolean;
  /** True only when the user completed recent online reauthentication within policy window. */
  readonly recentlyReauthenticated: boolean;
}

export interface OrganisationPolicyState {
  readonly orgId: string;
  readonly lifecycle: OrganisationLifecycle;
  readonly primaryOwnerMembershipId: string;
}

export interface DirectProjectGrant {
  readonly membershipId: string;
  readonly memberGeneration: number;
  readonly level: ProjectAccessLevel;
  readonly isActive: boolean;
}

export interface LinkedTeamGrant {
  readonly teamId: string;
  readonly teamArchived: boolean;
  readonly actorMemberOfTeam: boolean;
  readonly memberGeneration: number;
  readonly level: TeamProjectAccessLevel;
}

export interface ProjectPolicyInput {
  readonly projectId: string;
  readonly orgId: string;
  readonly lifecycle: ProjectLifecycle;
  readonly directGrant: DirectProjectGrant | null;
  readonly linkedTeamGrants: readonly LinkedTeamGrant[];
  /** Project Groups never confer access; included solely to verify explicit non-effect. */
  readonly memberOfProjectGroups?: readonly string[];
}

export type ProjectAccessSource = 'org_role' | 'direct_grant' | 'linked_team' | 'none';

export interface EffectiveProjectAccess {
  readonly level: ProjectAccessLevel | null;
  readonly source: ProjectAccessSource;
  readonly deniedReason?: string;
}

const ACCESS_RANK: Record<ProjectAccessLevel, number> = {
  view: 1,
  edit: 2,
  full: 3,
};

/**
 * Evaluates effective Project access following Product §22 and Technical Spec §4.2:
 * 1. Active Organisation Admin/Owner -> inherent Full Access.
 * 2. Explicit individual Project grant -> overrides Team-derived access even if lower.
 * 3. Highest live linked Organisation Team grant (View or Edit only).
 * 4. Otherwise none (Project Groups never confer permissions).
 */
export function evaluateEffectiveProjectAccess(
  actor: PolicyActor,
  org: OrganisationPolicyState,
  project: ProjectPolicyInput,
): EffectiveProjectAccess {
  if (actor.orgId !== org.orgId || project.orgId !== org.orgId) {
    return { level: null, source: 'none', deniedReason: 'CROSS_ORGANISATION_DENIED' };
  }
  if (org.lifecycle === 'deleted') {
    return { level: null, source: 'none', deniedReason: 'ORG_DELETED' };
  }
  if (actor.membershipState !== 'active') {
    return { level: null, source: 'none', deniedReason: 'MEMBERSHIP_INACTIVE' };
  }

  // 1. Inherent Admin/Owner Full Access
  if (actor.role === 'admin' || actor.role === 'owner') {
    return { level: 'full', source: 'org_role' };
  }

  // 2. Explicit individual direct grant overrides linked Team grants even if lower
  if (
    project.directGrant &&
    project.directGrant.isActive &&
    project.directGrant.membershipId === actor.membershipId &&
    project.directGrant.memberGeneration === actor.activationGeneration
  ) {
    return {
      level: project.directGrant.level,
      source: 'direct_grant',
    };
  }

  // 3. Highest live linked Organisation Team grant (View or Edit only)
  let highestTeamLevel: TeamProjectAccessLevel | null = null;
  for (const grant of project.linkedTeamGrants) {
    if (
      grant.teamArchived ||
      !grant.actorMemberOfTeam ||
      grant.memberGeneration !== actor.activationGeneration
    ) {
      continue;
    }
    if (!highestTeamLevel || ACCESS_RANK[grant.level] > ACCESS_RANK[highestTeamLevel]) {
      highestTeamLevel = grant.level;
    }
  }

  if (highestTeamLevel) {
    return {
      level: highestTeamLevel,
      source: 'linked_team',
    };
  }

  return { level: null, source: 'none', deniedReason: 'NO_PROJECT_ACCESS' };
}

export type ProjectAction =
  | 'view_project'
  | 'search_project'
  | 'edit_about_or_notes'
  | 'manage_tasks_schedule_meetings'
  | 'manage_project_groups'
  | 'manage_project_contacts'
  | 'add_or_manage_sources'
  | 'rename_move_copy_physical_file'
  | 'delete_from_storage'
  | 'manage_project_access'
  | 'manage_project_team'
  | 'discard_disconnected_source_metadata'
  | 'archive_or_trash_or_restore_project'
  | 'move_project_hierarchy'
  | 'export_project_data'
  | 'open_physical_file';

export interface ActionDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly requiresPhysicalStorageAuthority?: boolean;
  readonly requiresConfirmation?: boolean;
}

/**
 * Evaluates a Project-scoped action against effective Project access and Organisation lifecycle.
 * Note: Physical file actions always require independent OS/provider authority in addition to CW OS permission.
 */
export function evaluateProjectAction(
  actor: PolicyActor,
  org: OrganisationPolicyState,
  project: ProjectPolicyInput,
  action: ProjectAction,
): ActionDecision {
  const effective = evaluateEffectiveProjectAccess(actor, org, project);
  if (!effective.level) {
    return { allowed: false, reason: effective.deniedReason ?? 'NO_PROJECT_ACCESS' };
  }

  if (org.lifecycle === 'pending_deletion') {
    return { allowed: false, reason: 'ORG_PENDING_DELETION' };
  }

  // In trashed Projects, only viewing Trash metadata or Full Access restore is permitted (no normal editing)
  if (project.lifecycle === 'trashed' && action !== 'archive_or_trash_or_restore_project') {
    return { allowed: false, reason: 'PROJECT_TRASHED' };
  }

  // In archived Projects, normal mutations are read-only unless restoring/exporting
  if (
    project.lifecycle === 'archived' &&
    action !== 'view_project' &&
    action !== 'search_project' &&
    action !== 'open_physical_file' &&
    action !== 'export_project_data' &&
    action !== 'archive_or_trash_or_restore_project'
  ) {
    return { allowed: false, reason: 'PROJECT_ARCHIVED_READ_ONLY' };
  }

  // Restricted mode allows read, search, export, and Open File (never holds customer physical files hostage)
  if (org.lifecycle === 'restricted') {
    const allowedInRestricted =
      action === 'view_project' ||
      action === 'search_project' ||
      action === 'open_physical_file' ||
      action === 'export_project_data';
    if (!allowedInRestricted) {
      return { allowed: false, reason: 'ORG_RESTRICTED_READ_ONLY' };
    }
  }

  const rank = ACCESS_RANK[effective.level];
  switch (action) {
    case 'view_project':
    case 'search_project':
      return { allowed: rank >= ACCESS_RANK.view, reason: 'ALLOWED' };
    case 'open_physical_file':
      return {
        allowed: rank >= ACCESS_RANK.view,
        reason: 'ALLOWED_WITH_STORAGE_AUTHORITY',
        requiresPhysicalStorageAuthority: true,
      };
    case 'edit_about_or_notes':
    case 'manage_tasks_schedule_meetings':
    case 'manage_project_groups':
    case 'manage_project_contacts':
    case 'add_or_manage_sources':
      return rank >= ACCESS_RANK.edit
        ? { allowed: true, reason: 'ALLOWED' }
        : { allowed: false, reason: 'REQUIRES_PROJECT_EDIT' };
    case 'rename_move_copy_physical_file':
      return rank >= ACCESS_RANK.edit
        ? {
            allowed: true,
            reason: 'ALLOWED_WITH_STORAGE_AUTHORITY',
            requiresPhysicalStorageAuthority: true,
          }
        : { allowed: false, reason: 'REQUIRES_PROJECT_EDIT' };
    case 'delete_from_storage':
      return rank >= ACCESS_RANK.full
        ? {
            allowed: true,
            reason: 'ALLOWED_WITH_STORAGE_AUTHORITY',
            requiresPhysicalStorageAuthority: true,
            requiresConfirmation: true,
          }
        : { allowed: false, reason: 'REQUIRES_PROJECT_FULL_ACCESS' };
    case 'manage_project_access':
    case 'manage_project_team':
    case 'discard_disconnected_source_metadata':
    case 'archive_or_trash_or_restore_project':
    case 'move_project_hierarchy':
    case 'export_project_data':
      return rank >= ACCESS_RANK.full
        ? { allowed: true, reason: 'ALLOWED' }
        : { allowed: false, reason: 'REQUIRES_PROJECT_FULL_ACCESS' };
  }
}

export type OrganisationAction =
  | 'view_org_workspace'
  | 'create_project'
  | 'edit_shared_contacts'
  | 'archive_unused_contact'
  | 'restore_archived_contact'
  | 'invite_or_manage_members'
  | 'promote_member_or_demote_admin'
  | 'manage_teams'
  | 'manage_org_library'
  | 'manage_org_general_or_connections'
  | 'manage_project_hierarchy'
  | 'manage_billing_ordinary'
  | 'archive_dependent_contact_or_merge_or_delete'
  | 'export_org_data'
  | 'initiate_add_owner'
  | 'voluntary_owner_step_down'
  | 'cancel_subscription'
  | 'remove_or_demote_other_owner'
  | 'transfer_primary_ownership'
  | 'request_org_deletion'
  | 'recover_pending_org_deletion'
  | 'leave_organisation'
  | 'delete_personal_account';

export function evaluateOrganisationAction(
  actor: PolicyActor,
  org: OrganisationPolicyState,
  action: OrganisationAction,
): ActionDecision {
  if (actor.orgId !== org.orgId) {
    return { allowed: false, reason: 'CROSS_ORGANISATION_DENIED' };
  }
  if (org.lifecycle === 'deleted') {
    return { allowed: false, reason: 'ORG_DELETED' };
  }
  if (actor.membershipState !== 'active') {
    return { allowed: false, reason: 'MEMBERSHIP_INACTIVE' };
  }

  // During 30-day pending Organisation deletion, normal workspace writes stop;
  // only Primary Owner recovery/export is authorised.
  if (org.lifecycle === 'pending_deletion') {
    if (action === 'recover_pending_org_deletion' || action === 'export_org_data') {
      return actor.isPrimaryOwner
        ? { allowed: true, reason: 'ALLOWED_PRIMARY_OWNER_RECOVERY' }
        : { allowed: false, reason: 'REQUIRES_PRIMARY_OWNER' };
    }
    return { allowed: false, reason: 'ORG_PENDING_DELETION' };
  }

  // Restricted mode allows reading, ordinary billing resolution, invitations, and export
  if (org.lifecycle === 'restricted') {
    const allowedInRestricted: ReadonlySet<OrganisationAction> = new Set([
      'view_org_workspace',
      'invite_or_manage_members',
      'manage_billing_ordinary',
      'export_org_data',
      'cancel_subscription',
      'request_org_deletion',
      'transfer_primary_ownership',
      'leave_organisation',
      'delete_personal_account',
    ]);
    if (!allowedInRestricted.has(action)) {
      return { allowed: false, reason: 'ORG_RESTRICTED_READ_ONLY' };
    }
  }

  const isAdminOrOwner = actor.role === 'admin' || actor.role === 'owner';
  const isOwner = actor.role === 'owner';

  switch (action) {
    case 'view_org_workspace':
    case 'create_project':
    case 'edit_shared_contacts':
    case 'archive_unused_contact':
    case 'restore_archived_contact':
      return { allowed: true, reason: 'ALLOWED' };

    case 'leave_organisation':
    case 'delete_personal_account':
      // Primary Owner must transfer Primary Ownership before leaving or deleting personal account
      if (actor.isPrimaryOwner) {
        return {
          allowed: false,
          reason: 'PRIMARY_OWNER_MUST_TRANSFER_BEFORE_EXIT',
        };
      }
      if (action === 'delete_personal_account' && !actor.recentlyReauthenticated) {
        return { allowed: false, reason: 'REAUTH_REQUIRED' };
      }
      return { allowed: true, reason: 'ALLOWED' };

    case 'invite_or_manage_members':
    case 'promote_member_or_demote_admin':
    case 'manage_teams':
    case 'manage_org_library':
    case 'manage_org_general_or_connections':
    case 'manage_project_hierarchy':
    case 'manage_billing_ordinary':
    case 'archive_dependent_contact_or_merge_or_delete':
    case 'export_org_data':
      return isAdminOrOwner
        ? { allowed: true, reason: 'ALLOWED' }
        : { allowed: false, reason: 'REQUIRES_ADMIN_OR_OWNER' };

    case 'initiate_add_owner':
    case 'voluntary_owner_step_down':
    case 'cancel_subscription':
      if (!isOwner) {
        return { allowed: false, reason: 'REQUIRES_OWNER' };
      }
      if (action === 'voluntary_owner_step_down' && actor.isPrimaryOwner) {
        return { allowed: false, reason: 'PRIMARY_OWNER_MUST_TRANSFER_BEFORE_EXIT' };
      }
      if (!actor.recentlyReauthenticated) {
        return { allowed: false, reason: 'REAUTH_REQUIRED' };
      }
      return { allowed: true, reason: 'ALLOWED', requiresConfirmation: true };

    case 'remove_or_demote_other_owner':
    case 'transfer_primary_ownership':
    case 'request_org_deletion':
    case 'recover_pending_org_deletion':
      if (!actor.isPrimaryOwner || !isOwner) {
        return { allowed: false, reason: 'REQUIRES_PRIMARY_OWNER' };
      }
      if (!actor.recentlyReauthenticated) {
        return { allowed: false, reason: 'REAUTH_REQUIRED' };
      }
      return { allowed: true, reason: 'ALLOWED', requiresConfirmation: true };
  }
}

export type PrivateResourceDescriptor =
  | {
      readonly kind: 'personal_board';
      readonly orgId: string;
      readonly ownerAccountId: string;
    }
  | {
      readonly kind: 'personal_ai_conversation';
      readonly orgId: string;
      readonly ownerAccountId: string;
    }
  | {
      readonly kind: 'private_standalone_task';
      readonly orgId: string;
      readonly creatorAccountId: string;
      readonly assigneeAccountIds: readonly string[];
      readonly effectiveTeamAssigneeAccountIds: readonly string[];
    }
  | {
      readonly kind: 'personal_reminder';
      readonly orgId: string;
      readonly ownerAccountId: string;
      readonly recipientAccountIds: readonly string[];
    };

/**
 * Protects account-private records against horizontal access AND against
 * Organisation Admin/Owner privilege escalation (Product §2, §5.2, §16, §20.2, §21, §22).
 */
export function evaluatePrivateRecordAccess(
  actor: PolicyActor,
  resource: PrivateResourceDescriptor,
): ActionDecision {
  if (actor.orgId !== resource.orgId || actor.membershipState !== 'active') {
    return { allowed: false, reason: 'MEMBERSHIP_OR_ORG_MISMATCH' };
  }

  switch (resource.kind) {
    case 'personal_board':
    case 'personal_ai_conversation':
      return actor.accountId === resource.ownerAccountId
        ? { allowed: true, reason: 'OWNER_ALLOWED' }
        : { allowed: false, reason: 'PRIVATE_RECORD_OWNER_ONLY' };

    case 'private_standalone_task': {
      const isCreator = actor.accountId === resource.creatorAccountId;
      const isDirectAssignee = resource.assigneeAccountIds.includes(actor.accountId);
      const isTeamAssignee = resource.effectiveTeamAssigneeAccountIds.includes(actor.accountId);
      return isCreator || isDirectAssignee || isTeamAssignee
        ? { allowed: true, reason: 'PARTICIPANT_ALLOWED' }
        : { allowed: false, reason: 'PRIVATE_TASK_NOT_ASSIGNED' };
    }

    case 'personal_reminder': {
      const isOwner = actor.accountId === resource.ownerAccountId;
      const isRecipient = resource.recipientAccountIds.includes(actor.accountId);
      return isOwner || isRecipient
        ? { allowed: true, reason: 'REMINDER_RECIPIENT_ALLOWED' }
        : { allowed: false, reason: 'PERSONAL_REMINDER_PRIVATE' };
    }
  }
}

export type TaskParticipationAction =
  | 'view_task'
  | 'comment_or_follow'
  | 'progress_status_between_active_and_done'
  | 'reopen_done_to_in_progress'
  | 'request_reassignment'
  | 'edit_core_fields_or_reassign'
  | 'cancel_or_delete_task';

/**
 * Evaluates narrow Task assignee rights when a user has Project View only or
 * standalone Task assignment without Project access (Product §16.2).
 */
export function evaluateTaskParticipationAction(params: {
  readonly projectAccessLevel: ProjectAccessLevel | null;
  readonly isAssignedToActor: boolean;
  readonly isStandaloneCreator: boolean;
  readonly orgLifecycle: OrganisationLifecycle;
  readonly action: TaskParticipationAction;
}): ActionDecision {
  if (params.orgLifecycle === 'deleted' || params.orgLifecycle === 'pending_deletion') {
    return { allowed: false, reason: 'ORG_UNAVAILABLE' };
  }
  if (params.orgLifecycle === 'restricted' && params.action !== 'view_task') {
    return { allowed: false, reason: 'ORG_RESTRICTED_READ_ONLY' };
  }

  const hasEditOrFull =
    params.projectAccessLevel === 'edit' ||
    params.projectAccessLevel === 'full' ||
    params.isStandaloneCreator;

  if (hasEditOrFull) {
    return { allowed: true, reason: 'EDITOR_ALLOWED' };
  }

  const canRead = params.projectAccessLevel === 'view' || params.isAssignedToActor;
  if (!canRead) {
    return { allowed: false, reason: 'NO_TASK_ACCESS' };
  }

  if (params.action === 'view_task') {
    return { allowed: true, reason: 'VIEW_ALLOWED' };
  }

  if (!params.isAssignedToActor) {
    return { allowed: false, reason: 'UNASSIGNED_VIEW_IS_READ_ONLY' };
  }

  // Assigned View user (or standalone assignee): narrow participation rights
  switch (params.action) {
    case 'comment_or_follow':
    case 'progress_status_between_active_and_done':
    case 'reopen_done_to_in_progress':
    case 'request_reassignment':
      return { allowed: true, reason: 'ASSIGNEE_PARTICIPATION_ALLOWED' };
    case 'edit_core_fields_or_reassign':
    case 'cancel_or_delete_task':
      return { allowed: false, reason: 'ASSIGNEE_CANNOT_CANCEL_OR_EDIT_CORE_FIELDS' };
  }
}
