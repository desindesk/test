import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DomainError,
  type OfflineWorkspaceLease,
  resolvePostAuthDestination,
  sanitizeProtectedDeepLink,
} from '@cwos/domain';
import type {
  AuthenticatedSessionSummaryDto,
  CreateOrganisationResponse,
  InvitationPreviewResponse,
  PendingInvitationDto,
} from '@cwos/api-contracts';
import type {
  CompleteDesktopPkceInput,
  DesktopAcceptInvitationInput,
  DesktopAuthBootstrapState,
  DesktopCreateOrganisationInput,
  DesktopEmailSignInInput,
  DesktopEmailSignUpInput,
  DesktopPeopleCommandInput,
  StartDesktopPkceInput,
} from '@cwos/desktop-contracts';
import type { LocalDataCoordinator } from '../local-data/coordinator.js';
import type { Auth0PkceCoordinator } from './auth0-pkce.js';
import type { SafeStorageLike } from './key-manager.js';

export interface DesktopAuthApiTransport {
  signUpEmail(input: DesktopEmailSignUpInput): Promise<{
    readonly verificationRequired: true;
    readonly email: string;
    readonly message: string;
    readonly sessionToken: string | null;
  }>;
  signInEmail(input: DesktopEmailSignInInput & { readonly deviceId: string }): Promise<{
    readonly sessionToken: string;
    readonly summary: AuthenticatedSessionSummaryDto;
  }>;
  exchangeProvider(params: {
    readonly provider: 'google' | 'microsoft';
    readonly authorizationCode: string;
    readonly redirectUri: string;
    readonly codeVerifier: string;
    readonly nonce: string;
    readonly mode: 'sign_in' | 'sign_up' | 'reauth';
    readonly deviceId: string;
    readonly tosAccepted?: boolean;
    readonly privacyAcknowledged?: boolean;
  }): Promise<{
    readonly sessionToken: string;
    readonly summary: AuthenticatedSessionSummaryDto;
  }>;
  getSession(sessionToken: string): Promise<AuthenticatedSessionSummaryDto>;
  resendVerification(sessionToken: string | null, email?: string): Promise<{ readonly sent: true; readonly message: string }>;
  verifyEmailToken(token: string): Promise<{ readonly verified: true }>;
  forgotPassword(email: string): Promise<{ readonly acknowledged: true; readonly message: string }>;
  resetPassword(token: string, newPassword: string): Promise<{ readonly reset: true; readonly message: string }>;
  createOrganisation(
    sessionToken: string,
    input: DesktopCreateOrganisationInput,
  ): Promise<CreateOrganisationResponse>;
  listPendingInvitations(sessionToken: string): Promise<readonly PendingInvitationDto[]>;
  previewInvitation(
    sessionToken: string | null,
    token: string,
  ): Promise<InvitationPreviewResponse>;
  acceptInvitation(
    sessionToken: string,
    input: DesktopAcceptInvitationInput,
  ): Promise<{ readonly accepted: boolean }>;
  resolveRouting(
    sessionToken: string,
    params: { readonly deepLink?: string | null; readonly invitationToken?: string | null },
  ): Promise<ReturnType<typeof resolvePostAuthDestination>>;
  signOut(sessionToken: string): Promise<void>;
  renewOfflineLease(sessionToken: string, deviceId: string): Promise<OfflineWorkspaceLease>;
  rawRequest?(
    route: string,
    options: { readonly method?: string; readonly body?: unknown; readonly sessionToken?: string | null },
  ): Promise<unknown>;
}

export class HttpDesktopAuthTransport implements DesktopAuthApiTransport {
  constructor(private readonly apiBaseUrl: string) {}

