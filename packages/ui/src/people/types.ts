import type {
  ActiveMemberSummaryDto,
  ActiveSeatSummaryDto,
  ArchiveTeamPreviewDto,
  ConsolidatedNotificationDto,
  FormerMemberRowDto,
  ManageInvitationRowDto,
  ManageMemberRowDto,
  MemberDetailsDto,
  OffboardingImpactSummaryDto,
  OrgTeamDetailsDto,
  OrgTeamSummaryDto,
  RemoveTeamMemberRequest,
  RenameOrgTeamRequest,
  TeamImpactPreviewRequest,
  TeamMembershipImpactSummaryDto,
  UpdateMemberProfileRequest,
} from '@cwos/api-contracts';
import type { OrganisationRole } from '@cwos/domain';

export interface PeopleTransportPort {
  listMembers(orgId: string, search?: string): Promise<readonly ActiveMemberSummaryDto[]>;
  getMemberDetails(orgId: string, membershipId: string): Promise<MemberDetailsDto>;
  updateMemberProfile(
    orgId: string,
    membershipId: string,
    patch: UpdateMemberProfileRequest,
  ): Promise<MemberDetailsDto>;

  listManageMembers(orgId: string, search?: string): Promise<readonly ManageMemberRowDto[]>;
  listInvitations(orgId: string): Promise<readonly ManageInvitationRowDto[]>;
  getSeatSummary(orgId: string): Promise<ActiveSeatSummaryDto>;
  listFormerMembers(orgId: string, search?: string): Promise<readonly FormerMemberRowDto[]>;

  inviteMember(
    orgId: string,
    email: string,
  ): Promise<{
    readonly invitationId: string;
    readonly invitedEmail: string;
    readonly expiresAtIso: string;
  }>;
  resendInvitation(
    orgId: string,
    invitationId: string,
  ): Promise<{ readonly resent: boolean; readonly expiresAtIso?: string }>;
  cancelInvitation(orgId: string, invitationId: string): Promise<{ readonly cancelled: boolean }>;

  changeMemberRole(
    orgId: string,
    membershipId: string,
    targetRole: 'member' | 'admin',
  ): Promise<{ readonly membershipId: string; readonly role: OrganisationRole }>;

  previewOffboard(orgId: string, membershipId: string): Promise<OffboardingImpactSummaryDto>;
  offboardMember(
    orgId: string,
    membershipId: string,
  ): Promise<{ readonly offboarded: boolean; readonly impact: OffboardingImpactSummaryDto }>;
  leaveOrganisation(
    orgId: string,
  ): Promise<{ readonly offboarded: boolean; readonly impact: OffboardingImpactSummaryDto }>;

  listTeams(
    orgId: string,
    options?: { readonly archived?: boolean; readonly search?: string },
  ): Promise<readonly OrgTeamSummaryDto[]>;
  createTeam(orgId: string, name: string): Promise<OrgTeamSummaryDto>;
  getTeamDetails(orgId: string, teamId: string): Promise<OrgTeamDetailsDto>;
  listEligibleTeamMembers(
    orgId: string,
    teamId: string,
    search?: string,
  ): Promise<readonly ActiveMemberSummaryDto[]>;
  renameTeam(orgId: string, teamId: string, input: RenameOrgTeamRequest): Promise<OrgTeamSummaryDto>;
  previewTeamImpact(
    orgId: string,
    teamId: string,
    input: TeamImpactPreviewRequest,
  ): Promise<TeamMembershipImpactSummaryDto>;
  addTeamMembers(
    orgId: string,
    teamId: string,
    membershipIds: readonly string[],
  ): Promise<{ readonly addedMembershipIds: readonly string[]; readonly teamRevision: number }>;
  removeTeamMember(
    orgId: string,
    teamId: string,
    input: RemoveTeamMemberRequest,
  ): Promise<{ readonly removedMembershipId: string; readonly retainedProjectIds: readonly string[] }>;
  previewArchiveTeam(orgId: string, teamId: string): Promise<ArchiveTeamPreviewDto>;
  archiveTeam(orgId: string, teamId: string): Promise<OrgTeamSummaryDto>;
  restoreTeam(orgId: string, teamId: string): Promise<OrgTeamSummaryDto>;

  listNotifications(orgId: string): Promise<{
    readonly unreadCount: number;
    readonly notifications: readonly ConsolidatedNotificationDto[];
  }>;
  markNotificationsRead(orgId: string): Promise<{ readonly markedCount: number }>;
}
