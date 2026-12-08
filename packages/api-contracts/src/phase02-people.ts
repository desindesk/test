import { z } from 'zod';
import {
  type OrganisationRole,
  type ProjectAccessLevel,
  type TeamProjectAccessLevel,
  UuidSchema,
} from '@cwos/domain';

// --- Members Directory & Profile Information / Member Details ---

export interface MemberTeamChipDto {
  readonly teamId: string;
  readonly name: string;
  readonly archivedAtIso: string | null;
}

export interface ActiveMemberSummaryDto {
  readonly membershipId: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly resolvedDisplayName: string;
  readonly designation: string | null;
  readonly avatarUrl: string | null;
  readonly isCurrentUser: boolean;
}

export interface MemberDetailsDto {
  readonly membershipId: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly resolvedDisplayName: string;
  readonly canonicalEmail: string;
  readonly designation: string | null;
  readonly phone: string | null;
  readonly avatarUrl: string | null;
  readonly extension: string | null;
  readonly employeeId: string | null;
  readonly profileRevision: number;
  readonly isCurrentUser: boolean;
  readonly isPrimaryOwner: boolean;
  readonly role: OrganisationRole;
  readonly teams: readonly MemberTeamChipDto[];
  readonly editableFields: readonly (
    | 'displayName'
    | 'designation'
    | 'phone'
    | 'avatarUrl'
    | 'extension'
    | 'employeeId'
  )[];
  readonly canLeaveOrganisation: boolean;
}

export const UpdateMemberProfileRequestSchema = z
  .object({
    expectedProfileRevision: z.number().int().positive().optional(),
    displayName: z.string().trim().max(160).optional(),
    designation: z.string().trim().max(160).nullable().optional(),
    phone: z.string().trim().max(64).nullable().optional(),
    avatarUrl: z.string().trim().max(512).nullable().optional(),
    extension: z.string().trim().max(64).nullable().optional(),
    employeeId: z.string().trim().max(128).nullable().optional(),
  })
  .strict();
export type UpdateMemberProfileRequest = z.infer<typeof UpdateMemberProfileRequestSchema>;

// --- Manage Members (Members · Invitations · Former Members) ---

export interface ManageMemberRowDto {
  readonly membershipId: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly resolvedDisplayName: string;
  readonly canonicalEmail: string;
  readonly designation: string | null;
  readonly role: OrganisationRole;
  readonly isPrimaryOwner: boolean;
  readonly joinedAtIso: string;
  readonly canPromoteToAdmin: boolean;
  readonly canDemoteToMember: boolean;
  readonly canRemoveFromOrg: boolean;
}

export interface ManageInvitationRowDto {
  readonly invitationId: string;
  readonly invitedEmail: string;
  readonly status: 'pending' | 'expired';
  readonly invitedByDisplayName: string;
  readonly createdAtIso: string;
  readonly lastSentAtIso: string;
  readonly expiresAtIso: string;
  readonly outboxDeliveryStatus: 'queued' | 'delivered' | 'retrying' | 'failed_unconfigured';
}

export interface FormerMemberRowDto {
  readonly membershipId: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly resolvedDisplayName: string;
  readonly canonicalEmail: string;
  readonly employeeId: string | null;
  readonly endedAtIso: string | null;
  readonly endedReason: string | null;
  readonly hasPendingReinvite: boolean;
}

export interface ActiveSeatSummaryDto {
  readonly activeMemberCount: number;
  readonly pendingInvitationCount: number;
  readonly formerMemberCount: number;
  readonly seatBand:
    | 'band_1'
    | 'band_up_to_5'
    | 'band_up_to_10'
    | 'band_up_to_20'
    | 'band_21_to_50'
    | 'contact_us_51_plus';
  readonly selfServiceEligible: boolean;
  readonly requiresContactUs: boolean;
}

export const ChangeMemberRoleRequestSchema = z
  .object({
    targetRole: z.enum(['member', 'admin']),
  })
  .strict();