  private async requestJson<T>(
    route: string,
    options: {
      readonly method?: string;
      readonly body?: unknown;
      readonly sessionToken?: string | null;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (options.sessionToken) {
      headers.authorization = `Bearer ${options.sessionToken}`;
    }

    let res: Response;
    try {
      res = await fetch(`${this.apiBaseUrl}${route}`, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Network unreachable while contacting Creative Work OS.',
        503,
      );
    }

    const parsed = (await res.json().catch(() => ({}))) as {
      error?: { code?: DomainError['code']; message?: string; statusCode?: number; details?: Record<string, unknown> };
    };
    if (!res.ok) {
      throw new DomainError(
        parsed.error?.code ?? (res.status === 401 ? 'UNAUTHENTICATED' : 'TRANSIENT_UNAVAILABLE'),
        parsed.error?.message ?? `Request failed (${res.status}).`,
        parsed.error?.statusCode ?? res.status,
        parsed.error?.details,
      );
    }
    return parsed as T;
  }

  public signUpEmail(input: DesktopEmailSignUpInput) {
    return this.requestJson<{
      verificationRequired: true;
      email: string;
      message: string;
      sessionToken: string | null;
    }>('/v1/auth/signup/email', { method: 'POST', body: input });
  }

  public signInEmail(input: DesktopEmailSignInInput & { readonly deviceId: string }) {
    return this.requestJson<{ sessionToken: string; summary: AuthenticatedSessionSummaryDto }>(
      '/v1/auth/login/email',
      { method: 'POST', body: input },
    );
  }

  public exchangeProvider(params: {
    readonly provider: 'google' | 'microsoft';
    readonly authorizationCode: string;
    readonly redirectUri: string;
    readonly codeVerifier: string;
    readonly nonce: string;
    readonly mode: 'sign_in' | 'sign_up' | 'reauth';
    readonly deviceId: string;
    readonly tosAccepted?: boolean;
    readonly privacyAcknowledged?: boolean;
  }) {
    return this.requestJson<{ sessionToken: string; summary: AuthenticatedSessionSummaryDto }>(
      '/v1/auth/provider/exchange',
      { method: 'POST', body: params },
    );
  }

  public getSession(sessionToken: string) {
    return this.requestJson<AuthenticatedSessionSummaryDto>('/v1/auth/session', {
      sessionToken,
    });
  }

  public resendVerification(sessionToken: string | null, email?: string) {
    return this.requestJson<{ sent: true; message: string }>('/v1/auth/verification/resend', {
      method: 'POST',
      sessionToken,
      body: email ? { email } : {},
    });
  }

  public verifyEmailToken(token: string) {
    return this.requestJson<{ verified: true }>('/v1/auth/verification/confirm', {
      method: 'POST',
      body: { token },
    });
  }

  public forgotPassword(email: string) {
    return this.requestJson<{ acknowledged: true; message: string }>('/v1/auth/password/forgot', {
      method: 'POST',
      body: { email },
    });
  }

  public resetPassword(token: string, newPassword: string) {
    return this.requestJson<{ reset: true; message: string }>('/v1/auth/password/reset', {
      method: 'POST',
      body: { token, newPassword },
    });
  }

  public createOrganisation(sessionToken: string, input: DesktopCreateOrganisationInput) {
    return this.requestJson<CreateOrganisationResponse>('/v1/orgs', {
      method: 'POST',
      sessionToken,
      body: input,
    });
  }

  public async listPendingInvitations(sessionToken: string) {
    const res = await this.requestJson<{ invitations: PendingInvitationDto[] }>(
      '/v1/invitations/pending',
      { sessionToken },
    );
    return res.invitations;
  }

  public previewInvitation(sessionToken: string | null, token: string) {
    const qs = new URLSearchParams({ token });
    return this.requestJson<InvitationPreviewResponse>(`/v1/invitations/preview?${qs}`, {
      sessionToken,
    });
  }

  public acceptInvitation(sessionToken: string, input: DesktopAcceptInvitationInput) {
    return this.requestJson<{ accepted: boolean }>('/v1/invitations/accept', {
      method: 'POST',
      sessionToken,
      body: input,
    });
  }

  public resolveRouting(
    sessionToken: string,
    params: { readonly deepLink?: string | null; readonly invitationToken?: string | null },
  ) {
    return this.requestJson<ReturnType<typeof resolvePostAuthDestination>>(
      '/v1/auth/routing/resolve',
      { method: 'POST', sessionToken, body: params },
    );
  }

  public async signOut(sessionToken: string) {
    await this.requestJson('/v1/auth/sign-out', { method: 'POST', sessionToken, body: {} });
  }

  public renewOfflineLease(sessionToken: string, deviceId: string) {
    return this.requestJson<OfflineWorkspaceLease>('/v1/sync/lease/renew', {
      method: 'POST',
      sessionToken,
      body: { deviceId },
    });
  }

  public rawRequest(
    route: string,
    options: { readonly method?: string; readonly body?: unknown; readonly sessionToken?: string | null },
  ) {
    return this.requestJson<unknown>(route, options);
  }
}

export interface DesktopAuthCoordinatorDeps {
  readonly userDataDir: string;
  readonly localData: LocalDataCoordinator;
  readonly pkce: Auth0PkceCoordinator;
  readonly transport: DesktopAuthApiTransport;
  readonly safeStorage?: SafeStorageLike;
  readonly getOfflineState: () => boolean;
  readonly openSystemBrowser?: (authorizeUrl: string) => Promise<void>;
  readonly getAuth0ClientConfig?: () => {
    readonly domain: string;
    readonly issuerBaseUrl?: string;
    readonly clientId: string;
    readonly audience: string;
    readonly redirectUri: string;
  } | null;
}

interface SealedDesktopSessionRecord {
  readonly sessionToken: string;
  readonly summary: AuthenticatedSessionSummaryDto;
  readonly deviceId: string;
}

/**
 * Main-process Desktop Authentication & Session Coordinator (Phase 01 §§23, 25–26, Tech §40.2):
 * - Keeps tokens, code verifiers, and credentials strictly in main-process memory and OS `safeStorage`.
 * - Enforces online connectivity for signup, email verification, Org creation, and invitation acceptance.
 * - Unlocks/locks account-isolated encrypted SQLite and enforces 14-day SEC-OFF-01 offline leases.
 * - Clears keys/tokens and locks local workspace caches immediately on sign-out or session revocation.
 */
export class DesktopAuthCoordinator {
  private sessionToken: string | null = null;
  private cachedSummary: AuthenticatedSessionSummaryDto | null = null;
  private pendingDeepLink: string | null = null;
  private pendingInvitationToken: string | null = null;
  private readonly deviceId: string;
  private readonly sealedSessionPath: string;

