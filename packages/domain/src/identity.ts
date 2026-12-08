import { z } from 'zod';

/**
 * Canonical stable UUID v4/v7 validation schema.
 * Mutable attributes (email, file path, display name) must never serve as primary record IDs.
 */
export const UuidSchema = z.string().uuid();

export type Uuid = string;

export type AccountId = Uuid & { readonly __brand?: 'AccountId' };
export type OrganisationId = Uuid & { readonly __brand?: 'OrganisationId' };
export type MembershipId = Uuid & { readonly __brand?: 'MembershipId' };
export type ProjectId = Uuid & { readonly __brand?: 'ProjectId' };
export type ProjectSectionId = Uuid & { readonly __brand?: 'ProjectSectionId' };
export type ProjectSubsectionId = Uuid & { readonly __brand?: 'ProjectSubsectionId' };
export type OrgTeamId = Uuid & { readonly __brand?: 'OrgTeamId' };
export type ProjectGroupId = Uuid & { readonly __brand?: 'ProjectGroupId' };
export type TaskId = Uuid & { readonly __brand?: 'TaskId' };
export type ScheduledItemId = Uuid & { readonly __brand?: 'ScheduledItemId' };
export type ReminderId = Uuid & { readonly __brand?: 'ReminderId' };
export type BoardId = Uuid & { readonly __brand?: 'BoardId' };
export type PinId = Uuid & { readonly __brand?: 'PinId' };
export type StorageConnectionId = Uuid & { readonly __brand?: 'StorageConnectionId' };
export type PhysicalSourceIdentityId = Uuid & { readonly __brand?: 'PhysicalSourceIdentityId' };
export type SourceInclusionId = Uuid & { readonly __brand?: 'SourceInclusionId' };
export type DeviceId = Uuid & { readonly __brand?: 'DeviceId' };
export type OperationId = Uuid & { readonly __brand?: 'OperationId' };
export type LeaseId = Uuid & { readonly __brand?: 'LeaseId' };

export const AuthProviderKindSchema = z.enum(['email_password', 'google', 'microsoft']);
export type AuthProviderKind = z.infer<typeof AuthProviderKindSchema>;

export const AccountStatusSchema = z.enum(['active', 'pending_deletion', 'deleted']);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

export const OrganisationRoleSchema = z.enum(['member', 'admin', 'owner']);
export type OrganisationRole = z.infer<typeof OrganisationRoleSchema>;

export const OrganisationLifecycleSchema = z.enum([
  'active',
  'restricted',
  'pending_deletion',
  'deleted',
]);
export type OrganisationLifecycle = z.infer<typeof OrganisationLifecycleSchema>;

export const MembershipStateSchema = z.enum(['active', 'former']);
export type MembershipState = z.infer<typeof MembershipStateSchema>;

export const ProjectAccessLevelSchema = z.enum(['view', 'edit', 'full']);
export type ProjectAccessLevel = z.infer<typeof ProjectAccessLevelSchema>;

/** Organisation Teams may confer View or Edit only — never Full Access. */
export const TeamProjectAccessLevelSchema = z.enum(['view', 'edit']);
export type TeamProjectAccessLevel = z.infer<typeof TeamProjectAccessLevelSchema>;

export const ProjectLifecycleSchema = z.enum(['active', 'archived', 'trashed']);
export type ProjectLifecycle = z.infer<typeof ProjectLifecycleSchema>;

export const WorkSpaceProgressSchema = z.enum([
  'not_started',
  'in_progress',
  'nearly_complete',
  'complete',
]);
export type WorkSpaceProgress = z.infer<typeof WorkSpaceProgressSchema>;

export const TaskStatusSchema = z.enum(['not_started', 'in_progress', 'done', 'cancelled']);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskPrioritySchema = z.enum(['none', 'low', 'medium', 'high']);
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

