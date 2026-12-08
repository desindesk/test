import { sanitizeProtectedDeepLink } from '@cwos/domain';
import type {
  PeopleTransportPort,
  PreHomeBootstrapState,
  PreHomeInvitationPreview,
  PreHomeTransportAdapter,
} from '@cwos/ui';
import { createWebPeopleAdapter } from './web-people-adapter.js';

const SESSION_TOKEN_KEY = 'cwos.web.sessionToken';
const PKCE_STATE_KEY = 'cwos.web.pkcePending';

function getApiBaseUrl(): string {
  const fromQuery =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('apiBaseUrl')
      : null;
  if (fromQuery && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(fromQuery)) {
    return fromQuery;
  }
  const envUrl = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_CWOS_API_BASE_URL;
  return envUrl?.trim() || 'http://localhost:4000';
}

function getAuth0Config(): {
  readonly domain: string;
  readonly issuerBaseUrl: string;
  readonly clientId: string;
  readonly audience: string;
  readonly googleConnection: string;
  readonly microsoftConnection: string;
} | null {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  const domain = env.VITE_AUTH0_DOMAIN?.trim();
  const clientId = env.VITE_AUTH0_CLIENT_ID?.trim();
  const audience = env.VITE_AUTH0_AUDIENCE?.trim() ?? '';
  if (!domain || !clientId || domain === 'example.us.auth0.com' || clientId === 'replace-with-client-id') {
    return null;
  }
  const issuerBaseUrl = (env.VITE_AUTH0_ISSUER_BASE_URL?.trim() || `https://${domain}/`).replace(/\/+$/, '');
  return {
    domain,
    issuerBaseUrl,
    clientId,
    audience,
    googleConnection: env.VITE_AUTH0_GOOGLE_CONNECTION?.trim() || 'google-oauth2',
    microsoftConnection: env.VITE_AUTH0_MICROSOFT_CONNECTION?.trim() || 'windowslive',
  };
}

function getStoredSessionToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.sessionStorage.getItem(SESSION_TOKEN_KEY);
}

function storeSessionToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  if (token) {
    window.sessionStorage.setItem(SESSION_TOKEN_KEY, token);
  } else {
    window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
  }
}