  constructor(private readonly deps: DesktopAuthCoordinatorDeps) {
    this.sealedSessionPath = path.join(deps.userDataDir, 'auth-session.sealed');
    this.deviceId = this.loadOrCreateDeviceId();
    this.restoreSessionIfPermitted();
  }

  private loadOrCreateDeviceId(): string {
    const devPath = path.join(this.deps.userDataDir, 'device-id.txt');
    try {
      if (existsSync(devPath)) {
        const existing = readFileSync(devPath, 'utf8').trim();
        if (existing.length > 0) {
          return existing;
        }
      }
      mkdirSync(this.deps.userDataDir, { recursive: true });
      const created = randomUUID();
      writeFileSync(devPath, created, 'utf8');
      return created;
    } catch {
      return randomUUID();
    }
  }

  private persistSessionToken(): void {
    if (!this.deps.safeStorage || !this.deps.safeStorage.isEncryptionAvailable()) {
      return;
    }
    if (!this.sessionToken || !this.cachedSummary) {
      try {
        rmSync(this.sealedSessionPath, { force: true });
      } catch {
        // Ignore missing cleanup
      }
      return;
    }
    mkdirSync(path.dirname(this.sealedSessionPath), { recursive: true });
    const record: SealedDesktopSessionRecord = {
      sessionToken: this.sessionToken,
      summary: this.cachedSummary,
      deviceId: this.deviceId,
    };
    const sealed = this.deps.safeStorage.encryptString(JSON.stringify(record));
    writeFileSync(this.sealedSessionPath, sealed, { mode: 0o600 });
  }

  private restoreSessionIfPermitted(): void {
    if (!this.deps.safeStorage || !this.deps.safeStorage.isEncryptionAvailable()) {
      return;
    }
    if (!existsSync(this.sealedSessionPath)) {
      return;
    }
    try {
      const buf = readFileSync(this.sealedSessionPath);
      const parsed = JSON.parse(this.deps.safeStorage.decryptString(buf)) as SealedDesktopSessionRecord;
      this.sessionToken = parsed.sessionToken;
      this.cachedSummary = parsed.summary;
    } catch {
      rmSync(this.sealedSessionPath, { force: true });
    }
  }

  private requireOnline(actionLabel: string): void {
    if (this.deps.getOfflineState()) {
      throw new DomainError(
        'PRECONDITION_FAILED',
        `Offline: connect to the internet to ${actionLabel}.`,
        412,
      );
    }
  }

  public hasTokenInMemory(): boolean {
    return this.sessionToken !== null;
  }

  public getOrgDisplayName(): string | null {
    return this.cachedSummary?.activeMembership?.orgDisplayName ?? null;
  }

  public async setPendingContext(params: {
    readonly deepLink?: string | null;
    readonly invitationToken?: string | null;
  }): Promise<DesktopAuthBootstrapState> {
    if (params.deepLink !== undefined) {
      this.pendingDeepLink = sanitizeProtectedDeepLink(params.deepLink);
    }
    if (params.invitationToken !== undefined) {
      this.pendingInvitationToken = params.invitationToken?.trim() || null;
    }
    return this.getAuthBootstrapState();
  }

