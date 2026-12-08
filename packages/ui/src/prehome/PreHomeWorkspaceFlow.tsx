import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  type OrganisationLifecycle,
  type OrganisationRole,
  type PostAuthDestinationKind,
  sanitizeProtectedDeepLink,
} from '@cwos/domain';
import { Button } from '../components/Button.js';
import { ContextualState } from '../components/DataDisplay.js';
import { TextField } from '../components/TextField.js';
import type { PeopleTransportPort } from '../people/types.js';
import { PostAuthWorkspaceContainer } from './PostAuthWorkspaceContainer.js';

export interface PreHomeBootstrapState {
  readonly authenticated: boolean;
  readonly isOffline: boolean;
  readonly localStoreLocked: boolean;
  readonly offlineLeaseStatus:
    | 'valid'
    | 'lease_expired'
    | 'entitlement_expired'
    | 'revoked'
    | 'org_restricted'
    | 'none';
  readonly emailVerified: boolean;
  readonly canonicalEmail: string | null;
  readonly displayName: string | null;
  readonly routeDestination: PostAuthDestinationKind;
  readonly routePath: string;
  readonly readOnlyRestricted: boolean;
  readonly noticeMessage: string | null;
  readonly activeMembership: {
    readonly orgId: string;
    readonly orgDisplayName: string;
    readonly role: OrganisationRole;
    readonly isPrimaryOwner: boolean;
    readonly orgLifecycle: OrganisationLifecycle;
    readonly trialEndsAtIso: string;
  } | null;
  readonly pendingInvitations: readonly {
    readonly invitationId: string;
    readonly orgId: string;
    readonly organisationName: string;
    readonly invitedEmail: string;
    readonly expiresAtIso: string;
  }[];
  readonly pendingDeepLink: string | null;
  readonly pendingInvitationToken: string | null;
}

export interface PreHomeInvitationPreview {
  readonly state:
    | 'requires_auth'
    | 'requires_verification'
    | 'identity_mismatch'
    | 'already_member'
    | 'active_membership_conflict'
    | 'ready'
    | 'unavailable'
    | string;
  readonly message: string;
  readonly invitationId: string | null;
  readonly organisationName: string | null;
  readonly verifiedTargetEmail: string | null;
}

export interface PreHomeTransportAdapter {
  getBootstrapState(): Promise<PreHomeBootstrapState>;
  startProviderAuth(params: {
    readonly provider: 'google' | 'microsoft';
    readonly mode: 'sign_in' | 'sign_up';
    readonly deepLink?: string | null;
    readonly invitationToken?: string | null;
  }): Promise<{ readonly started: boolean; readonly message?: string }>;
  signInWithEmail(params: {
    readonly email: string;
    readonly password: string;
  }): Promise<PreHomeBootstrapState>;
  signUpWithEmail(params: {
    readonly email: string;
    readonly password: string;
    readonly tosAccepted: true;
    readonly privacyAcknowledged: true;
    readonly marketingOptIn: boolean;
  }): Promise<{
    readonly verificationRequired: boolean;
    readonly email: string;
    readonly message: string;
  }>;
  resendVerification(email?: string): Promise<{ readonly sent: boolean; readonly message: string }>;
  verifyEmailToken(token: string): Promise<{
    readonly verified: boolean;
    readonly bootstrap: PreHomeBootstrapState;
  }>;
  requestPasswordReset(email: string): Promise<{
    readonly acknowledged: true;
    readonly message: string;
  }>;
  confirmPasswordReset(params: {
    readonly token: string;
    readonly newPassword: string;
  }): Promise<{ readonly reset: true; readonly message: string }>;
  createOrganisation(params: {
    readonly displayName: string;
    readonly idempotencyKey: string;
  }): Promise<PreHomeBootstrapState>;
  previewInvitation(token: string): Promise<PreHomeInvitationPreview>;
  acceptInvitation(params: {
    readonly invitationId?: string;
    readonly token?: string;
  }): Promise<PreHomeBootstrapState>;
  signOut(): Promise<PreHomeBootstrapState>;
  subscribeBootstrapUpdates?(
    listener: (update: {
      readonly bootstrap?: PreHomeBootstrapState;
      readonly errorMessage?: string;
    }) => void,
  ): () => void;
  readonly people?: PeopleTransportPort;
}

export interface PreHomeWorkspaceFlowProps {
  readonly adapter: PreHomeTransportAdapter;
  readonly initialInvitationToken?: string | null;
  readonly initialVerifyToken?: string | null;
  readonly initialResetToken?: string | null;
  readonly initialDeepLink?: string | null;
  readonly platformLabel?: string;
  readonly footerSlot?: ReactNode;
}