async function generatePkceChallenge(verifier: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  );
  const bytes = new Uint8Array(digest);
  return btoa(String.fromCharCode(...bytes))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function randomBase64Url(byteLen = 32): string {
  const bytes = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

export class WebPreHomeAuthAdapter implements PreHomeTransportAdapter {
  private readonly apiBaseUrl = getApiBaseUrl();
  private readonly deepLink: string | null;
  private readonly invitationToken: string | null;
  private pendingCallbackPromise: Promise<void> | null = null;
  private lastCallbackNotice: string | null = null;
  public readonly people: PeopleTransportPort = createWebPeopleAdapter((route, options) =>
    this.requestJson(route, options),
  );

  constructor(params: { readonly deepLink?: string | null; readonly invitationToken?: string | null }) {
    this.deepLink = sanitizeProtectedDeepLink(params.deepLink);
    this.invitationToken = params.invitationToken?.trim() || null;
  }

  private async requestJson<T>(
    route: string,
    options: { readonly method?: string; readonly body?: unknown; readonly token?: string | null } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const authToken = options.token ?? getStoredSessionToken();
    if (authToken) {
      headers.authorization = `Bearer ${authToken}`;
    }

    let res: Response;
    try {
      res = await fetch(`${this.apiBaseUrl}${route}`, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      throw new Error('Network unreachable. Check your internet connection and retry.');
    }

    const payload = (await res.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(payload.error?.message ?? `Request failed (${res.status}).`);
    }
    return payload as T;
  }

  public completePendingOAuthCallbackIfPresent(): Promise<void> {
    if (this.pendingCallbackPromise) {
      return this.pendingCallbackPromise;
    }
    this.pendingCallbackPromise = this.runPendingOAuthCallback().finally(() => {
      this.pendingCallbackPromise = null;
    });
    return this.pendingCallbackPromise;
  }

  private async runPendingOAuthCallback(): Promise<void> {
    if (typeof window === 'undefined') return;
    const qs = new URLSearchParams(window.location.search);
    const oauthError = qs.get('error');
    const oauthErrorDesc = qs.get('error_description');
    const code = qs.get('code');
    const state = qs.get('state');
    const rawPending = window.sessionStorage.getItem(PKCE_STATE_KEY);
    if (!oauthError && (!code || !state || !rawPending)) {
      return;
    }

    window.sessionStorage.removeItem(PKCE_STATE_KEY);
    window.history.replaceState({}, '', `${window.location.pathname}`);

    if (oauthError) {
      this.lastCallbackNotice =
        oauthError === 'access_denied' || oauthError === 'user_cancelled'
          ? 'Sign-in was cancelled before completion.'
          : oauthErrorDesc?.trim() || `Authentication could not complete (${oauthError}).`;
      return;
    }

    if (!code || !state || !rawPending) {
      return;
    }

    try {
      const pending = JSON.parse(rawPending) as {
        state: string;
        codeVerifier: string;
        nonce: string;
        provider: 'google' | 'microsoft';
        mode: 'sign_in' | 'sign_up';
        redirectUri: string;
      };
      if (pending.state !== state) {
        this.lastCallbackNotice = 'Authentication callback state mismatch. Please retry sign-in.';
        return;
      }

      const exchanged = await this.requestJson<{ sessionToken: string }>('/v1/auth/provider/exchange', {
        method: 'POST',
        body: {
          provider: pending.provider,
          authorizationCode: code,
          redirectUri: pending.redirectUri,
          codeVerifier: pending.codeVerifier,
          nonce: pending.nonce,
          mode: pending.mode,
          ...(pending.mode === 'sign_up' ? { tosAccepted: true, privacyAcknowledged: true } : {}),
        },
      });
      this.lastCallbackNotice = null;
      storeSessionToken(exchanged.sessionToken);
    } catch (err) {
      this.lastCallbackNotice =
        err instanceof Error
          ? err.message
          : 'Unable to complete provider sign-in. Please retry.';
    }
  }

  public async getBootstrapState(): Promise<PreHomeBootstrapState> {
    await this.completePendingOAuthCallbackIfPresent();
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const token = getStoredSessionToken();
    const callbackNotice = this.lastCallbackNotice;
    this.lastCallbackNotice = null;

    if (!token) {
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
        noticeMessage: callbackNotice,
        activeMembership: null,
        pendingInvitations: [],
        pendingDeepLink: this.deepLink,
        pendingInvitationToken: this.invitationToken,
      };
    }

    if (isOffline) {
      return {
        authenticated: false,
        isOffline: true,
        localStoreLocked: true,
        offlineLeaseStatus: 'none',
        emailVerified: false,
        canonicalEmail: null,
        displayName: null,
        routeDestination: 'pre_home_entry',
        routePath: '/auth',
        readOnlyRestricted: false,
        noticeMessage: 'Offline: connect to the internet to revalidate your web workspace session.',
        activeMembership: null,
        pendingInvitations: [],
        pendingDeepLink: this.deepLink,
        pendingInvitationToken: this.invitationToken,
      };
    }

    try {
      const summary = await this.requestJson<{
        accountId: string;
        canonicalEmail: string;
        emailVerified: boolean;
        displayName: string;
        activeMembership: PreHomeBootstrapState['activeMembership'];
      }>('/v1/auth/session', { token });

      const routing = await this.requestJson<{
        destination: PreHomeBootstrapState['routeDestination'];
        routePath: string;
        readOnlyRestricted: boolean;
        noticeMessage: string | null;
      }>('/v1/auth/routing/resolve', {
        method: 'POST',
        token,
        body: { deepLink: this.deepLink, invitationToken: this.invitationToken },
      });

      const pendingRes =
        summary.emailVerified && !summary.activeMembership
          ? await this.requestJson<{
              invitations: PreHomeBootstrapState['pendingInvitations'];
            }>('/v1/invitations/pending', { token })
          : { invitations: [] };

      return {
        authenticated: true,
        isOffline: false,
        localStoreLocked: false,
        offlineLeaseStatus: 'valid',
        emailVerified: summary.emailVerified,
        canonicalEmail: summary.canonicalEmail,
        displayName: summary.displayName,
        routeDestination: routing.destination,
        routePath: routing.routePath,
        readOnlyRestricted: routing.readOnlyRestricted,
        noticeMessage: routing.noticeMessage,
        activeMembership: summary.activeMembership,
        pendingInvitations: pendingRes.invitations,
        pendingDeepLink: this.deepLink,
        pendingInvitationToken: this.invitationToken,
      };
    } catch {
      storeSessionToken(null);
      return {
        authenticated: false,
        isOffline: false,
        localStoreLocked: true,
        offlineLeaseStatus: 'none',
        emailVerified: false,
        canonicalEmail: null,
        displayName: null,
        routeDestination: 'pre_home_entry',
        routePath: '/auth',
        readOnlyRestricted: false,
        noticeMessage: 'Your session expired or was revoked. Sign in again to continue.',
        activeMembership: null,
        pendingInvitations: [],
        pendingDeepLink: this.deepLink,
        pendingInvitationToken: this.invitationToken,
      };
    }
  }

  public async startProviderAuth(params: {
    readonly provider: 'google' | 'microsoft';
    readonly mode: 'sign_in' | 'sign_up';
  }) {
    const cfg = getAuth0Config();
    if (!cfg) {
      throw new Error(
        'Auth0 tenant configuration (VITE_AUTH0_DOMAIN, VITE_AUTH0_CLIENT_ID) is required for Google/Microsoft authentication (Open Gate AUTH-01).',
      );
    }
    const state = randomBase64Url(24);
    const nonce = randomBase64Url(24);
    const codeVerifier = randomBase64Url(48);
    const codeChallenge = await generatePkceChallenge(codeVerifier);
    const redirectUri = `${window.location.origin}${window.location.pathname}`;

    window.sessionStorage.setItem(
      PKCE_STATE_KEY,
      JSON.stringify({ state, nonce, codeVerifier, provider: params.provider, mode: params.mode, redirectUri }),
    );

    const url = new URL(`${cfg.issuerBaseUrl}/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    if (cfg.audience) url.searchParams.set('audience', cfg.audience);
    url.searchParams.set('scope', 'openid profile email');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set(
      'connection',
      params.provider === 'google' ? cfg.googleConnection : cfg.microsoftConnection,
    );
    if (params.mode === 'sign_up') {
      url.searchParams.set('screen_hint', 'signup');
    }
    window.location.assign(url.toString());
    return { started: true };
  }

  public async signInWithEmail(params: { readonly email: string; readonly password: string }) {
    const res = await this.requestJson<{ sessionToken: string }>('/v1/auth/login/email', {
      method: 'POST',
      body: params,
    });
    storeSessionToken(res.sessionToken);
    return this.getBootstrapState();
  }

  public async signUpWithEmail(params: {
    readonly email: string;
    readonly password: string;
    readonly tosAccepted: true;
    readonly privacyAcknowledged: true;
    readonly marketingOptIn: boolean;
  }) {
    const res = await this.requestJson<{
      verificationRequired: boolean;
      email: string;
      message: string;
      sessionToken: string | null;
    }>('/v1/auth/signup/email', {
      method: 'POST',
      body: params,
    });
    if (res.sessionToken) {
      storeSessionToken(res.sessionToken);
    }
    return {
      verificationRequired: res.verificationRequired,
      email: res.email,
      message: res.message,
    };
  }

  public resendVerification(email?: string) {
    return this.requestJson<{ sent: boolean; message: string }>('/v1/auth/verification/resend', {
      method: 'POST',
      body: email ? { email } : {},
    });
  }

  public async verifyEmailToken(token: string) {
    const res = await this.requestJson<{ verified: boolean }>('/v1/auth/verification/confirm', {
      method: 'POST',
      body: { token },
    });
    return { verified: res.verified, bootstrap: await this.getBootstrapState() };
  }

  public requestPasswordReset(email: string) {
    return this.requestJson<{ acknowledged: true; message: string }>('/v1/auth/password/forgot', {
      method: 'POST',
      body: { email },
    });
  }

  public confirmPasswordReset(params: { readonly token: string; readonly newPassword: string }) {
    return this.requestJson<{ reset: true; message: string }>('/v1/auth/password/reset', {
      method: 'POST',
      body: params,
    });
  }

  public async createOrganisation(params: { readonly displayName: string; readonly idempotencyKey: string }) {
    await this.requestJson('/v1/orgs', { method: 'POST', body: params });
    return this.getBootstrapState();
  }

  public previewInvitation(token: string) {
    const qs = new URLSearchParams({ token });
    return this.requestJson<PreHomeInvitationPreview>(`/v1/invitations/preview?${qs}`);
  }

  public async acceptInvitation(params: { readonly invitationId?: string; readonly token?: string }) {
    await this.requestJson('/v1/invitations/accept', { method: 'POST', body: params });
    return this.getBootstrapState();
  }

  public async signOut() {
    const token = getStoredSessionToken();
    if (token) {
      await this.requestJson('/v1/auth/sign-out', { method: 'POST', body: {}, token }).catch(
        () => undefined,
      );
    }
    storeSessionToken(null);
    return this.getBootstrapState();
  }
}