  private async syncLocalStoreToSession(
    summary: AuthenticatedSessionSummaryDto,
    isOnline: boolean,
  ): Promise<void> {
    const mem = summary.activeMembership;
    if (!summary.emailVerified || !mem || mem.orgLifecycle === 'deleted' || mem.orgLifecycle === 'pending_deletion') {
      if (this.deps.localData.isUnlocked) {
        this.deps.localData.lockAccountStore('workspace_inactive');
      }
      return;
    }

    await this.deps.localData.unlockForAccount({
      accountId: summary.accountId,
      orgId: mem.orgId,
      membershipId: mem.membershipId,
      activationGeneration: mem.activationGeneration,
      deviceId: this.deviceId,
    });

    if (isOnline && this.sessionToken) {
      try {
        const lease = await this.deps.transport.renewOfflineLease(this.sessionToken, this.deviceId);
        await this.deps.localData.storeOfflineLease(lease);
      } catch {
        // Non-fatal if lease refresh temporarily fails; existing valid local lease remains authoritative
      }
    }
  }

  public async getAuthBootstrapState(): Promise<DesktopAuthBootstrapState> {
    const isOffline = this.deps.getOfflineState();

    if (!this.sessionToken) {
      return {
        authenticated: false,
        isOffline,
        localStoreLocked: true,
        offlineLeaseStatus: 'none',
        emailVerified: false,
        canonicalEmail: null,
        displayName: null,
        routeDestination: 'pre_home_entry',
        routePath: '/auth',
        readOnlyRestricted: false,
        noticeMessage: null,
        activeMembership: null,
        pendingInvitations: [],
        pendingDeepLink: this.pendingDeepLink,
        pendingInvitationToken: this.pendingInvitationToken,
      };
    }

    if (!isOffline) {
      try {
        const freshSummary = await this.deps.transport.getSession(this.sessionToken);
        this.cachedSummary = freshSummary;
        this.persistSessionToken();
        await this.syncLocalStoreToSession(freshSummary, true);
      } catch (err) {
        if (err instanceof DomainError && (err.code === 'UNAUTHENTICATED' || err.statusCode === 401)) {
          await this.clearLocalSession('session_revoked_or_expired');
          return this.getAuthBootstrapState();
        }
      }
    } else if (this.cachedSummary && !this.deps.localData.isUnlocked) {
      try {
        await this.syncLocalStoreToSession(this.cachedSummary, false);
      } catch {
        // If safeStorage unavailable, remain locked fail-closed
      }
    }

    const summary = this.cachedSummary;
    if (!summary) {
      await this.clearLocalSession('missing_summary');
      return this.getAuthBootstrapState();
    }

    const leaseEval = this.deps.localData.isUnlocked
      ? await this.deps.localData.evaluateCurrentLease()
      : { status: 'none' as const, locked: true };

    const normalizedLeaseStatus =
      leaseEval.status === 'clock_rollback_requires_revalidation' ||
      leaseEval.status === 'generation_mismatch'
        ? ('revoked' as const)
        : leaseEval.status;

    if (isOffline && summary.activeMembership && leaseEval.locked) {
      // Offline lease expired or revoked -> exit protected workspace safely
      this.deps.localData.lockAccountStore('offline_lease_locked');
      return {
        authenticated: true,
        isOffline: true,
        localStoreLocked: true,
        offlineLeaseStatus: normalizedLeaseStatus,
        emailVerified: summary.emailVerified,
        canonicalEmail: summary.canonicalEmail,
        displayName: summary.displayName,
        routeDestination: 'pre_home_entry',
        routePath: '/auth/reverify-offline',
        readOnlyRestricted: true,
        noticeMessage: 'Offline authorisation expired or was revoked. Connect to the internet to revalidate.',
        activeMembership: null,
        pendingInvitations: [],
        pendingDeepLink: this.pendingDeepLink,
        pendingInvitationToken: this.pendingInvitationToken,
      };
    }

    let pendingInvitations: PendingInvitationDto[] = [];
    let routing: ReturnType<typeof resolvePostAuthDestination>;

    if (!isOffline && this.sessionToken) {
      routing = await this.deps.transport.resolveRouting(this.sessionToken, {
        deepLink: this.pendingDeepLink,
        invitationToken: this.pendingInvitationToken,
      });
      if (summary.emailVerified && !summary.activeMembership) {
        pendingInvitations = [...(await this.deps.transport.listPendingInvitations(this.sessionToken))];
      }
    } else {
      routing = resolvePostAuthDestination({
        authenticated: true,
        emailVerified: summary.emailVerified,
        activeMembership: summary.activeMembership
          ? {
              orgId: summary.activeMembership.orgId,
              membershipId: summary.activeMembership.membershipId,
              role: summary.activeMembership.role,
              isPrimaryOwner: summary.activeMembership.isPrimaryOwner,
              orgLifecycle: summary.activeMembership.orgLifecycle,
            }
          : null,
        hasPendingInvitationTarget: Boolean(this.pendingInvitationToken),
        sanitizedDeepLink: sanitizeProtectedDeepLink(this.pendingDeepLink),
        deepLinkAuthorized: false,
      });
    }

    return {
      authenticated: true,
      isOffline,
      localStoreLocked: !this.deps.localData.isUnlocked,
      offlineLeaseStatus: normalizedLeaseStatus,
      emailVerified: summary.emailVerified,
      canonicalEmail: summary.canonicalEmail,
      displayName: summary.displayName,
      routeDestination: routing.destination,
      routePath: routing.routePath,
      readOnlyRestricted: routing.readOnlyRestricted,
      noticeMessage: routing.noticeMessage,
      activeMembership: summary.activeMembership
        ? {
            orgId: summary.activeMembership.orgId,
            orgDisplayName: summary.activeMembership.orgDisplayName,
            role: summary.activeMembership.role,
            isPrimaryOwner: summary.activeMembership.isPrimaryOwner,
            orgLifecycle: summary.activeMembership.orgLifecycle,
            trialEndsAtIso: summary.activeMembership.trialEndsAtIso,
          }
        : null,
      pendingInvitations: pendingInvitations.map((inv) => ({
        invitationId: inv.invitationId,
        orgId: inv.orgId,
        organisationName: inv.organisationName,
        invitedEmail: inv.invitedEmail,
        expiresAtIso: inv.expiresAtIso,
      })),
      pendingDeepLink: this.pendingDeepLink,
      pendingInvitationToken: this.pendingInvitationToken,
    };
  }

