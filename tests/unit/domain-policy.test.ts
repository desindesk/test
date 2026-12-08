import { describe, expect, it } from 'vitest';
import {
  evaluateCommercialSeatBand,
  evaluateEffectiveProjectAccess,
  evaluateOrganisationAction,
  evaluatePrivateRecordAccess,
  evaluateProjectAction,
  evaluateTaskParticipationAction,
  validateLibraryTransferDirection,
  type OrganisationPolicyState,
  type PolicyActor,
  type ProjectPolicyInput,
} from '@cwos/domain';

const ORG_ACTIVE: OrganisationPolicyState = {
  orgId: '11111111-1111-4111-8111-111111111111',
  lifecycle: 'active',
  primaryOwnerMembershipId: 'aaaa1111-1111-4111-8111-111111111111',
};

function makeActor(overrides: Partial<PolicyActor> = {}): PolicyActor {
  return {
    accountId: 'acc-1',
    orgId: ORG_ACTIVE.orgId,
    membershipId: 'mem-1',
    role: 'member',
    membershipState: 'active',
    activationGeneration: 1,
    isPrimaryOwner: false,
    recentlyReauthenticated: false,
    ...overrides,
  };
}

describe('Policy Engine — Effective Project Access Precedence', () => {
  it('grants inherent Full Access to active Organisation Admin and Owner', () => {
    const project: ProjectPolicyInput = {
      projectId: 'proj-1',
      orgId: ORG_ACTIVE.orgId,
      lifecycle: 'active',
      directGrant: {
        membershipId: 'mem-admin',
        memberGeneration: 1,
        level: 'view',
        isActive: true,
      },
      linkedTeamGrants: [],
    };
    const admin = makeActor({ membershipId: 'mem-admin', role: 'admin' });
    const result = evaluateEffectiveProjectAccess(admin, ORG_ACTIVE, project);
    expect(result.level).toBe('full');
    expect(result.source).toBe('org_role');
  });

  it('explicit individual View grant overrides linked Team Edit grant (even though lower)', () => {
    const actor = makeActor();
    const project: ProjectPolicyInput = {
      projectId: 'proj-1',
      orgId: ORG_ACTIVE.orgId,
      lifecycle: 'active',
      directGrant: {
        membershipId: actor.membershipId,
        memberGeneration: 1,
        level: 'view',
        isActive: true,
      },
      linkedTeamGrants: [
        {
          teamId: 'team-1',
          teamArchived: false,
          actorMemberOfTeam: true,
          memberGeneration: 1,
          level: 'edit',
        },
      ],
    };
    const result = evaluateEffectiveProjectAccess(actor, ORG_ACTIVE, project);
    expect(result.level).toBe('view');
    expect(result.source).toBe('direct_grant');
  });

  it('picks highest live linked Team grant when no explicit direct grant exists and ignores archived Teams or stale generations', () => {
    const actor = makeActor({ activationGeneration: 2 });
    const project: ProjectPolicyInput = {
      projectId: 'proj-1',
      orgId: ORG_ACTIVE.orgId,
      lifecycle: 'active',
      directGrant: {
        membershipId: actor.membershipId,
        memberGeneration: 1, // stale former activation generation!
        level: 'full',
        isActive: true,
      },
      linkedTeamGrants: [
        {
          teamId: 'team-archived',
          teamArchived: true,
          actorMemberOfTeam: true,
          memberGeneration: 2,
          level: 'edit',
        },
        {
          teamId: 'team-view',
          teamArchived: false,
          actorMemberOfTeam: true,
          memberGeneration: 2,
          level: 'view',
        },
      ],
      memberOfProjectGroups: ['group-1'],
    };
    const result = evaluateEffectiveProjectAccess(actor, ORG_ACTIVE, project);
    expect(result.level).toBe('view');
    expect(result.source).toBe('linked_team');
  });

  it('Project Groups never confer Project access', () => {
    const actor = makeActor();
    const project: ProjectPolicyInput = {
      projectId: 'proj-1',
      orgId: ORG_ACTIVE.orgId,
      lifecycle: 'active',
      directGrant: null,
      linkedTeamGrants: [],
      memberOfProjectGroups: ['group-design-lead'],
    };
    const result = evaluateEffectiveProjectAccess(actor, ORG_ACTIVE, project);
    expect(result.level).toBeNull();
    expect(result.source).toBe('none');
  });

  it('denies cross-organisation access unconditionally even for Org Owners', () => {
    const foreignOwner = makeActor({
      orgId: '22222222-2222-4222-8222-222222222222',
      role: 'owner',
      isPrimaryOwner: true,
    });
    const project: ProjectPolicyInput = {
      projectId: 'proj-1',
      orgId: ORG_ACTIVE.orgId,
      lifecycle: 'active',
      directGrant: null,
      linkedTeamGrants: [],
    };
    const res = evaluateEffectiveProjectAccess(foreignOwner, ORG_ACTIVE, project);
    expect(res.level).toBeNull();
    expect(res.deniedReason).toBe('CROSS_ORGANISATION_DENIED');
  });
});

