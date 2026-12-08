import {
  DomainError,
  type OfflineWorkspaceLease,
  type OrganisationLifecycle,
  type OrganisationRole,
  type PostAuthDestinationKind,
  resolvePostAuthDestination,
  sanitizeProtectedDeepLink,
} from '@cwos/domain';
import type {
  AuthenticatedSessionSummaryDto,
  CreateOrganisationResponse,
  InvitationPreviewResponse,
  PendingInvitationDto,
} from '@cwos/api-contracts';
import type { CapacitorSqliteStore, MobileSecureKeyStorePort } from './sqlite-store.js';

export const MOBILE_DEEP_LINK_SCHEME = 'cwos';
export const MOBILE_PKCE_REDIRECT_URI = 'cwos://auth/callback';

export interface MobileBootstrapState {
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

export interface MobileAuthBootstrapUpdate {
  readonly bootstrap?: MobileBootstrapState;
  readonly errorMessage?: string;
}

interface MobilePendingPkceState {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly provider: 'google' | 'microsoft';
  readonly mode: 'sign_in' | 'sign_up';
  readonly deepLink: string | null;
  readonly invitationToken: string | null;
  readonly createdAtMs: number;
}

interface MobileSealedSession {
  readonly sessionToken: string;
  readonly summary: AuthenticatedSessionSummaryDto;
  readonly deviceId: string;
  readonly dbKeyReference: string;
}

function toBase64UrlBytes(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function randomBase64Url(byteLen = 32): string {
  const bytes = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(bytes);
  return toBase64UrlBytes(bytes);
}

async function generatePkceS256Challenge(verifier: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  );
  return toBase64UrlBytes(new Uint8Array(digest));
}

export interface MobileAuthCoordinatorDeps {
  readonly apiBaseUrl: string;
  readonly sqliteStore: CapacitorSqliteStore;
  readonly secureKeyStore: MobileSecureKeyStorePort;
  readonly getOfflineState: () => boolean;
  readonly openSystemBrowser: (authorizeUrl: string) => Promise<void>;
  readonly getAuth0Config?: () => {
    readonly domain: string;
    readonly issuerBaseUrl?: string;
    readonly clientId: string;
    readonly audience: string;
    readonly redirectUri?: string;
  } | null;
}

const SESSION_KEY = 'cwos.mobile.session.v1';
const DEVICE_ID_KEY = 'cwos.mobile.deviceId.v1';
const PENDING_PKCE_KEY = 'cwos.mobile.pkcePending.v1';

/**
 * Installed Capacitor Mobile Authentication & Offline Session Coordinator (MOBILE-01, Tech §§14, 36.2):
 * - Stores session tokens & SQLite key references strictly inside iOS Keychain / Android Keystore (`secureKeyStore`).
 * - Executes Auth0 Authorization Code + PKCE in ASWebAuthenticationSession / Chrome Custom Tabs (`openSystemBrowser`),
 *   receiving `cwos://auth/callback` via OS deep-link (`appUrlOpen`) and pushing live UI state transitions.
 * - Unlocks/locks account-isolated Capacitor native SQLite and enforces bounded 14-day SEC-OFF-01 offline leases.
 */
export class MobileAuthCoordinator {
  private session: MobileSealedSession | null = null;
  private deviceId: string | null = null;
  private pendingDeepLink: string | null = null;
  private pendingInvitationToken: string | null = null;
  private readonly listeners = new Set<(update: MobileAuthBootstrapUpdate) => void>();

  constructor(private readonly deps: MobileAuthCoordinatorDeps) {}

  private notifyListeners(update: MobileAuthBootstrapUpdate): void {
    for (const listener of this.listeners) {
      listener(update);
    }
  }