export type ChangeMemberRoleRequest = z.infer<typeof ChangeMemberRoleRequestSchema>;

export interface OffboardingImpactSummaryDto {
  readonly targetMembershipId: string;
  readonly targetDisplayName: string;
  readonly targetRole: OrganisationRole;
  readonly activeTeamNames: readonly string[];
  readonly removedProjectTeamCount: number;
  readonly revokedDirectGrantCount: number;
  readonly affectedTasks: {
    readonly soleAssigneeBecomingUnassignedCount: number;
    readonly multiAssigneeRemainingCount: number;
    readonly teamDynamicRecalculatedCount: number;
    readonly integrationStatus: 'contract_fixture_ready';
  };
  readonly affectedMeetings: {
    readonly futureItemsFlaggedForReviewCount: number;
    readonly externalInvitationsUntouched: true;
    readonly integrationStatus: 'contract_fixture_ready';
  };
  readonly sharedRecordsPreserved: true;
  readonly accountRemainsIntact: true;
}

export const OffboardMemberRequestSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type OffboardMemberRequest = z.infer<typeof OffboardMemberRequestSchema>;

export const LeaveOrganisationRequestSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type LeaveOrganisationRequest = z.infer<typeof LeaveOrganisationRequestSchema>;

// --- Organisation Teams & Consolidated Impact Summaries ---

export interface OrgTeamSummaryDto {
  readonly teamId: string;
  readonly orgId: string;
  readonly name: string;
  readonly activeMemberCount: number;
  readonly archivedAtIso: string | null;
  readonly rowRevision: number;
}

export interface OrgTeamLinkedProjectDto {
  readonly projectId: string;
  readonly name: string;
  readonly linkLevel: TeamProjectAccessLevel;
}

export interface OrgTeamDetailsDto {
  readonly teamId: string;
  readonly orgId: string;
  readonly name: string;
  readonly archivedAtIso: string | null;
  readonly rowRevision: number;
  readonly members: readonly ActiveMemberSummaryDto[];
  readonly linkedProjects: readonly OrgTeamLinkedProjectDto[];
}

export const CreateOrgTeamRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
  })
  .strict();
export type CreateOrgTeamRequest = z.infer<typeof CreateOrgTeamRequestSchema>;

export const RenameOrgTeamRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict();
export type RenameOrgTeamRequest = z.infer<typeof RenameOrgTeamRequestSchema>;

export const TeamImpactPreviewRequestSchema = z
  .object({
    operation: z.enum(['add_members', 'remove_member']),
    membershipIds: z.array(UuidSchema).min(1).max(200),
  })
  .strict();
export type TeamImpactPreviewRequest = z.infer<typeof TeamImpactPreviewRequestSchema>;

export interface TeamMemberProjectDeltaDto {
  readonly projectId: string;
  readonly projectName: string;
  readonly beforeLevel: ProjectAccessLevel | null;
  readonly afterLevel: ProjectAccessLevel | null;
  readonly accessChanged: boolean;
  readonly losesAllAccess: boolean;
  readonly retainedByPath: 'org_role' | 'direct_grant' | 'other_linked_team' | 'changed_team' | 'none';
  readonly actorCanRetainIndividually: boolean;
}

export interface TeamMemberImpactDto {
  readonly membershipId: string;
  readonly displayName: string;
  readonly projectDeltas: readonly TeamMemberProjectDeltaDto[];
  readonly downstreamContractSummary: {
    readonly affectedTeamTaskCount: number;
    readonly affectedFutureScheduleCount: number;
  };
}

export interface TeamMembershipImpactSummaryDto {
  readonly teamId: string;
  readonly teamName: string;
  readonly operation: 'add_members' | 'remove_member';
  readonly requiresMaterialImpactConfirmation: boolean;
  readonly memberImpacts: readonly TeamMemberImpactDto[];
}

export const AddTeamMembersRequestSchema = z
  .object({
    membershipIds: z.array(UuidSchema).min(1).max(200),
    confirm: z.literal(true).default(true),
  })
  .strict();
