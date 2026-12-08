import { describe, expect, it } from 'vitest';
import {
  extractProjectIdFromDeepLink,
  resolvePostAuthDestination,
  sanitizeProtectedDeepLink,
} from '@cwos/domain';

describe('Phase 01 Routing, Deep-Link Sanitization & Lifecycle Rules', () => {
  it('sanitizes deep links strictly to app-relative paths and blocks open redirects', () => {
    expect(sanitizeProtectedDeepLink('https://evil.example/phish')).toBeNull();
    expect(sanitizeProtectedDeepLink('//evil.example/steal')).toBeNull();
    expect(sanitizeProtectedDeepLink('/\\evil.example')).toBeNull();
    expect(sanitizeProtectedDeepLink('javascript:alert(1)')).toBeNull();
    expect(sanitizeProtectedDeepLink('/home\u0000bad')).toBeNull();
    expect(sanitizeProtectedDeepLink('/projects/11111111-1111-4111-8111-111111111111')).toBe(
      '/projects/11111111-1111-4111-8111-111111111111',
    );
    expect(
      extractProjectIdFromDeepLink('/projects/11111111-1111-4111-8111-111111111111/tasks'),
    ).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('routes unverified, no-org, pending deletion, deleted, restricted, and deep-link users deterministically', () => {
    expect(
      resolvePostAuthDestination({
        authenticated: false,
        emailVerified: false,
        activeMembership: null,
        hasPendingInvitationTarget: false,
        sanitizedDeepLink: null,
        deepLinkAuthorized: null,
      }).destination,
    ).toBe('pre_home_entry');

    expect(
      resolvePostAuthDestination({
        authenticated: true,
        emailVerified: false,
        activeMembership: null,
        hasPendingInvitationTarget: true,
        sanitizedDeepLink: '/projects/11111111-1111-4111-8111-111111111111',
        deepLinkAuthorized: null,
      }).destination,
    ).toBe('email_verification_required');

    expect(
      resolvePostAuthDestination({
        authenticated: true,
        emailVerified: true,
        activeMembership: null,
        hasPendingInvitationTarget: false,
        sanitizedDeepLink: null,
        deepLinkAuthorized: null,
      }).destination,
    ).toBe('no_active_organisation');

    const pendingPrimary = resolvePostAuthDestination({
      authenticated: true,
      emailVerified: true,
      activeMembership: {
        orgId: 'org-1',
        membershipId: 'm-1',
        role: 'owner',
        isPrimaryOwner: true,
        orgLifecycle: 'pending_deletion',
      },
      hasPendingInvitationTarget: false,
      sanitizedDeepLink: null,
      deepLinkAuthorized: null,
    });
    expect(pendingPrimary.destination).toBe('org_pending_deletion_primary_owner');

    const pendingMember = resolvePostAuthDestination({
      authenticated: true,
      emailVerified: true,
      activeMembership: {
        orgId: 'org-1',
        membershipId: 'm-2',
        role: 'member',
        isPrimaryOwner: false,
        orgLifecycle: 'pending_deletion',
      },
      hasPendingInvitationTarget: false,
      sanitizedDeepLink: null,
      deepLinkAuthorized: null,
    });
    expect(pendingMember.destination).toBe('org_pending_deletion_unavailable');

    const deletedOrg = resolvePostAuthDestination({
      authenticated: true,
      emailVerified: true,
      activeMembership: {
        orgId: 'org-1',
        membershipId: 'm-2',
        role: 'member',
        isPrimaryOwner: false,
        orgLifecycle: 'deleted',
      },
      hasPendingInvitationTarget: false,
      sanitizedDeepLink: null,
      deepLinkAuthorized: null,
    });
    expect(deletedOrg.destination).toBe('no_active_organisation');

    const unauthorizedDeepLink = resolvePostAuthDestination({
      authenticated: true,
      emailVerified: true,
      activeMembership: {
        orgId: 'org-1',
        membershipId: 'm-2',
        role: 'member',
        isPrimaryOwner: false,
        orgLifecycle: 'restricted',
      },
      hasPendingInvitationTarget: false,
      sanitizedDeepLink: '/projects/11111111-1111-4111-8111-111111111111',
      deepLinkAuthorized: false,
    });
    expect(unauthorizedDeepLink.destination).toBe('deep_link_unavailable');
    expect(unauthorizedDeepLink.readOnlyRestricted).toBe(true);
    expect(unauthorizedDeepLink.routePath).toBe('/home');
  });
});