  public async startPkceLogin(input: StartDesktopPkceInput) {
    this.requireOnline('sign in with Google or Microsoft');
    const authCfg = this.deps.getAuth0ClientConfig?.() ?? {
      domain: process.env.AUTH0_DOMAIN?.trim() || '',
      issuerBaseUrl: process.env.AUTH0_ISSUER_BASE_URL?.trim() || undefined,
      clientId: process.env.AUTH0_CLIENT_ID?.trim() || '',
      audience: process.env.AUTH0_AUDIENCE?.trim() || '',
      redirectUri: process.env.CWOS_DESKTOP_REDIRECT_URI?.trim() || 'cwos://auth/callback',
    };

    if (!authCfg.domain || !authCfg.clientId || authCfg.domain === 'example.us.auth0.com') {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Auth0 tenant configuration is required for system-browser sign-in (AUTH-01).',
        503,
      );
    }

    this.pendingDeepLink = sanitizeProtectedDeepLink(input.deepLink) ?? this.pendingDeepLink;
    this.pendingInvitationToken = input.invitationToken ?? this.pendingInvitationToken;

    const pkceReq = this.deps.pkce.createLoginRequest({
      auth0Domain: authCfg.domain,
      ...(authCfg.issuerBaseUrl ? { issuerBaseUrl: authCfg.issuerBaseUrl } : {}),
      clientId: authCfg.clientId,
      audience: authCfg.audience,
      redirectUri: authCfg.redirectUri,
      provider: input.provider,
      mode: input.mode,
      deepLink: this.pendingDeepLink,
      invitationToken: this.pendingInvitationToken,
    });

    if (this.deps.openSystemBrowser) {
      await this.deps.openSystemBrowser(pkceReq.authorizeUrl);
    }

    // Notice: NEVER expose codeVerifier or nonce across IPC!
    return {
      started: true,
      authorizeUrl: pkceReq.authorizeUrl,
      state: pkceReq.state,
    };
  }