  public subscribeBootstrapUpdates(
    listener: (update: MobileAuthBootstrapUpdate) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async ensureInitialized(): Promise<string> {
    if (!this.deviceId) {
      const storedDeviceId = await this.deps.secureKeyStore.getSecret(DEVICE_ID_KEY);
      if (storedDeviceId && storedDeviceId.trim().length > 0) {
        this.deviceId = storedDeviceId.trim();
      } else {
        const created = globalThis.crypto.randomUUID();
        await this.deps.secureKeyStore.setSecret(DEVICE_ID_KEY, created);
        this.deviceId = created;
      }
    }
    if (!this.session) {
      const rawSession = await this.deps.secureKeyStore.getSecret(SESSION_KEY);
      if (rawSession) {
        try {
          this.session = JSON.parse(rawSession) as MobileSealedSession;
        } catch {
          await this.deps.secureKeyStore.removeSecret(SESSION_KEY);
        }
      }
    }
    return this.deviceId;
  }

  private async persistSession(next: MobileSealedSession | null): Promise<void> {
    this.session = next;
    if (!next) {
      await this.deps.secureKeyStore.removeSecret(SESSION_KEY);
      return;
    }
    await this.deps.secureKeyStore.setSecret(SESSION_KEY, JSON.stringify(next));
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

  private async requestJson<T>(
    route: string,
    options: {
      readonly method?: string;
      readonly body?: unknown;
      readonly token?: string | null;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const token = options.token ?? this.session?.sessionToken;
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }

    let res: Response;
    try {
      res = await fetch(`${this.deps.apiBaseUrl.replace(/\/+$/, '')}${route}`, {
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
      error?: { code?: DomainError['code']; message?: string; statusCode?: number };
    };
    if (!res.ok) {
      throw new DomainError(
        parsed.error?.code ?? (res.status === 401 ? 'UNAUTHENTICATED' : 'TRANSIENT_UNAVAILABLE'),
        parsed.error?.message ?? `Request failed (${res.status}).`,
        parsed.error?.statusCode ?? res.status,
      );
    }
    return parsed as T;
  }

  private async syncSqliteStore(
    summary: AuthenticatedSessionSummaryDto,
    isOnline: boolean,
  ): Promise<void> {
    const mem = summary.activeMembership;
    if (!summary.emailVerified || !mem || mem.orgLifecycle === 'deleted' || mem.orgLifecycle === 'pending_deletion') {
      await this.deps.sqliteStore.lockAccountStore();
      return;
    }
    const keyRef = this.session?.dbKeyReference || `cwos.sqlite.key.${summary.accountId}`;
    await this.deps.sqliteStore.openAccountEncryptedStore({
      accountId: summary.accountId,
      keyReference: keyRef,
    });

    if (isOnline && this.session) {
      try {
        const lease = await this.requestJson<OfflineWorkspaceLease>('/v1/sync/lease/renew', {
          method: 'POST',
          token: this.session.sessionToken,
          body: { deviceId: this.session.deviceId },
        });
        await this.deps.sqliteStore.storeOfflineLease(lease);
      } catch {
        // Retain valid local lease if offline or temporary glitch
      }
    }
  }

  public async getBootstrapState(): Promise<MobileBootstrapState> {
    await this.ensureInitialized();
    const isOffline = this.deps.getOfflineState();

    if (!this.session) {
      await this.deps.sqliteStore.lockAccountStore();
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
        const freshSummary = await this.requestJson<AuthenticatedSessionSummaryDto>('/v1/auth/session', {
          token: this.session.sessionToken,
        });
        await this.persistSession({ ...this.session, summary: freshSummary });
        await this.syncSqliteStore(freshSummary, true);
      } catch (err) {
        if (err instanceof DomainError && (err.code === 'UNAUTHENTICATED' || err.statusCode === 401)) {
          await this.clearSessionAndLock(this.session.summary.accountId);
          return this.getBootstrapState();
        }
      }
    } else if (!this.deps.sqliteStore.isUnlocked) {
      await this.syncSqliteStore(this.session.summary, false);
    }

    const summary = this.session.summary;
    const leaseEval = this.deps.sqliteStore.isUnlocked && summary.activeMembership
      ? await this.deps.sqliteStore.evaluateCurrentLease({
          activeMembershipId: summary.activeMembership.membershipId,
          currentActivationGeneration: summary.activeMembership.activationGeneration,
          isOrgRestricted: summary.activeMembership.orgLifecycle === 'restricted',
        })
      : { status: 'none' as const, mustLockProtectedCache: true };

    const normalizedLeaseStatus =
      leaseEval.status === 'clock_rollback_requires_revalidation' ||
      leaseEval.status === 'generation_mismatch'
        ? ('revoked' as const)
        : leaseEval.status;

    if (isOffline && summary.activeMembership && leaseEval.mustLockProtectedCache) {
      await this.deps.sqliteStore.lockAccountStore();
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

    if (!isOffline) {
      routing = await this.requestJson<ReturnType<typeof resolvePostAuthDestination>>(
        '/v1/auth/routing/resolve',
        {
          method: 'POST',
          token: this.session.sessionToken,
          body: { deepLink: this.pendingDeepLink, invitationToken: this.pendingInvitationToken },
        },
      );
      if (summary.emailVerified && !summary.activeMembership) {
        const invRes = await this.requestJson<{ invitations: PendingInvitationDto[] }>(
          '/v1/invitations/pending',
          { token: this.session.sessionToken },
        );
        pendingInvitations = invRes.invitations;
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
      localStoreLocked: !this.deps.sqliteStore.isUnlocked,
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

  public async startProviderAuth(params: {
    readonly provider: 'google' | 'microsoft';
    readonly mode: 'sign_in' | 'sign_up';
    readonly deepLink?: string | null;
    readonly invitationToken?: string | null;
  }): Promise<{ readonly started: true; readonly authorizeUrl: string; readonly state: string }> {
    this.requireOnline('sign in with Google or Microsoft');
    await this.ensureInitialized();

    const cfg = this.deps.getAuth0Config?.();
    if (!cfg || !cfg.domain || !cfg.clientId || cfg.domain === 'example.us.auth0.com') {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Auth0 tenant configuration is required for mobile provider sign-in (AUTH-01).',
        503,
      );
    }

    const state = randomBase64Url(24);
    const nonce = randomBase64Url(24);
    const codeVerifier = randomBase64Url(48);
    const codeChallenge = await generatePkceS256Challenge(codeVerifier);
    const redirectUri = cfg.redirectUri || MOBILE_PKCE_REDIRECT_URI;
    this.pendingDeepLink = sanitizeProtectedDeepLink(params.deepLink) ?? this.pendingDeepLink;
    this.pendingInvitationToken = params.invitationToken?.trim() || this.pendingInvitationToken;

    const pendingState: MobilePendingPkceState = {
      state,
      nonce,
      codeVerifier,
      redirectUri,
      provider: params.provider,
      mode: params.mode,
      deepLink: this.pendingDeepLink,
      invitationToken: this.pendingInvitationToken,
      createdAtMs: Date.now(),
    };
    await this.deps.secureKeyStore.setSecret(PENDING_PKCE_KEY, JSON.stringify(pendingState));

    const issuerBase = (cfg.issuerBaseUrl?.trim() || `https://${cfg.domain}/`).replace(/\/+$/, '');
    const authorizeUrl = new URL(`${issuerBase}/authorize`);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', cfg.clientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    if (cfg.audience) authorizeUrl.searchParams.set('audience', cfg.audience);
    authorizeUrl.searchParams.set('scope', 'openid profile email offline_access');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('nonce', nonce);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set(
      'connection',
      params.provider === 'google' ? 'google-oauth2' : 'windowslive',
    );
    if (params.mode === 'sign_up') {
      authorizeUrl.searchParams.set('screen_hint', 'signup');
    }

    await this.deps.openSystemBrowser(authorizeUrl.toString());
    return { started: true, authorizeUrl: authorizeUrl.toString(), state };
  }

  public async handleDeepLinkUrl(rawUrl: string): Promise<MobileBootstrapState> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new DomainError('VALIDATION_ERROR', 'Malformed mobile deep-link URL.', 400);
    }
    if (parsed.protocol !== `${MOBILE_DEEP_LINK_SCHEME}:`) {
      throw new DomainError('VALIDATION_ERROR', 'Unsupported mobile URL scheme.', 400);
    }

    if (parsed.hostname.toLowerCase() === 'invite') {
      const token = parsed.searchParams.get('token')?.trim();
      if (token) {
        this.pendingInvitationToken = token;
        const bootstrap = await this.getBootstrapState();
        this.notifyListeners({ bootstrap });
        return bootstrap;
      }
    }

    if (parsed.hostname.toLowerCase() !== 'auth' || parsed.pathname !== '/callback') {
      const candidatePath =
        parsed.hostname.toLowerCase() === 'app'
          ? `${parsed.pathname}${parsed.search}`
          : `/${parsed.hostname}${parsed.pathname}${parsed.search}`;
      const safeDeepLink = sanitizeProtectedDeepLink(candidatePath);
      if (safeDeepLink) {
        this.pendingDeepLink = safeDeepLink;
        const bootstrap = await this.getBootstrapState();
        this.notifyListeners({ bootstrap });
        return bootstrap;
      }
      throw new DomainError('VALIDATION_ERROR', 'Unrecognized mobile deep link.', 400);
    }

    try {
      this.requireOnline('complete authentication');
      const deviceId = await this.ensureInitialized();
      const rawPending = await this.deps.secureKeyStore.getSecret(PENDING_PKCE_KEY);
      await this.deps.secureKeyStore.removeSecret(PENDING_PKCE_KEY);
      if (!rawPending) {
        throw new DomainError('UNAUTHENTICATED', 'No pending mobile sign-in flow.', 401);
      }

      const pending = JSON.parse(rawPending) as MobilePendingPkceState;
      if (Date.now() - pending.createdAtMs > 10 * 60 * 1000) {
        throw new DomainError('UNAUTHENTICATED', 'Mobile sign-in flow expired; retry sign in.', 401);
      }
      const errParam = parsed.searchParams.get('error');
      if (errParam) {
        throw new DomainError(
          'UNAUTHENTICATED',
          errParam === 'access_denied' ? 'Sign-in was cancelled.' : `Authentication error (${errParam}).`,
          401,
        );
      }
      const code = parsed.searchParams.get('code');
      const state = parsed.searchParams.get('state');
      if (!code || !state || state !== pending.state) {
        throw new DomainError('UNAUTHENTICATED', 'Invalid authentication callback state.', 401);
      }

      const exchanged = await this.requestJson<{
        sessionToken: string;
        summary: AuthenticatedSessionSummaryDto;
      }>('/v1/auth/provider/exchange', {
        method: 'POST',
        body: {
          provider: pending.provider,
          authorizationCode: code,
          redirectUri: pending.redirectUri,
          codeVerifier: pending.codeVerifier,
          nonce: pending.nonce,
          mode: pending.mode,
          deviceId,
          ...(pending.mode === 'sign_up' ? { tosAccepted: true, privacyAcknowledged: true } : {}),
        },
      });

      await this.persistSession({
        sessionToken: exchanged.sessionToken,
        summary: exchanged.summary,
        deviceId,
        dbKeyReference: `cwos.sqlite.key.${exchanged.summary.accountId}`,
      });
      await this.syncSqliteStore(exchanged.summary, true);
      const bootstrap = await this.getBootstrapState();
      this.notifyListeners({ bootstrap });
      return bootstrap;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to complete authentication.';
      this.notifyListeners({ errorMessage: msg });
      throw err;
    }
  }

  public async signInWithEmail(params: { readonly email: string; readonly password: string }) {
    this.requireOnline('sign in');
    const deviceId = await this.ensureInitialized();
    const res = await this.requestJson<{
      sessionToken: string;
      summary: AuthenticatedSessionSummaryDto;
    }>('/v1/auth/login/email', {
      method: 'POST',
      body: { email: params.email, password: params.password, deviceId },
    });
    await this.persistSession({
      sessionToken: res.sessionToken,
      summary: res.summary,
      deviceId,
      dbKeyReference: `cwos.sqlite.key.${res.summary.accountId}`,
    });
    await this.syncSqliteStore(res.summary, true);
    return this.getBootstrapState();
  }

  public async createOrganisation(params: { readonly displayName: string; readonly idempotencyKey: string }) {
    this.requireOnline('create an Organisation');
    if (!this.session) {
      throw new DomainError('UNAUTHENTICATED', 'Sign in first before creating an Organisation.', 401);
    }
    await this.requestJson<CreateOrganisationResponse>('/v1/orgs', {
      method: 'POST',
      token: this.session.sessionToken,
      body: params,
    });
    return this.getBootstrapState();
  }

  public async previewInvitation(token: string) {
    this.requireOnline('review this invitation');
    this.pendingInvitationToken = token.trim() || null;
    const qs = new URLSearchParams({ token });
    return this.requestJson<InvitationPreviewResponse>(`/v1/invitations/preview?${qs}`);
  }

  public async acceptInvitation(params: { readonly invitationId?: string; readonly token?: string }) {
    this.requireOnline('accept this invitation');
    await this.requestJson('/v1/invitations/accept', { method: 'POST', body: params });
    this.pendingInvitationToken = null;
    return this.getBootstrapState();
  }

  public async signOut(): Promise<MobileBootstrapState> {
    const accountId = this.session?.summary.accountId ?? null;
    if (this.session && !this.deps.getOfflineState()) {
      await this.requestJson('/v1/auth/sign-out', {
        method: 'POST',
        token: this.session.sessionToken,
        body: {},
      }).catch(() => undefined);
    }
    await this.clearSessionAndLock(accountId);
    return this.getBootstrapState();
  }

  private async clearSessionAndLock(accountId: string | null): Promise<void> {
    this.pendingDeepLink = null;
    this.pendingInvitationToken = null;
    await this.persistSession(null);
    await this.deps.secureKeyStore.removeSecret(PENDING_PKCE_KEY);
    if (accountId) {
      await this.deps.sqliteStore.wipeAccountSessionData(accountId);
    } else {
      await this.deps.sqliteStore.lockAccountStore();
    }
  }
}
