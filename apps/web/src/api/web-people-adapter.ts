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
import type { OrganisationRole } from '@cwos/domain';
import type { PeopleTransportPort } from '@cwos/ui';

export type WebJsonRequester = <T>(
  route: string,
  options?: { readonly method?: string; readonly body?: unknown },
) => Promise<T>;

export function createWebPeopleAdapter(requestJson: WebJsonRequester): PeopleTransportPort {
  return {
    async listMembers(orgId, search) {
      const qs = search ? `?search=${encodeURIComponent(search)}` : '';
      const res = await requestJson<{ members: readonly ActiveMemberSummaryDto[] }>(
        `/v1/orgs/${orgId}/members${qs}`,
      );
      return res.members;
    },

    getMemberDetails(orgId, membershipId) {
      return requestJson<MemberDetailsDto>(`/v1/orgs/${orgId}/members/${membershipId}`);
    },

    updateMemberProfile(orgId, membershipId, patch) {
      return requestJson<MemberDetailsDto>(`/v1/orgs/${orgId}/members/${membershipId}/profile`, {
        method: 'PATCH',
        body: patch,
      });
    },

    async listManageMembers(orgId, search) {
      const qs = search ? `?search=${encodeURIComponent(search)}` : '';
      const res = await requestJson<{ members: readonly ManageMemberRowDto[] }>(
        `/v1/orgs/${orgId}/manage/members${qs}`,
      );
      return res.members;
    },

    async listInvitations(orgId) {
      const res = await requestJson<{ invitations: readonly ManageInvitationRowDto[] }>(
        `/v1/orgs/${orgId}/invitations`,
      );
      return res.invitations;
    },

    getSeatSummary(orgId) {
      return requestJson<ActiveSeatSummaryDto>(`/v1/orgs/${orgId}/manage/seat-summary`);
    },

    async listFormerMembers(orgId, search) {
      const qs = search ? `?search=${encodeURIComponent(search)}` : '';
      const res = await requestJson<{ formerMembers: readonly FormerMemberRowDto[] }>(
        `/v1/orgs/${orgId}/former-members${qs}`,
      );
      return res.formerMembers;
    },

    inviteMember(orgId, email) {
      return requestJson<{
        readonly invitationId: string;
        readonly invitedEmail: string;
        readonly expiresAtIso: string;
      }>(`/v1/orgs/${orgId}/invite`, { method: 'POST', body: { email } });
    },

    resendInvitation(orgId, invitationId) {
      return requestJson<{ readonly resent: boolean; readonly expiresAtIso?: string }>(
        `/v1/orgs/${orgId}/invitations/${invitationId}/resend`,
        { method: 'POST', body: {} },
      );
    },

    cancelInvitation(orgId, invitationId) {
      return requestJson<{ readonly cancelled: boolean }>(
        `/v1/orgs/${orgId}/invitations/${invitationId}/cancel`,
        { method: 'POST', body: {} },
      );
    },

    changeMemberRole(orgId, membershipId, targetRole) {
      return requestJson<{ readonly membershipId: string; readonly role: OrganisationRole }>(
        `/v1/orgs/${orgId}/members/${membershipId}/role`,
        { method: 'POST', body: { targetRole } },
      );
    },

    previewOffboard(orgId, membershipId) {
      return requestJson<OffboardingImpactSummaryDto>(
        `/v1/orgs/${orgId}/members/${membershipId}/offboard-preview`,
      );
    },

    offboardMember(orgId, membershipId) {
      return requestJson<{ readonly offboarded: boolean; readonly impact: OffboardingImpactSummaryDto }>(
        `/v1/orgs/${orgId}/members/${membershipId}/offboard`,
        { method: 'POST', body: { confirm: true } },
      );
    },

    leaveOrganisation(orgId) {
      return requestJson<{ readonly offboarded: boolean; readonly impact: OffboardingImpactSummaryDto }>(
        `/v1/orgs/${orgId}/leave`,
        { method: 'POST', body: { confirm: true } },
      );
    },

    async listTeams(orgId, options) {
      const params = new URLSearchParams();
      if (options?.archived) params.set('archived', 'true');
      if (options?.search) params.set('search', options.search);
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await requestJson<{ teams: readonly OrgTeamSummaryDto[] }>(
        `/v1/orgs/${orgId}/teams${qs}`,
      );
      return res.teams;
    },

    createTeam(orgId, name) {
      return requestJson<OrgTeamSummaryDto>(`/v1/orgs/${orgId}/teams`, {
        method: 'POST',
        body: { name },
      });
    },

    getTeamDetails(orgId, teamId) {
      return requestJson<OrgTeamDetailsDto>(`/v1/orgs/${orgId}/teams/${teamId}`);
    },

    async listEligibleTeamMembers(orgId, teamId, search) {
      const qs = search ? `?search=${encodeURIComponent(search)}` : '';
      const res = await requestJson<{ members: readonly ActiveMemberSummaryDto[] }>(
        `/v1/orgs/${orgId}/teams/${teamId}/eligible-members${qs}`,
      );
      return res.members;
    },

    renameTeam(orgId, teamId, input) {
      return requestJson<OrgTeamSummaryDto>(`/v1/orgs/${orgId}/teams/${teamId}`, {
        method: 'PATCH',
        body: input,
      });
    },

    previewTeamImpact(orgId, teamId, input) {
      return requestJson<TeamMembershipImpactSummaryDto>(
        `/v1/orgs/${orgId}/teams/${teamId}/impact-preview`,
        { method: 'POST', body: input },
      );
    },

    addTeamMembers(orgId, teamId, membershipIds) {
      return requestJson<{ readonly addedMembershipIds: readonly string[]; readonly teamRevision: number }>(
        `/v1/orgs/${orgId}/teams/${teamId}/members/add`,
        {
          method: 'POST',
          body: { membershipIds, confirm: true },
        },
      );
    },

    removeTeamMember(orgId, teamId, input) {
      return requestJson<{ readonly removedMembershipId: string; readonly retainedProjectIds: readonly string[] }>(
        `/v1/orgs/${orgId}/teams/${teamId}/members/remove`,
        {
          method: 'POST',
          body: input,
        },
      );
    },

    previewArchiveTeam(orgId, teamId) {
      return requestJson<ArchiveTeamPreviewDto>(`/v1/orgs/${orgId}/teams/${teamId}/archive-preview`);
    },

    archiveTeam(orgId, teamId) {
      return requestJson<OrgTeamSummaryDto>(`/v1/orgs/${orgId}/teams/${teamId}/archive`, {
        method: 'POST',
        body: { confirm: true },
      });
    },

    restoreTeam(orgId, teamId) {
      return requestJson<OrgTeamSummaryDto>(`/v1/orgs/${orgId}/teams/${teamId}/restore`, {
        method: 'POST',
        body: {},
      });
    },

    listNotifications(orgId) {
      return requestJson<{
        readonly unreadCount: number;
        readonly notifications: readonly ConsolidatedNotificationDto[];
      }>(`/v1/orgs/${orgId}/notifications`);
    },

    markNotificationsRead(orgId) {
      return requestJson<{ readonly markedCount: number }>(
        `/v1/orgs/${orgId}/notifications/read-all`,
        { method: 'POST', body: {} },
      );
    },
  };
}