describe('Policy Engine — Private Isolation & Governance & Commercial Bands', () => {
  it('isolates personal Boards, AI conversations, standalone Tasks, and personal Reminders from Org Admins/Owners', () => {
    const ownerActor = makeActor({
      accountId: 'acc-owner',
      membershipId: ORG_ACTIVE.primaryOwnerMembershipId,
      role: 'owner',
      isPrimaryOwner: true,
    });

    expect(
      evaluatePrivateRecordAccess(ownerActor, {
        kind: 'personal_board',
        orgId: ORG_ACTIVE.orgId,
        ownerAccountId: 'acc-member',
      }).allowed,
    ).toBe(false);

    expect(
      evaluatePrivateRecordAccess(ownerActor, {
        kind: 'personal_ai_conversation',
        orgId: ORG_ACTIVE.orgId,
        ownerAccountId: 'acc-member',
      }).allowed,
    ).toBe(false);

    expect(
      evaluatePrivateRecordAccess(ownerActor, {
        kind: 'private_standalone_task',
        orgId: ORG_ACTIVE.orgId,
        creatorAccountId: 'acc-member',
        assigneeAccountIds: [],
        effectiveTeamAssigneeAccountIds: [],
      }).allowed,
    ).toBe(false);

    expect(
      evaluatePrivateRecordAccess(ownerActor, {
        kind: 'personal_reminder',
        orgId: ORG_ACTIVE.orgId,
        ownerAccountId: 'acc-member',
        recipientAccountIds: ['acc-member'],
      }).allowed,
    ).toBe(false);
  });

  it('enforces Primary Owner transfer before leaving/deleting account and reauthentication for sensitive Owner ops', () => {
    const primaryOwnerNoReauth = makeActor({
      role: 'owner',
      isPrimaryOwner: true,
      recentlyReauthenticated: false,
    });
    expect(
      evaluateOrganisationAction(primaryOwnerNoReauth, ORG_ACTIVE, 'leave_organisation').reason,
    ).toBe('PRIMARY_OWNER_MUST_TRANSFER_BEFORE_EXIT');

    expect(
      evaluateOrganisationAction(primaryOwnerNoReauth, ORG_ACTIVE, 'remove_or_demote_other_owner')
        .reason,
    ).toBe('REAUTH_REQUIRED');

    const secondaryOwnerWithReauth = makeActor({
      role: 'owner',
      isPrimaryOwner: false,
      recentlyReauthenticated: true,
    });
    expect(
      evaluateOrganisationAction(secondaryOwnerWithReauth, ORG_ACTIVE, 'remove_or_demote_other_owner')
        .allowed,
    ).toBe(false);
    expect(
      evaluateOrganisationAction(secondaryOwnerWithReauth, ORG_ACTIVE, 'request_org_deletion')
        .allowed,
    ).toBe(false);
    expect(
      evaluateOrganisationAction(secondaryOwnerWithReauth, ORG_ACTIVE, 'cancel_subscription').allowed,
    ).toBe(true);
  });

  it('allows Open File & Export in Restricted mode while blocking normal Project writes', () => {
    const restrictedOrg: OrganisationPolicyState = { ...ORG_ACTIVE, lifecycle: 'restricted' };
    const actor = makeActor({ role: 'owner', isPrimaryOwner: true });
    const project: ProjectPolicyInput = {
      projectId: 'proj-1',
      orgId: ORG_ACTIVE.orgId,
      lifecycle: 'active',
      directGrant: null,
      linkedTeamGrants: [],
    };
    expect(evaluateProjectAction(actor, restrictedOrg, project, 'open_physical_file').allowed).toBe(
      true,
    );
    expect(evaluateProjectAction(actor, restrictedOrg, project, 'export_project_data').allowed).toBe(
      true,
    );
    expect(evaluateProjectAction(actor, restrictedOrg, project, 'edit_about_or_notes').allowed).toBe(
      false,
    );
  });

  it('grants assigned Task View users narrow progress/comment rights without cancel/delete/core edit', () => {
    expect(
      evaluateTaskParticipationAction({
        projectAccessLevel: 'view',
        isAssignedToActor: true,
        isStandaloneCreator: false,
        orgLifecycle: 'active',
        action: 'progress_status_between_active_and_done',
      }).allowed,
    ).toBe(true);
    expect(
      evaluateTaskParticipationAction({
        projectAccessLevel: 'view',
        isAssignedToActor: true,
        isStandaloneCreator: false,
        orgLifecycle: 'active',
        action: 'cancel_or_delete_task',
      }).allowed,
    ).toBe(false);
  });

  it('implements PROD-BILL-50 seat bands (self-service <= 50, Contact us at 51+)', () => {
    expect(evaluateCommercialSeatBand(1).band).toBe('band_1');
    expect(evaluateCommercialSeatBand(5).band).toBe('band_up_to_5');
    expect(evaluateCommercialSeatBand(10).band).toBe('band_up_to_10');
    expect(evaluateCommercialSeatBand(20).band).toBe('band_up_to_20');
    expect(evaluateCommercialSeatBand(50)).toMatchObject({
      band: 'band_21_to_50',
      selfServiceEligible: true,
      requiresContactUs: false,
    });
    expect(evaluateCommercialSeatBand(51)).toMatchObject({
      band: 'contact_us_51_plus',
      selfServiceEligible: false,
      requiresContactUs: true,
    });
  });

  it('enforces Product §§11-12 Library transfer restrictions', () => {
    expect(
      validateLibraryTransferDirection({
        operation: 'copy',
        sourceSection: 'project_library',
        sourceProjectId: 'p1',
        destinationSection: 'org_library',
        destinationProjectId: null,
      }).allowed,
    ).toBe(false);

    expect(
      validateLibraryTransferDirection({
        operation: 'copy',
        sourceSection: 'project_library',
        sourceProjectId: 'p1',
        destinationSection: 'project_library',
        destinationProjectId: 'p2',
      }).allowed,
    ).toBe(false);

    expect(
      validateLibraryTransferDirection({
        operation: 'copy',
        sourceSection: 'org_library',
        sourceProjectId: null,
        destinationSection: 'project_library',
        destinationProjectId: 'p1',
      }).allowed,
    ).toBe(true);
  });
});