  public async completePkceCallback(input: CompleteDesktopPkceInput): Promise<DesktopAuthBootstrapState> {
    this.requireOnline('complete authentication');
    const verified = this.deps.pkce.validateCallback(input.callbackUrl);
    if (!verified.provider) {
      throw new DomainError('VALIDATION_ERROR', 'Missing provider context on PKCE callback.', 400);
    }

    this.pendingDeepLink = verified.deepLink ?? this.pendingDeepLink;
    this.pendingInvitationToken = verified.invitationToken ?? this.pendingInvitationToken;

    const exchanged = await this.deps.transport.exchangeProvider({
      provider: verified.provider,
      authorizationCode: verified.code,
      redirectUri: verified.redirectUri,
      codeVerifier: verified.codeVerifier,
      nonce: verified.nonce,
      mode: verified.mode,
      deviceId: this.deviceId,
      ...(verified.mode === 'sign_up' ? { tosAccepted: true, privacyAcknowledged: true } : {}),
    });

    this.sessionToken = exchanged.sessionToken;
    this.cachedSummary = exchanged.summary;
    this.persistSessionToken();
    await this.syncLocalStoreToSession(exchanged.summary, true);
    return this.getAuthBootstrapState();
  }

  public async signInWithEmail(input: DesktopEmailSignInInput): Promise<DesktopAuthBootstrapState> {
    this.requireOnline('sign in');
    // Plaintext password is NEVER stored in memory, SQLite, or logs
    const res = await this.deps.transport.signInEmail({
      email: input.email,
      password: input.password,
      deviceId: this.deviceId,
    });
    this.sessionToken = res.sessionToken;
    this.cachedSummary = res.summary;
    this.persistSessionToken();
    await this.syncLocalStoreToSession(res.summary, true);
    return this.getAuthBootstrapState();
  }

  public async signUpWithEmail(input: DesktopEmailSignUpInput) {
    this.requireOnline('create an account');
    const res = await this.deps.transport.signUpEmail(input);
    if (res.sessionToken) {
      this.sessionToken = res.sessionToken;
      const summary = await this.deps.transport.getSession(res.sessionToken);
      this.cachedSummary = summary;
      this.persistSessionToken();
    }
    return {
      email: res.email,
      verificationRequired: res.verificationRequired,
      message: res.message,
    };
  }

  public async resendVerificationEmail(email?: string) {
    this.requireOnline('resend verification email');
    return this.deps.transport.resendVerification(this.sessionToken, email);
  }

  public async verifyEmailToken(token: string) {
    this.requireOnline('verify your email');
    await this.deps.transport.verifyEmailToken(token);
    const bootstrap = await this.getAuthBootstrapState();
    return { verified: true, bootstrap };
  }

  public async requestPasswordReset(email: string) {
    this.requireOnline('request password recovery');
    return this.deps.transport.forgotPassword(email);
  }

  public async confirmPasswordReset(token: string, newPassword: string) {
    this.requireOnline('reset your password');
    return this.deps.transport.resetPassword(token, newPassword);
  }

  public async createOrganisation(input: DesktopCreateOrganisationInput): Promise<DesktopAuthBootstrapState> {
    this.requireOnline('create an Organisation');
    if (!this.sessionToken) {
      throw new DomainError('UNAUTHENTICATED', 'Sign in first before creating an Organisation.', 401);
    }
    await this.deps.transport.createOrganisation(this.sessionToken, input);
    return this.getAuthBootstrapState();
  }

  public async previewInvitation(token: string) {
    this.requireOnline('review this invitation');
    this.pendingInvitationToken = token.trim() || null;
    const preview = await this.deps.transport.previewInvitation(this.sessionToken, token);
    return {
      state: preview.state,
      message: preview.message,
      invitationId: preview.invitationId,
      organisationName: preview.organisationName,
      verifiedTargetEmail: preview.verifiedTargetEmail,
    };
  }

  public async acceptInvitation(input: DesktopAcceptInvitationInput): Promise<DesktopAuthBootstrapState> {
    this.requireOnline('accept this invitation');
    if (!this.sessionToken) {
      throw new DomainError('UNAUTHENTICATED', 'Sign in first to accept this invitation.', 401);
    }
    await this.deps.transport.acceptInvitation(this.sessionToken, input);
    this.pendingInvitationToken = null;
    return this.getAuthBootstrapState();
  }

  public async signOut(): Promise<DesktopAuthBootstrapState> {
    const tok = this.sessionToken;
    if (tok && !this.deps.getOfflineState()) {
      try {
        await this.deps.transport.signOut(tok);
      } catch {
        // Still lock & clear local device state even if server unreachable
      }
    }
    await this.clearLocalSession('user_sign_out');
    return this.getAuthBootstrapState();
  }