export type AddTeamMembersRequest = z.infer<typeof AddTeamMembersRequestSchema>;

export const RemoveTeamMemberRequestSchema = z
  .object({
    membershipId: UuidSchema,
    confirm: z.literal(true),
    retainOnProjectIds: z.array(UuidSchema).default([]),
  })
  .strict();
export type RemoveTeamMemberRequest = z.infer<typeof RemoveTeamMemberRequestSchema>;

export interface ArchiveTeamPreviewDto {
  readonly teamId: string;
  readonly teamName: string;
  readonly activeMemberCount: number;
  readonly linkedProjectCount: number;
  readonly linkedProjects: readonly OrgTeamLinkedProjectDto[];
  readonly downstreamTaskTeamCount: number;
  readonly downstreamScheduleTeamCount: number;
}

export const ArchiveTeamRequestSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type ArchiveTeamRequest = z.infer<typeof ArchiveTeamRequestSchema>;

// --- Protected Ownership Governance Backend Contracts ---

export const InitiateAddOwnerRequestSchema = z
  .object({
    targetMembershipId: UuidSchema,
    confirm: z.literal(true),
  })
  .strict();
export type InitiateAddOwnerRequest = z.infer<typeof InitiateAddOwnerRequestSchema>;

export const InitiatePrimaryOwnerTransferRequestSchema = z
  .object({
    targetMembershipId: UuidSchema,
    confirm: z.literal(true),
  })
  .strict();
export type InitiatePrimaryOwnerTransferRequest = z.infer<
  typeof InitiatePrimaryOwnerTransferRequestSchema
>;

export const RespondGovernanceRequestSchema = z
  .object({
    decision: z.enum(['accept', 'decline']),
  })
  .strict();
export type RespondGovernanceRequest = z.infer<typeof RespondGovernanceRequestSchema>;

export const OwnerStepDownRequestSchema = z
  .object({
    targetRole: z.enum(['member', 'admin']).default('member'),
    confirm: z.literal(true),
  })
  .strict();
export type OwnerStepDownRequest = z.infer<typeof OwnerStepDownRequestSchema>;

export const PrimaryOwnerOwnerActionRequestSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type PrimaryOwnerOwnerActionRequest = z.infer<typeof PrimaryOwnerOwnerActionRequestSchema>;

export const VerifiedOwnershipRecoveryRequestSchema = z
  .object({
    proposedSuccessorMembershipId: UuidSchema,
    reasonSummary: z.string().trim().min(10).max(1000),
    supportTicketRef: z.string().trim().min(3).max(128),
  })
  .strict();
export type VerifiedOwnershipRecoveryRequest = z.infer<
  typeof VerifiedOwnershipRecoveryRequestSchema
>;

export interface GovernanceRequestDto {
  readonly requestId: string;
  readonly requestKind: 'add_owner' | 'transfer_primary_ownership' | 'primary_owner_recovery';
  readonly status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired' | 'completed';
  readonly initiatedByMembershipId: string;
  readonly targetMembershipId: string | null;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
}

export interface OwnershipGovernanceOverviewDto {
  readonly orgId: string;
  readonly primaryOwnerMembershipId: string;
  readonly owners: readonly {
    readonly membershipId: string;
    readonly accountId: string;
    readonly displayName: string;
    readonly canonicalEmail: string;
    readonly isPrimaryOwner: boolean;
  }[];
  readonly pendingRequests: readonly GovernanceRequestDto[];
}

// --- Consolidated Notifications ---

export interface ConsolidatedNotificationDto {
  readonly id: string;
  readonly orgId: string | null;
  readonly category:
    | 'membership_offboarding'
    | 'team_impact'
    | 'ownership_governance'
    | 'billing_mandatory'
    | 'invitation_notice';
  readonly title: string;
  readonly body: string;
  readonly metadata: Record<string, unknown>;
  readonly readAtIso: string | null;
  readonly createdAtIso: string;
}
