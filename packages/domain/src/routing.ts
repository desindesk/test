import {
  type OrganisationLifecycle,
  type OrganisationRole,
  UuidSchema,
} from './identity.js';

export type PostAuthDestinationKind =
  | 'pre_home_entry'
  | 'email_verification_required'
  | 'no_active_organisation'
  | 'invitation_accept'
  | 'organisation_home'
  | 'deep_link_target'
  | 'deep_link_unavailable'
  | 'org_pending_deletion_primary_owner'
  | 'org_pending_deletion_unavailable';

export interface PostAuthRoutingInput {
  readonly authenticated: boolean;
  readonly emailVerified: boolean;
  readonly activeMembership: {
    readonly orgId: string;
    readonly membershipId: string;
    readonly role: OrganisationRole;
    readonly isPrimaryOwner: boolean;
    readonly orgLifecycle: OrganisationLifecycle;
  } | null;
  readonly hasPendingInvitationTarget: boolean;
  readonly sanitizedDeepLink: string | null;
  readonly deepLinkAuthorized: boolean | null;
}

export interface PostAuthRoutingDecision {
  readonly destination: PostAuthDestinationKind;
  readonly routePath: string;
  readonly readOnlyRestricted: boolean;
  readonly noticeMessage: string | null;
}

/**
 * Prevents open redirects and unsafe deep-link restoration (Phase 01 §21).
 * Only clean app-relative paths (`/something`) without scheme, protocol-relative `//`,
 * backslashes, or control characters are accepted.
 */
export function sanitizeProtectedDeepLink(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    return null;
  }
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return null;
  }
  // Reject control characters or embedded backslash / encoded scheme indicators
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
  }
  if (trimmed.includes('\\')) {
    return null;
  }
  return trimmed;
}

export function extractProjectIdFromDeepLink(
  sanitizedPath: string | null,
): string | null {
  if (!sanitizedPath) {
    return null;
  }
  const match = /^\/projects\/([^/?#]+)(?:[/?#].*)?$/.exec(sanitizedPath);
  if (!match?.[1]) {
    return null;
  }
  const parsed = UuidSchema.safeParse(match[1]);
  return parsed.success ? parsed.data : null;
}

/**
 * Authoritative Pre-Home & Post-Authentication Routing Resolver (Product §3A.1–3A.5, UX §41).
 * - Unverified accounts NEVER enter Organisation creation, invitation acceptance, or Home.
 * - Pending Deletion blocks normal workspace access; only Primary Owner reaches recovery/export.
 * - Permanently Deleted org returns the account cleanly to No Active Organisation.
 * - Deep links are strictly re-verified against live membership/object authority.
 */
export function resolvePostAuthDestination(
  input: PostAuthRoutingInput,
): PostAuthRoutingDecision {
  if (!input.authenticated) {
    return {
      destination: 'pre_home_entry',
      routePath: '/auth',
      readOnlyRestricted: false,
      noticeMessage: null,
    };
  }

  if (!input.emailVerified) {
    return {
      destination: 'email_verification_required',
      routePath: '/auth/verify-email',
      readOnlyRestricted: false,
      noticeMessage: 'Verify your email address before creating or joining an Organisation.',
    };
  }

  const mem = input.activeMembership;
  if (!mem || mem.orgLifecycle === 'deleted') {
    if (input.hasPendingInvitationTarget) {
      return {
        destination: 'invitation_accept',
        routePath: '/invitations/accept',
        readOnlyRestricted: false,
        noticeMessage: null,
      };
    }
    return {
      destination: 'no_active_organisation',
      routePath: '/onboarding/workspace',
      readOnlyRestricted: false,
      noticeMessage:
        mem?.orgLifecycle === 'deleted'
          ? 'Your previous Organisation has been permanently deleted.'
          : null,
    };
  }

  if (mem.orgLifecycle === 'pending_deletion') {
    if (mem.isPrimaryOwner) {
      return {
        destination: 'org_pending_deletion_primary_owner',
        routePath: '/organisation/recovery',
        readOnlyRestricted: true,
        noticeMessage:
          'Organisation is pending deletion. Primary Owner recovery and export options remain available during the 30-day window.',
      };
    }
    return {
      destination: 'org_pending_deletion_unavailable',
      routePath: '/organisation/unavailable',
      readOnlyRestricted: true,
      noticeMessage:
        'This Organisation is pending deletion and workspace entry is unavailable.',
    };
  }

  const readOnlyRestricted = mem.orgLifecycle === 'restricted';

  if (input.sanitizedDeepLink) {
    if (input.deepLinkAuthorized) {
      return {
        destination: 'deep_link_target',
        routePath: input.sanitizedDeepLink,
        readOnlyRestricted,
        noticeMessage: null,
      };
    }
    return {
      destination: 'deep_link_unavailable',
      routePath: '/home',
      readOnlyRestricted,
      noticeMessage: 'The requested destination is unavailable or you no longer have access.',
    };
  }

  return {
    destination: 'organisation_home',
    routePath: '/home',
    readOnlyRestricted,
    noticeMessage: null,
  };
}
