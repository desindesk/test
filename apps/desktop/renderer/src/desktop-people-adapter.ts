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
  TeamMembershipImpactSummaryDto,
} from '@cwos/api-contracts';
import type { CreativeWorkDesktop } from '@cwos/desktop-contracts';
import type { OrganisationRole } from '@cwos/domain';
import type { PeopleTransportPort } from '@cwos/ui';

export function createDesktopPeopleAdapter(bridge: CreativeWorkDesktop): PeopleTransportPort {
  return {
    async listMembers(orgId, search) {
      const res = (await bridge.peopleCommand({
        action: 'list_members',
        orgId,
        ...(search ? { search } : {}),
      })) as { members: readonly ActiveMemberSummaryDto[] };
      return res.members;
    },

    async getMemberDetails(orgId, membershipId) {
      return (await bridge.peopleCommand({
        action: 'get_member',
        orgId,
        membershipId,
      })) as MemberDetailsDto;
    },

    async updateMemberProfile(orgId, membershipId, patch) {
      return (await bridge.peopleCommand({
        action: 'update_member_profile',
        orgId,
        membershipId,
        patch,
      })) as MemberDetailsDto;
    },

    async listManageMembers(orgId, search) {
      const res = (await bridge.peopleCommand({
        action: 'list_manage_members',
        orgId,
        ...(search ? { search } : {}),
      })) as { members: readonly ManageMemberRowDto[] };
      return res.members;
    },

    async listInvitations(orgId) {
      const res = (await bridge.peopleCommand({
        action: 'list_invitations',
        orgId,
      })) as { invitations: readonly ManageInvitationRowDto[] };
      return res.invitations;
    },

    async getSeatSummary(orgId) {
      return (await bridge.peopleCommand({
        action: 'get_seat_summary',
        orgId,
      })) as ActiveSeatSummaryDto;
    },

    async listFormerMembers(orgId, search) {
      const res = (await bridge.peopleCommand({
        action: 'list_former_members',
        orgId,
        ...(search ? { search } : {}),
      })) as { formerMembers: readonly FormerMemberRowDto[] };
      return res.formerMembers;
    },

    async inviteMember(orgId, email) {
      return (await bridge.peopleCommand({
        action: 'invite_member',
        orgId,
        email,
      })) as {
        readonly invitationId: string;
        readonly invitedEmail: string;
        readonly expiresAtIso: string;
      };
    },

    async resendInvitation(orgId, invitationId) {
      return (await bridge.peopleCommand({
        action: 'resend_invitation',
        orgId,
        invitationId,
      })) as { readonly resent: boolean; readonly expiresAtIso?: string };
    },

    async cancelInvitation(orgId, invitationId) {
      return (await bridge.peopleCommand({
        action: 'cancel_invitation',
        orgId,
        invitationId,
      })) as { readonly cancelled: boolean };
    },

    async changeMemberRole(orgId, membershipId, targetRole) {
      return (await bridge.peopleCommand({
        action: 'change_member_role',
        orgId,
        membershipId,
        targetRole,
      })) as { readonly membershipId: string; readonly role: OrganisationRole };
    },

    async previewOffboard(orgId, membershipId) {
      return (await bridge.peopleCommand({
        action: 'preview_offboard',
        orgId,
        membershipId,
      })) as OffboardingImpactSummaryDto;
    },

    async offboardMember(orgId, membershipId) {
      return (await bridge.peopleCommand({
        action: 'offboard_member',
        orgId,
        membershipId,
      })) as { readonly offboarded: boolean; readonly impact: OffboardingImpactSummaryDto };
    },

    async leaveOrganisation(orgId) {
      return (await bridge.peopleCommand({
        action: 'leave_organisation',
        orgId,
      })) as { readonly offboarded: boolean; readonly impact: OffboardingImpactSummaryDto };
    },

    async listTeams(orgId, options) {
      const res = (await bridge.peopleCommand({
        action: 'list_teams',
        orgId,
        ...(options?.archived !== undefined ? { archived: options.archived } : {}),
        ...(options?.search ? { search: options.search } : {}),
      })) as { teams: readonly OrgTeamSummaryDto[] };
      return res.teams;
    },

    async createTeam(orgId, name) {
      return (await bridge.peopleCommand({
        action: 'create_team',
        orgId,
        name,
      })) as OrgTeamSummaryDto;
    },

    async getTeamDetails(orgId, teamId) {
      return (await bridge.peopleCommand({
        action: 'get_team',
        orgId,
        teamId,
      })) as OrgTeamDetailsDto;
    },

    async listEligibleTeamMembers(orgId, teamId, search) {
      const res = (await bridge.peopleCommand({
        action: 'list_eligible_team_members',
        orgId,
        teamId,
        ...(search ? { search } : {}),
      })) as { members: readonly ActiveMemberSummaryDto[] };
      return res.members;
    },

    async renameTeam(orgId, teamId, input) {
      return (await bridge.peopleCommand({
        action: 'rename_team',
        orgId,
        teamId,
        name: input.name,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      })) as OrgTeamSummaryDto;
    },

    async previewTeamImpact(orgId, teamId, input) {
      return (await bridge.peopleCommand({
        action: 'preview_team_impact',
        orgId,
        teamId,
        operation: input.operation,
        membershipIds: [...input.membershipIds],
      })) as TeamMembershipImpactSummaryDto;
    },

    async addTeamMembers(orgId, teamId, membershipIds) {
      return (await bridge.peopleCommand({
        action: 'add_team_members',
        orgId,
        teamId,
        membershipIds: [...membershipIds],
      })) as { readonly addedMembershipIds: readonly string[]; readonly teamRevision: number };
    },

    async removeTeamMember(orgId, teamId, input) {
      return (await bridge.peopleCommand({
        action: 'remove_team_member',
        orgId,
        teamId,
        membershipId: input.membershipId,
        retainOnProjectIds: [...input.retainOnProjectIds],
      })) as { readonly removedMembershipId: string; readonly retainedProjectIds: readonly string[] };
    },

    async previewArchiveTeam(orgId, teamId) {
      return (await bridge.peopleCommand({
        action: 'preview_archive_team',
        orgId,
        teamId,
      })) as ArchiveTeamPreviewDto;
    },

    async archiveTeam(orgId, teamId) {
      return (await bridge.peopleCommand({
        action: 'archive_team',
        orgId,
        teamId,
      })) as OrgTeamSummaryDto;
    },

    async restoreTeam(orgId, teamId) {
      return (await bridge.peopleCommand({
        action: 'restore_team',
        orgId,
        teamId,
      })) as OrgTeamSummaryDto;
    },

    async listNotifications(orgId) {
      return (await bridge.peopleCommand({
        action: 'list_notifications',
        orgId,
      })) as {
        readonly unreadCount: number;
        readonly notifications: readonly ConsolidatedNotificationDto[];
      };
    },

    async markNotificationsRead(orgId) {
      return (await bridge.peopleCommand({
        action: 'mark_notifications_read',
        orgId,
      })) as { readonly markedCount: number };
    },
  };
}