  private async clearLocalSession(reason: string): Promise<void> {
    this.sessionToken = null;
    this.cachedSummary = null;
    this.pendingDeepLink = null;
    this.pendingInvitationToken = null;
    this.persistSessionToken();
    this.deps.localData.lockAccountStore(reason);
  }

  /**
   * Executes strict schema-validated People & Teams commands (Phase 02):
   * - Serves decrypted `local_people_cache` snapshots when offline inside a valid 14-day lease.
   * - Rejects all authority-changing, Role, Invitation, Offboarding, Leave, and Team-membership writes offline.
   * - Locks local store immediately if membership/lease is revoked or upon Leave Organisation.
   */
  public async executePeopleCommand(input: DesktopPeopleCommandInput): Promise<unknown> {
    if (!this.sessionToken || !this.cachedSummary?.activeMembership) {
      throw new DomainError('UNAUTHENTICATED', 'Active authenticated session required.', 401);
    }
    const isOffline = this.deps.getOfflineState();
    const orgId = input.orgId;
    if (orgId !== this.cachedSummary.activeMembership.orgId) {
      throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Organisation not found.', 404);
    }

    const callApi = async <T>(route: string, method = 'GET', body?: unknown): Promise<T> => {
      if (!this.deps.transport.rawRequest) {
        throw new DomainError('TRANSIENT_UNAVAILABLE', 'People transport unavailable.', 503);
      }
      return (await this.deps.transport.rawRequest(route, {
        method,
        body,
        sessionToken: this.sessionToken,
      })) as T;
    };

    const readCachedOrFetch = async (cacheKey: string, route: string): Promise<unknown> => {
      if (isOffline) {
        const cached = await this.deps.localData.loadPeopleCacheEntry<unknown>(cacheKey, orgId);
        if (cached) {
          return cached;
        }
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Offline: People directory data has not been synced to this device.',
          412,
        );
      }
      const data = await callApi<unknown>(route, 'GET');
      await this.deps.localData.savePeopleCacheEntry(cacheKey, orgId, data).catch(() => undefined);
      return data;
    };