type LocalSubView =
  | 'auth_entry'
  | 'email_form'
  | 'forgot_password'
  | 'reset_password'
  | 'verification_pending'
  | 'create_organisation'
  | 'invitation_review';

function generateIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `org-create-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isValidEmailFormat(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim());
}

function StatusBanner({
  status,
}: {
  readonly status: {
    readonly tone: 'neutral' | 'info' | 'warning' | 'danger';
    readonly title: string;
    readonly description?: string;
  } | null;
}) {
  if (!status) return null;
  return (
    <ContextualState
      tone={status.tone}
      title={status.title}
      {...(status.description ? { description: status.description } : {})}
    />
  );
}

/**
 * Shared Pre-Home Entry, Identity Verification, Password Recovery, Invitation Acceptance,
 * and Minimal Organisation Creation UI (Product §§3A.1–3A.5, UX §§39, 41).
 * Never renders authenticated workspace chrome until authoritative access checks pass.
 */
export function PreHomeWorkspaceFlow({
  adapter,
  initialInvitationToken = null,
  initialVerifyToken = null,
  initialResetToken = null,
  initialDeepLink = null,
  platformLabel = 'Creative Work OS',
  footerSlot,
}: PreHomeWorkspaceFlowProps) {
  const [bootstrap, setBootstrap] = useState<PreHomeBootstrapState | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const [authMode, setAuthMode] = useState<'sign_in' | 'sign_up'>('sign_in');
  const [subView, setSubView] = useState<LocalSubView>(() => {
    if (initialResetToken) return 'reset_password';
    if (initialVerifyToken) return 'verification_pending';
    if (initialInvitationToken) return 'invitation_review';
    return 'auth_entry';
  });

  // Preserve intended deep link & invitation context across auth transitions (Phase 01 §5, §21)
  const [preservedInviteToken, setPreservedInviteToken] = useState<string | null>(
    initialInvitationToken,
  );
  const inviteCompletedRef = useRef(false);
  const preservedInviteRef = useRef<string | null>(initialInvitationToken);
  preservedInviteRef.current = preservedInviteToken;
  const [preservedDeepLink] = useState<string | null>(sanitizeProtectedDeepLink(initialDeepLink));

  // Form states (sensitive passwords cleared on exit/success; never persisted to web storage)
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [tosAccepted, setTosAccepted] = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const [pendingVerifyEmail, setPendingVerifyEmail] = useState('');
  const [verifyTokenInput, setVerifyTokenInput] = useState(initialVerifyToken ?? '');
  const [resetTokenInput, setResetTokenInput] = useState(initialResetToken ?? '');
  const [newPasswordInput, setNewPasswordInput] = useState('');

  // Create Organisation single-field state + idempotency retry key
  const [orgNameInput, setOrgNameInput] = useState('');
  const [orgIdempotencyKey, setOrgIdempotencyKey] = useState<string>(generateIdempotencyKey);

  // Invitation preview state
  const [invitePreview, setInvitePreview] = useState<PreHomeInvitationPreview | null>(null);

  // Contextual status/error banners
  const [statusMessage, setStatusMessage] = useState<{
    readonly tone: 'neutral' | 'info' | 'warning' | 'danger';
    readonly title: string;
    readonly description?: string;
  } | null>(null);
  const [verificationExpired, setVerificationExpired] = useState(false);

  const applyBootstrapUpdate = useCallback(
    async (next: PreHomeBootstrapState) => {
      setBootstrap(next);
      const currentInvite = inviteCompletedRef.current ? null : preservedInviteRef.current;
      const effectiveInviteToken = inviteCompletedRef.current
        ? null
        : (currentInvite ?? next.pendingInvitationToken);

      if (!inviteCompletedRef.current && next.pendingInvitationToken && !currentInvite) {
        setPreservedInviteToken(next.pendingInvitationToken);
      }

      if (initialVerifyToken && !next.emailVerified) {
        setSubView('verification_pending');
      } else if (next.routeDestination === 'email_verification_required') {
        setPendingVerifyEmail(next.canonicalEmail ?? '');
        setSubView('verification_pending');
      } else if (
        !inviteCompletedRef.current &&
        (next.routeDestination === 'invitation_accept' ||
          (effectiveInviteToken && next.authenticated && next.emailVerified))
      ) {
        if (effectiveInviteToken) {
          const prev = await adapter.previewInvitation(effectiveInviteToken);
          setInvitePreview(prev);
        }
        setSubView('invitation_review');
      } else if (!next.isOffline && next.noticeMessage && !next.authenticated) {
        setStatusMessage({
          tone: 'warning',
          title: 'Sign-in update',
          description: next.noticeMessage,
        });
      }
    },
    [adapter, initialVerifyToken],
  );

  const loadBootstrap = useCallback(async () => {
    setLoading(true);
    try {
      const next = await adapter.getBootstrapState();
      await applyBootstrapUpdate(next);
    } catch (err) {
      setStatusMessage({
        tone: 'danger',
        title: 'Unable to check workspace status',
        description: err instanceof Error ? err.message : 'Please try again when online.',
      });
    } finally {
      setLoading(false);
    }
  }, [adapter, applyBootstrapUpdate]);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    if (!adapter.subscribeBootstrapUpdates) {
      return undefined;
    }
    return adapter.subscribeBootstrapUpdates((update) => {
      setSubmitting(false);
      if (update.errorMessage) {
        setStatusMessage({
          tone: 'danger',
          title: 'Authentication did not complete',
          description: update.errorMessage,
        });
      }
      if (update.bootstrap) {
        setStatusMessage(null);
        void applyBootstrapUpdate(update.bootstrap);
      }
    });
  }, [adapter, applyBootstrapUpdate]);

  useEffect(() => {
    if (!initialInvitationToken || loading) {
      return;
    }
    let cancelled = false;
    void adapter
      .previewInvitation(initialInvitationToken)
      .then((prev) => {
        if (!cancelled) {
          setInvitePreview(prev);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [adapter, initialInvitationToken, loading]);

  const handleEmailAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setStatusMessage(null);

    const trimmedEmail = emailInput.trim();
    if (!trimmedEmail || !isValidEmailFormat(trimmedEmail)) {
      setStatusMessage({
        tone: 'danger',
        title: 'Enter a valid email address',
      });
      return;
    }
    if (!passwordInput || (authMode === 'sign_up' && passwordInput.length < 8)) {
      setStatusMessage({
        tone: 'danger',
        title:
          authMode === 'sign_up'
            ? 'Password must be at least 8 characters'
            : 'Enter your password to sign in',
      });
      return;
    }
    if (authMode === 'sign_up' && !tosAccepted) {
      setStatusMessage({
        tone: 'danger',
        title: 'Terms & Privacy acknowledgement required',
        description: 'Accept the Terms of Service and acknowledge the Privacy Policy to create an account.',
      });
      return;
    }

    setSubmitting(true);
    try {
      if (authMode === 'sign_in') {
        const next = await adapter.signInWithEmail({
          email: trimmedEmail,
          password: passwordInput,
        });
        setPasswordInput('');
        setBootstrap(next);
        if (next.routeDestination === 'email_verification_required') {
          setPendingVerifyEmail(next.canonicalEmail ?? trimmedEmail);
          setSubView('verification_pending');
        } else if (preservedInviteToken && next.emailVerified) {
          const prev = await adapter.previewInvitation(preservedInviteToken);
          setInvitePreview(prev);
          setSubView('invitation_review');
        }
      } else {
        const res = await adapter.signUpWithEmail({
          email: trimmedEmail,
          password: passwordInput,
          tosAccepted: true,
          privacyAcknowledged: true,
          marketingOptIn,
        });
        setPasswordInput('');
        setPendingVerifyEmail(res.email);
        setStatusMessage({
          tone: 'info',
          title: 'Verification required',
          description: res.message,
        });
        setSubView('verification_pending');
        await loadBootstrap();
      }
    } catch (err) {
      setStatusMessage({
        tone: 'danger',
        title: authMode === 'sign_in' ? 'Sign-in unsuccessful' : 'Sign-up unsuccessful',
        description:
          err instanceof Error
            ? err.message
            : 'Unable to complete authentication. Check your input and try again.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleProviderStart = async (provider: 'google' | 'microsoft') => {
    if (submitting) return;
    setStatusMessage(null);
    setSubmitting(true);
    try {
      const res = await adapter.startProviderAuth({
        provider,
        mode: authMode,
        deepLink: preservedDeepLink,
        invitationToken: preservedInviteToken,
      });
      if (!res.started && res.message) {
        setStatusMessage({
          tone: 'warning',
          title: 'Authentication cancelled',
          description: res.message,
        });
      }
    } catch (err) {
      setStatusMessage({
        tone: 'info',
        title: provider === 'google' ? 'Google authentication' : 'Microsoft authentication',
        description:
          err instanceof Error
            ? err.message
            : 'Unable to start provider authentication right now.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyTokenSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || !verifyTokenInput.trim()) return;
    setSubmitting(true);
    setStatusMessage(null);
    setVerificationExpired(false);
    try {
      const res = await adapter.verifyEmailToken(verifyTokenInput.trim());
      setBootstrap(res.bootstrap);
      setVerifyTokenInput('');
      setStatusMessage({
        tone: 'info',
        title: 'Email verified',
        description: 'Your canonical email identity is verified.',
      });
      if (preservedInviteToken) {
        const prev = await adapter.previewInvitation(preservedInviteToken);
        setInvitePreview(prev);
        setSubView('invitation_review');
      } else if (!res.bootstrap.activeMembership) {
        setSubView('auth_entry');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Verification link is invalid or expired.';
      setVerificationExpired(msg.toLowerCase().includes('expired'));
      setStatusMessage({
        tone: 'danger',
        title: 'Email verification issue',
        description: msg,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendVerification = async () => {
    if (submitting) return;
    setSubmitting(true);
    setStatusMessage(null);
    try {
      const res = await adapter.resendVerification(pendingVerifyEmail || emailInput || undefined);
      setVerificationExpired(false);
      setStatusMessage({
        tone: 'info',
        title: 'Verification email sent',
        description: res.message,
      });
    } catch (err) {
      setStatusMessage({
        tone: 'danger',
        title: 'Unable to resend verification',
        description: err instanceof Error ? err.message : 'Please try again when online.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleForgotPasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = emailInput.trim();
    if (!trimmed || !isValidEmailFormat(trimmed)) {
      setStatusMessage({ tone: 'danger', title: 'Enter a valid email address' });
      return;
    }
    setSubmitting(true);
    setStatusMessage(null);
    try {
      const res = await adapter.requestPasswordReset(trimmed);
      setStatusMessage({
        tone: 'info',
        title: 'Recovery instructions sent',
        description: res.message,
      });
    } catch (err) {
      setStatusMessage({
        tone: 'danger',
        title: 'Unable to request password recovery',
        description: err instanceof Error ? err.message : 'Please retry when connected.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmResetSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!resetTokenInput.trim() || newPasswordInput.length < 8) {
      setStatusMessage({
        tone: 'danger',
        title: 'Valid recovery link and minimum 8-character password required',
      });
      return;
    }
    setSubmitting(true);
    setStatusMessage(null);
    try {
      const res = await adapter.confirmPasswordReset({
        token: resetTokenInput.trim(),
        newPassword: newPasswordInput,
      });
      setNewPasswordInput('');
      setResetTokenInput('');
      setStatusMessage({
        tone: 'info',
        title: 'Password updated',
        description: res.message,
      });
      setAuthMode('sign_in');
      setSubView('email_form');
    } catch (err) {
      setStatusMessage({
        tone: 'danger',
        title: 'Reset link invalid or expired',
        description:
          err instanceof Error
            ? err.message
            : 'Request a fresh password recovery email and return to Sign in.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateOrgSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = orgNameInput.trim();
    if (!trimmed) {
      setStatusMessage({
        tone: 'danger',
        title: 'Organisation name is required',
      });
      return;
    }
    setSubmitting(true);
    setStatusMessage(null);
    try {
      const next = await adapter.createOrganisation({
        displayName: trimmed,
        idempotencyKey: orgIdempotencyKey,
      });
      setBootstrap(next);
      setOrgNameInput('');
      setOrgIdempotencyKey(generateIdempotencyKey());
    } catch (err) {
      // Preserve entered name & idempotency key on network timeout or recoverable error (Phase 01 §15)
      setStatusMessage({
        tone: 'danger',
        title: 'Could not create Organisation',
        description: err instanceof Error ? err.message : 'Check connectivity and retry safely.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAcceptInvitation = async (params: { readonly invitationId?: string; readonly token?: string }) => {
    if (submitting) return;
    setSubmitting(true);
    setStatusMessage(null);
    try {
      const next = await adapter.acceptInvitation(params);
      inviteCompletedRef.current = true;
      setPreservedInviteToken(null);
      setInvitePreview(null);
      setSubView('auth_entry');
      setBootstrap(next);
    } catch (err) {
      setStatusMessage({
        tone: 'danger',
        title: 'Unable to accept invitation',
        description: err instanceof Error ? err.message : 'Please check your account state and retry.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignOut = async () => {
    if (submitting) return;
    setSubmitting(true);
    setStatusMessage(null);
    try {
      const next = await adapter.signOut();
      setPasswordInput('');
      setBootstrap(next);
      if (preservedInviteToken) {
        const prev = await adapter.previewInvitation(preservedInviteToken);
        setInvitePreview(prev);
        setSubView('invitation_review');
      } else {
        setSubView('auth_entry');
      }
    } finally {
      setSubmitting(false);
    }
  };

  // --- Post-Auth Authorized Workspace Destinations ---
  if (!loading && bootstrap?.authenticated && bootstrap.emailVerified) {
    if (
      (subView !== 'invitation_review' || !preservedInviteToken) &&
      (bootstrap.routeDestination === 'organisation_home' ||
        bootstrap.routeDestination === 'deep_link_target' ||
        bootstrap.routeDestination === 'deep_link_unavailable')
    ) {
      const mem = bootstrap.activeMembership;
      if (mem) {
        return (
          <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
            {bootstrap.routeDestination === 'deep_link_unavailable' ||
            bootstrap.routeDestination === 'deep_link_target' ? (
              <div style={{ padding: 'var(--cwos-space-3) var(--cwos-space-4)', background: 'var(--cwos-bg-subtle)' }}>
                <ContextualState
                  tone={bootstrap.routeDestination === 'deep_link_target' ? 'info' : 'warning'}
                  title={
                    bootstrap.routeDestination === 'deep_link_target'
                      ? `Restored destination: ${bootstrap.routePath}`
                      : 'Destination unavailable'
                  }
                  description={
                    bootstrap.noticeMessage ??
                    (bootstrap.routeDestination === 'deep_link_target'
                      ? 'Authorisation revalidated for this destination.'
                      : 'The link target was deleted, moved, or is outside your current access.')
                  }
                />
              </div>
            ) : null}
            <PostAuthWorkspaceContainer
              orgId={mem.orgId}
              organisationName={mem.orgDisplayName}
              userDisplayName={bootstrap.displayName || bootstrap.canonicalEmail || 'Member'}
              {...(bootstrap.canonicalEmail ? { userEmailFallback: bootstrap.canonicalEmail } : {})}
              userRole={mem.role}
              orgLifecycle={mem.orgLifecycle}
              isOffline={bootstrap.isOffline}
              localStoreLocked={bootstrap.localStoreLocked}
              readOnlyRestricted={bootstrap.readOnlyRestricted}
              routeDestination={bootstrap.routeDestination}
              routePath={bootstrap.routePath}
              {...(adapter.people ? { people: adapter.people } : {})}
              onSignOut={() => void handleSignOut()}
              onOrganisationLeft={() => void loadBootstrap()}
            />
          </div>
        );
      }
    }

    if (bootstrap.routeDestination === 'org_pending_deletion_primary_owner') {
      return renderCardShell(
        platformLabel,
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}>
          <ContextualState
            tone="warning"
            title="Organisation pending permanent deletion"
            description={
              bootstrap.noticeMessage ??
              'Workspace access is paused during the 30-day pending deletion window. Only Primary Owner recovery and export routes remain permitted.'
            }
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
            <Button variant="secondary" onClick={() => void handleSignOut()} disabled={submitting}>
              Sign out
            </Button>
          </div>
        </div>,
        footerSlot,
      );
    }

    if (bootstrap.routeDestination === 'org_pending_deletion_unavailable') {
      return renderCardShell(
        platformLabel,
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}>
          <ContextualState
            tone="warning"
            title="Organisation unavailable"
            description="This Organisation is pending deletion and workspace entry is paused."
          />
          <Button variant="secondary" onClick={() => void handleSignOut()} disabled={submitting}>
            Sign out
          </Button>
        </div>,
        footerSlot,
      );
    }

    // Verified account WITHOUT an active Organisation (unless currently viewing Create Org or Invitation link)
    if (!bootstrap.activeMembership && subView !== 'create_organisation' && subView !== 'invitation_review') {
      return renderCardShell(
        platformLabel,
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>
              Set up your workspace
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-secondary)' }}>
              Signed in as {bootstrap.canonicalEmail}
            </p>
          </div>

          {bootstrap.noticeMessage ? (
            <ContextualState tone="info" title={bootstrap.noticeMessage} />
          ) : null}

          {bootstrap.isOffline ? (
            <ContextualState
              tone="warning"
              title="Offline"
              description="Connect to the internet to create an Organisation or accept an invitation."
            />
          ) : null}

          <StatusBanner status={statusMessage} />

          {bootstrap.pendingInvitations.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <strong style={{ fontSize: 'var(--cwos-text-sm)' }}>Pending invitations</strong>
              {bootstrap.pendingInvitations.map((inv) => (
                <div
                  key={inv.invitationId}
                  style={{
                    border: '1px solid var(--cwos-border-subtle)',
                    borderRadius: 'var(--cwos-radius-md)',
                    padding: 'var(--cwos-space-3)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '12px',
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 'var(--cwos-text-sm)' }}>
                      {inv.organisationName}
                    </div>
                    <div style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                      Invited as Member ({inv.invitedEmail})
                    </div>
                  </div>
                  <Button
                    size="sm"
                    disabled={submitting || bootstrap.isOffline}
                    onClick={() => void handleAcceptInvitation({ invitationId: inv.invitationId })}
                  >
                    Accept Invitation
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <p style={{ margin: 0, fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-secondary)' }}>
              You do not currently belong to an active Organisation.
            </p>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
            <Button
              variant="primary"
              disabled={submitting || bootstrap.isOffline}
              onClick={() => {
                setStatusMessage(null);
                setSubView('create_organisation');
              }}
            >
              Create Organisation
            </Button>
            <Button variant="quiet" disabled={submitting} onClick={() => void handleSignOut()}>
              Sign out
            </Button>
          </div>
        </div>,
        footerSlot,
      );
    }

    if (subView === 'create_organisation') {
      return renderCardShell(
        platformLabel,
        <form
          onSubmit={handleCreateOrgSubmit}
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>
              Create Organisation
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-secondary)' }}>
              30-day full trial. No payment card required.
            </p>
          </div>

          <StatusBanner status={statusMessage} />

          <TextField
            label="Organisation name"
            placeholder="Studio, practice, company or team name"
            value={orgNameInput}
            onChange={(e) => {
              setOrgNameInput(e.target.value);
              // Keep idempotency key stable on identical name retries; rotate only if user types new name
              if (e.target.value.trim() !== orgNameInput.trim()) {
                setOrgIdempotencyKey(generateIdempotencyKey());
              }
            }}
            required
            disabled={submitting}
          />

          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
            <Button type="submit" disabled={submitting || Boolean(bootstrap.isOffline)}>
              {submitting ? 'Creating…' : 'Create Organisation'}
            </Button>
            <Button
              type="button"
              variant="quiet"
              disabled={submitting}
              onClick={() => {
                setStatusMessage(null);
                setSubView('auth_entry');
              }}
            >
              Back
            </Button>
          </div>
        </form>,
        footerSlot,
      );
    }
  }

  // --- Email Verification Required View ---
  if (!loading && (subView === 'verification_pending' || bootstrap?.routeDestination === 'email_verification_required')) {
    return renderCardShell(
      platformLabel,
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>
            Verify your email
          </h2>
          <p style={{ margin: '4px 0 0', fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-secondary)' }}>
            {pendingVerifyEmail || bootstrap?.canonicalEmail
              ? `Verification is required for ${pendingVerifyEmail || bootstrap?.canonicalEmail} before creating or joining an Organisation.`
              : 'Verify your canonical email address before creating or joining an Organisation.'}
          </p>
        </div>

        <StatusBanner status={statusMessage} />

        <form
          onSubmit={handleVerifyTokenSubmit}
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-3)' }}
        >
          <TextField
            label="Verification token or code"
            placeholder="Paste verification link token"
            value={verifyTokenInput}
            onChange={(e) => setVerifyTokenInput(e.target.value)}
            disabled={submitting}
          />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            <Button type="submit" disabled={submitting || !verifyTokenInput.trim()}>
              Verify Email
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={submitting}
              onClick={() => void loadBootstrap()}
            >
              I&apos;ve verified my email
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={submitting}
              onClick={() => void handleResendVerification()}
            >
              {verificationExpired ? 'Send fresh verification link' : 'Resend verification'}
            </Button>
          </div>
        </form>

        <div>
          <Button
            variant="quiet"
            disabled={submitting}
            onClick={() => {
              setStatusMessage(null);
              if (bootstrap?.authenticated) {
                void handleSignOut();
              } else {
                setSubView('auth_entry');
              }
            }}
          >
            Return to Sign in
          </Button>
        </div>
      </div>,
      footerSlot,
    );
  }

  // --- Invitation Review (Signed out, Mismatch, Unavailable, Conflict, or Verified Match) ---
  if (!loading && subView === 'invitation_review' && preservedInviteToken) {
    return renderCardShell(
      platformLabel,
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}>
        <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>
          Organisation Invitation
        </h2>

        <StatusBanner status={statusMessage} />

        {invitePreview ? (
          invitePreview.state === 'ready' ? (
            <>
              <ContextualState
                tone="info"
                title={invitePreview.organisationName ?? 'Invitation ready'}
                description={`Invited identity: ${invitePreview.verifiedTargetEmail}. Joining grants ordinary Member status with zero automatic Project or storage rights.`}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                <Button
                  disabled={submitting || Boolean(bootstrap?.isOffline)}
                  onClick={() =>
                    void handleAcceptInvitation({
                      token: preservedInviteToken,
                      ...(invitePreview.invitationId ? { invitationId: invitePreview.invitationId } : {}),
                    })
                  }
                >
                  {submitting ? 'Joining…' : 'Accept Invitation'}
                </Button>
                <Button variant="quiet" disabled={submitting} onClick={() => void handleSignOut()}>
                  Sign out
                </Button>
              </div>
            </>
          ) : invitePreview.state === 'requires_auth' ? (
            <>
              <ContextualState
                tone="info"
                title="Sign in or sign up to review this invitation"
                description={invitePreview.message}
              />
              <div style={{ display: 'flex', gap: '8px' }}>
                <Button
                  onClick={() => {
                    setAuthMode('sign_in');
                    setSubView('auth_entry');
                  }}
                >
                  Sign in
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setAuthMode('sign_up');
                    setSubView('auth_entry');
                  }}
                >
                  Sign up
                </Button>
              </div>
            </>
          ) : invitePreview.state === 'identity_mismatch' ? (
            <>
              <ContextualState
                tone="warning"
                title="Wrong account signed in"
                description={invitePreview.message}
              />
              <Button variant="secondary" disabled={submitting} onClick={() => void handleSignOut()}>
                Switch account / Sign out
              </Button>
            </>
          ) : invitePreview.state === 'already_member' ? (
            <>
              <ContextualState
                tone="info"
                title={invitePreview.organisationName ?? 'Already an active Member'}
                description={invitePreview.message}
              />
              <Button
                onClick={() => {
                  inviteCompletedRef.current = true;
                  setPreservedInviteToken(null);
                  setSubView('auth_entry');
                  void loadBootstrap();
                }}
              >
                Continue to Home
              </Button>
            </>
          ) : (
            <>
              <ContextualState
                tone={invitePreview.state === 'active_membership_conflict' ? 'warning' : 'neutral'}
                title={
                  invitePreview.state === 'active_membership_conflict'
                    ? 'Active Organisation membership conflict'
                    : 'Invitation unavailable'
                }
                description={invitePreview.message}
              />
              <Button
                variant="secondary"
                onClick={() => {
                  inviteCompletedRef.current = true;
                  setPreservedInviteToken(null);
                  setSubView('auth_entry');
                }}
              >
                {bootstrap?.authenticated ? 'Continue' : 'Return to Sign in'}
              </Button>
            </>
          )
        ) : (
          <ContextualState tone="neutral" title="Checking invitation…" />
        )}
      </div>,
      footerSlot,
    );
  }

  // --- Forgot Password View ---
  if (subView === 'forgot_password') {
    return renderCardShell(
      platformLabel,
      <form
        onSubmit={handleForgotPasswordSubmit}
        style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>
            Reset your password
          </h2>
          <p style={{ margin: '4px 0 0', fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-secondary)' }}>
            Accounts using Google or Microsoft recovery use their provider&apos;s recovery process.
          </p>
        </div>

        <StatusBanner status={statusMessage} />

        <TextField
          label="Email"
          type="email"
          autoComplete="email"
          value={emailInput}
          onChange={(e) => setEmailInput(e.target.value)}
          required
          disabled={submitting}
        />

        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
          <Button type="submit" disabled={submitting}>
            Send recovery email
          </Button>
          <Button
            type="button"
            variant="quiet"
            onClick={() => {
              setStatusMessage(null);
              setSubView('email_form');
            }}
          >
            Back to Sign in
          </Button>
        </div>
      </form>,
      footerSlot,
    );
  }

  // --- Password Reset Confirmation View ---
  if (subView === 'reset_password') {
    return renderCardShell(
      platformLabel,
      <form
        onSubmit={handleConfirmResetSubmit}
        style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}
      >
        <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>
          Set a new password
        </h2>

        <StatusBanner status={statusMessage} />

        <TextField
          label="Reset token"
          value={resetTokenInput}
          onChange={(e) => setResetTokenInput(e.target.value)}
          required
          disabled={submitting}
        />

        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          hint="Minimum 8 characters"
          value={newPasswordInput}
          onChange={(e) => setNewPasswordInput(e.target.value)}
          required
          disabled={submitting}
        />

        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
          <Button type="submit" disabled={submitting}>
            Update password
          </Button>
          <Button
            type="button"
            variant="quiet"
            onClick={() => {
              setStatusMessage(null);
              setSubView('auth_entry');
            }}
          >
            Return to Sign in
          </Button>
        </div>
      </form>,
      footerSlot,
    );
  }

  // --- Primary Pre-Home Entry Screen (Sign in / Sign up: Google · Microsoft · Email) ---
  return renderCardShell(
    platformLabel,
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}>
      {loading ? (
        <p style={{ margin: 0, fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-muted)' }}>
          Checking workspace status…
        </p>
      ) : null}

      {bootstrap?.isOffline ? (
        <ContextualState
          tone="warning"
          title="Offline"
          description={
            bootstrap.noticeMessage ??
            'Connect to the internet to sign in, create an account, verify email, or join an Organisation.'
          }
        />
      ) : null}

      {preservedInviteToken ? (
        <ContextualState
          tone="info"
          title="Invitation context preserved"
          description="Sign in or sign up with your invited email address to review and accept the invitation."
        />
      ) : preservedDeepLink ? (
        <ContextualState
          tone="info"
          title="Destination preserved"
          description="Your link will open after authentication and permission verification."
        />
      ) : null}

      <div role="tablist" aria-label="Authentication mode" style={{ display: 'flex', gap: '8px' }}>
        <Button
          role="tab"
          aria-selected={authMode === 'sign_in'}
          variant={authMode === 'sign_in' ? 'primary' : 'secondary'}
          onClick={() => {
            setAuthMode('sign_in');
            setStatusMessage(null);
          }}
        >
          Sign in
        </Button>
        <Button
          role="tab"
          aria-selected={authMode === 'sign_up'}
          variant={authMode === 'sign_up' ? 'primary' : 'secondary'}
          onClick={() => {
            setAuthMode('sign_up');
            setStatusMessage(null);
          }}
        >
          Sign up
        </Button>
      </div>

      <StatusBanner status={statusMessage} />

      {subView === 'email_form' ? (
        <form
          onSubmit={handleEmailAuthSubmit}
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-3)' }}
        >
          <TextField
            label="Email"
            type="email"
            autoComplete="email"
            placeholder="name@studio.com"
            value={emailInput}
            onChange={(e) => setEmailInput(e.target.value)}
            required
            disabled={submitting}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <TextField
              label="Password"
              type={showPassword ? 'text' : 'password'}
              autoComplete={authMode === 'sign_in' ? 'current-password' : 'new-password'}
              {...(authMode === 'sign_up' ? { hint: 'Minimum 8 characters' } : {})}
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              required
              disabled={submitting}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <Button
                type="button"
                size="sm"
                variant="quiet"
                onClick={() => setShowPassword((v) => !v)}
              >
                {showPassword ? 'Hide password' : 'Show password'}
              </Button>
              {authMode === 'sign_in' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="quiet"
                  onClick={() => {
                    setStatusMessage(null);
                    setSubView('forgot_password');
                  }}
                >
                  Forgot password
                </Button>
              ) : null}
            </div>
          </div>

          {authMode === 'sign_up' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '4px' }}>
              <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: 'var(--cwos-text-xs)' }}>
                <input
                  type="checkbox"
                  checked={tosAccepted}
                  onChange={(e) => setTosAccepted(e.target.checked)}
                />
                <span>I accept the Terms of Service and acknowledge the Privacy Policy.</span>
              </label>
              <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-secondary)' }}>
                <input
                  type="checkbox"
                  checked={marketingOptIn}
                  onChange={(e) => setMarketingOptIn(e.target.checked)}
                />
                <span>Send me optional product news and studio workflow tips (optional).</span>
              </label>
            </div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', paddingTop: '4px' }}>
            <Button type="submit" disabled={submitting || Boolean(bootstrap?.isOffline)}>
              {submitting
                ? 'Please wait…'
                : authMode === 'sign_in'
                  ? 'Sign in'
                  : 'Create account'}
            </Button>
            <Button
              type="button"
              variant="quiet"
              disabled={submitting}
              onClick={() => {
                setStatusMessage(null);
                setSubView('auth_entry');
              }}
            >
              All sign-in options
            </Button>
          </div>
        </form>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <Button
            variant="secondary"
            disabled={submitting || Boolean(bootstrap?.isOffline)}
            onClick={() => void handleProviderStart('google')}
          >
            Continue with Google
          </Button>
          <Button
            variant="secondary"
            disabled={submitting || Boolean(bootstrap?.isOffline)}
            onClick={() => void handleProviderStart('microsoft')}
          >
            Continue with Microsoft
          </Button>
          <Button
            variant="secondary"
            disabled={submitting}
            onClick={() => {
              setStatusMessage(null);
              setSubView('email_form');
            }}
          >
            Continue with Email
          </Button>
        </div>
      )}

      <p style={{ margin: 0, fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
        Authentication verifies your identity only. Signing in with Google or Microsoft never
        connects Gmail, Outlook, Google Drive, OneDrive, or external calendars.
      </p>
    </div>,
    footerSlot,
  );
}

function renderCardShell(title: string, children: ReactNode, footerSlot?: ReactNode) {
  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 'var(--cwos-space-6)',
        background: 'var(--cwos-bg-subtle)',
      }}
    >
      <main
        style={{
          width: '100%',
          maxWidth: '460px',
          background: 'var(--cwos-bg-elevated)',
          border: '1px solid var(--cwos-border-subtle)',
          borderRadius: 'var(--cwos-radius-lg)',
          boxShadow: 'var(--cwos-shadow-md)',
          padding: 'var(--cwos-space-6)',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--cwos-space-4)',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <h1 style={{ margin: 0, fontSize: 'var(--cwos-text-xl)', fontWeight: 600 }}>{title}</h1>
          <p style={{ margin: 0, fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-secondary)' }}>
            A local-first workspace for creative work, synchronized across the studio.
          </p>
        </div>
        {children}
        {footerSlot}
      </main>
    </div>
  );
}
