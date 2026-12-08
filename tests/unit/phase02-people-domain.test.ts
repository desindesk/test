import { describe, expect, it } from 'vitest';
import {
  computeProjectAccessDeltaForTeamChange,
  evaluateMemberProfileFieldEditAuthority,
  evaluateOrdinaryRoleTransition,
} from '@cwos/domain';

describe('Phase 02 People, Profile Fields, Role Transitions & Team Project Deltas', () => {
  it('enforces personal identity ownership and Admin-maintained fields on Member Details', () => {
    const targetId = '11111111-1111-1111-1111-111111111111';
    const otherId = '22222222-2222-2222-2222-222222222222';

    // Email is never editable through Member Details even by Owner on self
    const emailBlocked = evaluateMemberProfileFieldEditAuthority({
      actorMembershipId: targetId,
      actorRole: 'owner',
      actorState: 'active',
      targetMembershipId: targetId,
      targetState: 'active',
      orgLifecycle: 'active',
      requestedFields: ['canonicalEmail'],
    });
    expect(emailBlocked.allowed).toBe(false);
    expect(emailBlocked.allowedFields).not.toContain('canonicalEmail');

    // Member self edit permits ordinary identity fields only
    const memberSelfOk = evaluateMemberProfileFieldEditAuthority({
      actorMembershipId: targetId,
      actorRole: 'member',
      actorState: 'active',
      targetMembershipId: targetId,
      targetState: 'active',
      orgLifecycle: 'trial',
      requestedFields: ['displayName', 'designation', 'phone', 'avatarUrl'],
    });
    expect(memberSelfOk.allowed).toBe(true);
    expect(memberSelfOk.allowedFields).toEqual(['displayName', 'designation', 'phone', 'avatarUrl']);

    // Member cannot self-edit Admin-maintained extension/employeeId
    const memberAdminFieldsDenied = evaluateMemberProfileFieldEditAuthority({
      actorMembershipId: targetId,
      actorRole: 'member',
      actorState: 'active',
      targetMembershipId: targetId,
      targetState: 'active',
      orgLifecycle: 'active',
      requestedFields: ['extension'],
    });
    expect(memberAdminFieldsDenied.allowed).toBe(false);

    // Ordinary Member cannot edit another Member's profile fields
    const memberOtherDenied = evaluateMemberProfileFieldEditAuthority({
      actorMembershipId: targetId,
      actorRole: 'member',
      actorState: 'active',
      targetMembershipId: otherId,
      targetState: 'active',
      orgLifecycle: 'active',
      requestedFields: ['displayName'],
    });
    expect(memberOtherDenied.allowed).toBe(false);
    expect(memberOtherDenied.allowedFields).toEqual([]);

    // Owner/Admin can edit professional & Organisation-maintained fields (never Email) per Product §6.1
    const adminOtherOrgFieldsOk = evaluateMemberProfileFieldEditAuthority({
      actorMembershipId: otherId,
      actorRole: 'admin',
      actorState: 'active',
      targetMembershipId: targetId,
      targetState: 'active',
      orgLifecycle: 'active',
      requestedFields: ['designation', 'extension', 'employeeId'],
    });
    expect(adminOtherOrgFieldsOk.allowed).toBe(true);
    expect(adminOtherOrgFieldsOk.allowedFields).not.toContain('canonicalEmail');

    // Admin still blocked from editing canonicalEmail on another Member
    const adminOtherEmailDenied = evaluateMemberProfileFieldEditAuthority({
      actorMembershipId: otherId,
      actorRole: 'admin',
      actorState: 'active',
      targetMembershipId: targetId,
      targetState: 'active',
      orgLifecycle: 'active',
      requestedFields: ['canonicalEmail'],
    });
    expect(adminOtherEmailDenied.allowed).toBe(false);

    // Restricted organisation blocks all profile edits
    const restrictedBlocked = evaluateMemberProfileFieldEditAuthority({
      actorMembershipId: targetId,
      actorRole: 'owner',
      actorState: 'active',
      targetMembershipId: targetId,
      targetState: 'active',
      orgLifecycle: 'restricted',
      requestedFields: ['displayName'],
    });
    expect(restrictedBlocked.allowed).toBe(false);
  });

  it('restricts Manage Members role changes to Member <-> Admin without touching Owner governance', () => {
    expect(
      evaluateOrdinaryRoleTransition({
        actorRole: 'admin',
        actorState: 'active',
        orgLifecycle: 'active',
        targetCurrentRole: 'member',
        targetState: 'active',
        requestedNextRole: 'admin',
      }).allowed,
    ).toBe(true);

    expect(
      evaluateOrdinaryRoleTransition({
        actorRole: 'owner',
        actorState: 'active',
        orgLifecycle: 'grace',
        targetCurrentRole: 'admin',
        targetState: 'active',
        requestedNextRole: 'member',
      }).allowed,
    ).toBe(true);

    expect(
      evaluateOrdinaryRoleTransition({
        actorRole: 'admin',
        actorState: 'active',
        orgLifecycle: 'active',
        targetCurrentRole: 'member',
        targetState: 'active',
        requestedNextRole: 'owner',
      }).allowed,
    ).toBe(false);

    expect(
      evaluateOrdinaryRoleTransition({
        actorRole: 'admin',
        actorState: 'active',
        orgLifecycle: 'active',
        targetCurrentRole: 'owner',
        targetState: 'active',
        requestedNextRole: 'member',
      }).allowed,
    ).toBe(false);

    expect(
      evaluateOrdinaryRoleTransition({
        actorRole: 'member',
        actorState: 'active',
        orgLifecycle: 'active',
        targetCurrentRole: 'member',
        targetState: 'active',
        requestedNextRole: 'admin',
      }).allowed,
    ).toBe(false);

    expect(
      evaluateOrdinaryRoleTransition({
        actorRole: 'owner',
        actorState: 'active',
        orgLifecycle: 'restricted',
        targetCurrentRole: 'member',
        targetState: 'active',
        requestedNextRole: 'admin',
      }).allowed,
    ).toBe(false);
  });

  it('computes exact Project access deltas across Direct View > Team Edit, multi-Team max, and Admin Full', () => {
    const removeDeltas = computeProjectAccessDeltaForTeamChange({
      targetRole: 'member',
      operation: 'remove_member',
      linkedProjects: [
        {
          // Direct View overrides Team Edit, so before and after both remain 'view'
          projectId: 'p-direct-view',
          projectName: 'Direct View Over Team Edit',
          teamLinkLevel: 'edit',
          directGrantLevel: 'view',
          highestOtherActiveTeamLevel: null,
        },
        {
          // Highest among remaining teams determines afterLevel ('view' instead of 'edit')
          projectId: 'p-multi-team',
          projectName: 'Multi Team Max',
          teamLinkLevel: 'edit',
          directGrantLevel: null,
          highestOtherActiveTeamLevel: 'view',
        },
        {
          // Only granted by this Team -> loses all access
          projectId: 'p-team-only',
          projectName: 'Team Only Project',
          teamLinkLevel: 'edit',
          directGrantLevel: null,
          highestOtherActiveTeamLevel: null,
        },
      ],
    });

    expect(removeDeltas[0]).toMatchObject({
      projectId: 'p-direct-view',
      beforeLevel: 'view',
      afterLevel: 'view',
      accessChanged: false,
      losesAllAccess: false,
      retainedByPath: 'direct_grant',
    });

    expect(removeDeltas[1]).toMatchObject({
      projectId: 'p-multi-team',
      beforeLevel: 'edit',
      afterLevel: 'view',
      accessChanged: true,
      losesAllAccess: false,
      retainedByPath: 'other_linked_team',
    });

    expect(removeDeltas[2]).toMatchObject({
      projectId: 'p-team-only',
      beforeLevel: 'edit',
      afterLevel: null,
      accessChanged: true,
      losesAllAccess: true,
      retainedByPath: 'none',
    });

    // Admin keeps full access on archive
    const adminArchiveDeltas = computeProjectAccessDeltaForTeamChange({
      targetRole: 'admin',
      operation: 'archive_team',
      linkedProjects: [
        {
          projectId: 'p-admin',
          projectName: 'Studio Film',
          teamLinkLevel: 'view',
          directGrantLevel: null,
          highestOtherActiveTeamLevel: null,
        },
      ],
    });
    expect(adminArchiveDeltas[0]).toMatchObject({
      beforeLevel: 'full',
      afterLevel: 'full',
      accessChanged: false,
      losesAllAccess: false,
      retainedByPath: 'org_role',
    });
  });
});