export const RsvpStateSchema = z.enum(['not_sent', 'no_response', 'accepted', 'tentative', 'declined']);
export type RsvpState = z.infer<typeof RsvpStateSchema>;

/**
 * The twelve eligible Board source categories (Product §5.2, UX §20A.5).
 * Boards themselves are explicitly excluded from being referenced on Boards.
 */
export const BoardSourceTypeSchema = z.enum([
  'project',
  'work_space_item',
  'project_document_item',
  'project_note',
  'task',
  'schedule_event',
  'meeting',
  'project_library_item',
  'org_library_item',
  'member',
  'team',
  'contact',
]);
export type BoardSourceType = z.infer<typeof BoardSourceTypeSchema>;

/**
 * The six eligible Pinned object types (Product §5.1, UX §27.1).
 * Tasks, Meetings, Events, People, Contacts, Notes and Boards are not pinnable in MVP.
 */
export const PinnableSourceTypeSchema = z.enum([
  'project',
  'work_space_file',
  'work_space_folder',
  'project_library_item',
  'org_library_item',
  'project_document',
]);
export type PinnableSourceType = z.infer<typeof PinnableSourceTypeSchema>;

/**
 * Distinct retention and lifecycle clocks (Product §§3A.4–3A.6, 24; Tech §26.1, §32).
 * These clocks are independent and never overwrite one another.
 */
export const LIFECYCLE_CLOCKS = {
  TRIAL_DAYS: 30,
  NATIVE_TRASH_RETENTION_DAYS: 30,
  ORG_PENDING_DELETION_RECOVERY_DAYS: 30,
  RESTRICTED_RETENTION_RECOMMENDED_DAYS: 90,
  OFFLINE_LEASE_MAX_DAYS: 14,
  EXPIRY_WARNING_CADENCE_DAYS: [14, 7, 3, 1] as const,
} as const;

/**
 * Subscription pricing bands reconciled under PROD-BILL-50:
 * Self-service bands cover 1, <=5, <=10, <=20, and 21-50 active Members;
 * Contact us begins at 51 active Members.
 * Prices/discounts remain uninvented open commercial gates (BILL-01).
 */
export type CommercialSeatBand =
  | 'band_1'
  | 'band_up_to_5'
  | 'band_up_to_10'
  | 'band_up_to_20'
  | 'band_21_to_50'
  | 'contact_us_51_plus';

export interface SeatBandEvaluation {
  readonly activeMemberCount: number;
  readonly band: CommercialSeatBand;
  readonly selfServiceEligible: boolean;
  readonly requiresContactUs: boolean;
}

export function evaluateCommercialSeatBand(activeMemberCount: number): SeatBandEvaluation {
  if (!Number.isInteger(activeMemberCount) || activeMemberCount < 0) {
    throw new Error('activeMemberCount must be a non-negative integer');
  }
  if (activeMemberCount <= 1) {
    return {
      activeMemberCount,
      band: 'band_1',
      selfServiceEligible: true,
      requiresContactUs: false,
    };
  }
  if (activeMemberCount <= 5) {
    return {
      activeMemberCount,
      band: 'band_up_to_5',
      selfServiceEligible: true,
      requiresContactUs: false,
    };
  }
  if (activeMemberCount <= 10) {
    return {
      activeMemberCount,
      band: 'band_up_to_10',
      selfServiceEligible: true,
      requiresContactUs: false,
    };
  }
  if (activeMemberCount <= 20) {
    return {
      activeMemberCount,
      band: 'band_up_to_20',
      selfServiceEligible: true,
      requiresContactUs: false,
    };
  }
  if (activeMemberCount <= 50) {
    return {
      activeMemberCount,
      band: 'band_21_to_50',
      selfServiceEligible: true,
      requiresContactUs: false,
    };
  }
  return {
    activeMemberCount,
    band: 'contact_us_51_plus',
    selfServiceEligible: false,
    requiresContactUs: true,
  };
}