    switch (input.action) {
      case 'list_members': {
        const qs = input.search ? `?search=${encodeURIComponent(input.search)}` : '';
        if (isOffline && input.search) {
          const cached = await this.deps.localData.loadPeopleCacheEntry<{
            members: Array<{ resolvedDisplayName: string; displayName: string; designation: string | null }>;
          }>('members:all', orgId);
          if (!cached) {
            throw new DomainError('PRECONDITION_FAILED', 'Offline: no cached People list available.', 412);
          }
          const q = input.search.trim().toLowerCase();
          return {
            members: cached.members.filter(
              (m) =>
                m.resolvedDisplayName.toLowerCase().includes(q) ||
                m.displayName.toLowerCase().includes(q) ||
                (m.designation?.toLowerCase().includes(q) ?? false),
            ),
          };
        }
        return readCachedOrFetch(
          input.search ? `members:q:${input.search}` : 'members:all',
          `/v1/orgs/${orgId}/members${qs}`,
        );
      }

      case 'get_member':
        return readCachedOrFetch(
          `member:${input.membershipId}`,
          `/v1/orgs/${orgId}/members/${input.membershipId}`,
        );

      case 'list_teams': {
        const params = new URLSearchParams();
        if (input.archived) params.set('archived', 'true');
        if (input.search) params.set('search', input.search);
        const qs = params.toString() ? `?${params.toString()}` : '';
        if (isOffline) {
          const key = input.archived ? 'teams:archived' : 'teams:active';
          const cached = await this.deps.localData.loadPeopleCacheEntry<{
            teams: Array<{ name: string }>;
          }>(key, orgId);
          if (!cached) {
            throw new DomainError('PRECONDITION_FAILED', 'Offline: no cached Teams available.', 412);
          }
          if (!input.search) return cached;
          const q = input.search.trim().toLowerCase();
          return { teams: cached.teams.filter((t) => t.name.toLowerCase().includes(q)) };
        }
        return readCachedOrFetch(
          input.archived ? 'teams:archived' : 'teams:active',
          `/v1/orgs/${orgId}/teams${qs}`,
        );
      }

      case 'get_team':
        return readCachedOrFetch(`team:${input.teamId}`, `/v1/orgs/${orgId}/teams/${input.teamId}`);

      case 'list_notifications':
        if (isOffline) {
          return { unreadCount: 0, notifications: [] };
        }
        return callApi(`/v1/orgs/${orgId}/notifications`, 'GET');

      // --- Online-only writes & privileged management routes ---
      case 'update_member_profile': {
        this.requireOnline('save Member Details changes');
        const res = await callApi(
          `/v1/orgs/${orgId}/members/${input.membershipId}/profile`,
          'PATCH',
          input.patch,
        );
        await this.deps.localData.savePeopleCacheEntry(`member:${input.membershipId}`, orgId, res).catch(() => undefined);
        return res;
      }

      case 'list_manage_members': {
        this.requireOnline('open Manage Members');
        const qs = input.search ? `?search=${encodeURIComponent(input.search)}` : '';
        return callApi(`/v1/orgs/${orgId}/manage/members${qs}`, 'GET');
      }

      case 'list_invitations':
        this.requireOnline('view Organisation invitations');
        return callApi(`/v1/orgs/${orgId}/invitations`, 'GET');

      case 'get_seat_summary':
        this.requireOnline('view active seat summary');
        return callApi(`/v1/orgs/${orgId}/manage/seat-summary`, 'GET');

      case 'list_former_members': {
        this.requireOnline('view Former Members');
        const qs = input.search ? `?search=${encodeURIComponent(input.search)}` : '';
        return callApi(`/v1/orgs/${orgId}/former-members${qs}`, 'GET');
      }

      case 'invite_member':
        this.requireOnline('send an invitation');
        return callApi(`/v1/orgs/${orgId}/invite`, 'POST', { email: input.email });

      case 'resend_invitation':
        this.requireOnline('resend this invitation');
        return callApi(`/v1/orgs/${orgId}/invitations/${input.invitationId}/resend`, 'POST', {});

      case 'cancel_invitation':
        this.requireOnline('cancel this invitation');
        return callApi(`/v1/orgs/${orgId}/invitations/${input.invitationId}/cancel`, 'POST', {});

      case 'change_member_role':
        this.requireOnline('change Organisation role');
        return callApi(`/v1/orgs/${orgId}/members/${input.membershipId}/role`, 'POST', {
          targetRole: input.targetRole,
        });

      case 'preview_offboard':
        this.requireOnline('review removal impact');
        return callApi(`/v1/orgs/${orgId}/members/${input.membershipId}/offboard-preview`, 'GET');

      case 'offboard_member':
        this.requireOnline('remove Member from Organisation');
        return callApi(`/v1/orgs/${orgId}/members/${input.membershipId}/offboard`, 'POST', {
          confirm: true,
        });

      case 'leave_organisation': {
        this.requireOnline('leave the Organisation');
        const res = await callApi(`/v1/orgs/${orgId}/leave`, 'POST', { confirm: true });
        this.deps.localData.lockAccountStore('left_organisation');
        return res;
      }

      case 'create_team':
        this.requireOnline('create a Team');
        return callApi(`/v1/orgs/${orgId}/teams`, 'POST', { name: input.name });

      case 'list_eligible_team_members': {
        this.requireOnline('select Team members');
        const qs = input.search ? `?search=${encodeURIComponent(input.search)}` : '';
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}/eligible-members${qs}`, 'GET');
      }

      case 'rename_team':
        this.requireOnline('rename this Team');
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}`, 'PATCH', {
          name: input.name,
          ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        });

      case 'preview_team_impact':
        this.requireOnline('preview Team impact');
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}/impact-preview`, 'POST', {
          operation: input.operation,
          membershipIds: input.membershipIds,
        });

      case 'add_team_members':
        this.requireOnline('add Team members');
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}/members/add`, 'POST', {
          membershipIds: input.membershipIds,
          confirm: true,
        });

      case 'remove_team_member':
        this.requireOnline('remove Team member');
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}/members/remove`, 'POST', {
          membershipId: input.membershipId,
          confirm: true,
          retainOnProjectIds: input.retainOnProjectIds,
        });

      case 'preview_archive_team':
        this.requireOnline('preview Team archive impact');
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}/archive-preview`, 'GET');

      case 'archive_team':
        this.requireOnline('archive this Team');
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}/archive`, 'POST', { confirm: true });

      case 'restore_team':
        this.requireOnline('restore this Team');
        return callApi(`/v1/orgs/${orgId}/teams/${input.teamId}/restore`, 'POST', {});

      case 'mark_notifications_read':
        this.requireOnline('update notifications');
        return callApi(`/v1/orgs/${orgId}/notifications/read-all`, 'POST', {});
    }
  }
}
