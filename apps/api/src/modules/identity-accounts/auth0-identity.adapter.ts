import { createVerify } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { type AuthProviderKind, DomainError } from '@cwos/domain';
import { JwksKeyResolver } from './auth0-jwks-verifier.js';

export interface IdentityProviderVerificationInput {
  readonly provider: AuthProviderKind;
  readonly issuer: string;
  readonly providerSubject: string;
}

export interface AuthenticatedProviderIdentity {
  readonly provider: AuthProviderKind;
  readonly issuer: string;
  readonly providerSubject: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly displayName: string | null;
}

export interface IdentityProviderPort {
  readonly providerName: 'auth0';
  verifyExternalSubjectOwnership(input: IdentityProviderVerificationInput): Promise<{
    readonly verified: boolean;
    readonly providerEmail: string | null;
    readonly emailVerified: boolean;
  }>;
  signUpWithEmailPassword(params: {
    readonly email: string;
    readonly password: string;
  }): Promise<AuthenticatedProviderIdentity>;
  signInWithEmailPassword(params: {
    readonly email: string;
    readonly password: string;
  }): Promise<AuthenticatedProviderIdentity>;
  exchangeAuthorizationCode(params: {
    readonly provider: Exclude<AuthProviderKind, 'email_password'>;
    readonly authorizationCode: string;
    readonly redirectUri: string;
    readonly codeVerifier?: string | undefined;
    readonly nonce?: string | undefined;
  }): Promise<AuthenticatedProviderIdentity>;
  requestPasswordReset(email: string): Promise<void>;
  confirmPasswordReset(params: {
    readonly token: string;
    readonly newPassword: string;
  }): Promise<{ readonly issuer: string; readonly providerSubject: string } | null>;
}

export const IDENTITY_PROVIDER_PORT = Symbol('CWOS_IDENTITY_PROVIDER_PORT');

interface Auth0RuntimeConfig {
  readonly domain: string;
  readonly issuerBaseUrl: string;
  readonly clientId: string;
  readonly clientSecret: string | null;
  readonly audience: string;
}

function normalizeIssuerBaseUrl(rawIssuer: string | undefined, domain: string): string {
  const candidate = (rawIssuer?.trim() || `https://${domain}/`).replace(/\/+$/, '') + '/';
  const parsed = new URL(candidate);
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(isLoopback && process.env.NODE_ENV !== 'production')) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'AUTH0_ISSUER_BASE_URL must use HTTPS outside local test loopback hosts.',
      400,
    );
  }
  return candidate;
}

function extractDomainIssuer(): Auth0RuntimeConfig | null {
  const domain = process.env.AUTH0_DOMAIN?.trim();
  const clientId = process.env.AUTH0_CLIENT_ID?.trim();
  const audience = process.env.AUTH0_AUDIENCE?.trim() ?? '';
  if (!domain || !clientId || domain === 'example.us.auth0.com' || clientId === 'replace-with-client-id') {
    return null;
  }
  const issuerBaseUrl = normalizeIssuerBaseUrl(process.env.AUTH0_ISSUER_BASE_URL, domain);
  const clientSecret = process.env.AUTH0_CLIENT_SECRET?.trim() || null;
  return { domain, issuerBaseUrl, clientId, clientSecret, audience };
}

/**
 * Auth0 Identity Provider Adapter (AUTH-01):
 * - Enforces Auth0 as password/OIDC authority (Creative Work OS stores zero user password hashes).
 * - Validates returned ID tokens via cached RS256 JWKS (`JwksKeyResolver`).
 * - Supports Auth0 Management API lookup (`AUTH0_MGMT_TOKEN` or M2M `client_credentials`).
 * - Fails closed with 503 TRANSIENT_UNAVAILABLE when live Auth0 tenant credentials are absent.
 */
@Injectable()
export class Auth0IdentityAdapter implements IdentityProviderPort {
  public readonly providerName = 'auth0' as const;
  private readonly jwksResolvers = new Map<string, JwksKeyResolver>();
  private cachedMgmtToken: { readonly token: string; readonly expiresAtMs: number } | null = null;

  private requireConfig(): Auth0RuntimeConfig {
    const cfg = extractDomainIssuer();
    if (!cfg) {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Auth0 tenant credentials (AUTH0_DOMAIN, AUTH0_CLIENT_ID) are not configured (Open Gate AUTH-01).',
        503,
      );
    }
    return cfg;
  }

  private getJwksResolver(issuerBaseUrl: string): JwksKeyResolver {
    let resolver = this.jwksResolvers.get(issuerBaseUrl);
    if (!resolver) {
      resolver = new JwksKeyResolver(`${issuerBaseUrl}.well-known/jwks.json`);
      this.jwksResolvers.set(issuerBaseUrl, resolver);
    }
    return resolver;
  }

  private async getManagementToken(cfg: Auth0RuntimeConfig): Promise<string> {
    const staticToken = process.env.AUTH0_MGMT_TOKEN?.trim();
    if (staticToken) {
      return staticToken;
    }

    const mgmtClientId = process.env.AUTH0_MGMT_CLIENT_ID?.trim();
    const mgmtClientSecret = process.env.AUTH0_MGMT_CLIENT_SECRET?.trim();
    if (!mgmtClientId || !mgmtClientSecret) {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Auth0 management verification requires AUTH0_MGMT_TOKEN or M2M client credentials (AUTH-01).',
        503,
      );
    }

    if (this.cachedMgmtToken && Date.now() < this.cachedMgmtToken.expiresAtMs) {
      return this.cachedMgmtToken.token;
    }

    const res = await fetch(`${cfg.issuerBaseUrl}oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: mgmtClientId,
        client_secret: mgmtClientSecret,
        audience: `${cfg.issuerBaseUrl}api/v2/`,
      }),
    });
    if (!res.ok) {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Failed to acquire Auth0 Management API access token.',
        503,
      );
    }
    const tokenPayload = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!tokenPayload.access_token) {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Auth0 Management token response missing access_token.',
        503,
      );
    }
    const ttlMs = Math.max(30, (tokenPayload.expires_in ?? 3600) - 60) * 1000;
    this.cachedMgmtToken = {
      token: tokenPayload.access_token,
      expiresAtMs: Date.now() + ttlMs,
    };
    return tokenPayload.access_token;
  }

  private async verifyIdToken(
    idToken: string,
    cfg: Auth0RuntimeConfig,
    expectedNonce?: string,
  ) {
    const issuer = cfg.issuerBaseUrl;
    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new DomainError('UNAUTHENTICATED', 'Invalid Auth0 ID token.', 401);
    }
    const decodeSegmentJson = <T,>(segment: string): T => {
      const norm = segment.replace(/-/g, '+').replace(/_/g, '/');
      const padded = norm.padEnd(norm.length + ((4 - (norm.length % 4)) % 4), '=');
      return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as T;
    };

    const header = decodeSegmentJson<{ alg?: string; kid?: string }>(parts[0]!);
    const payload = decodeSegmentJson<{
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      nonce?: string;
      iss?: string;
      aud?: string | string[];
      exp?: number;
    }>(parts[1]!);

    if (header.alg !== 'RS256' || !header.kid) {
      throw new DomainError('UNAUTHENTICATED', 'Auth0 ID token algorithm rejected.', 401);
    }
    const pubKey = await this.getJwksResolver(issuer).resolvePublicKey(header.kid);
    const sigVerifier = createVerify('RSA-SHA256');
    sigVerifier.update(`${parts[0]}.${parts[1]}`);
    sigVerifier.end();
    const normSig = parts[2]!.replace(/-/g, '+').replace(/_/g, '/');
    const paddedSig = normSig.padEnd(normSig.length + ((4 - (normSig.length % 4)) % 4), '=');
    const sigBuf = Buffer.from(paddedSig, 'base64');
    if (!sigVerifier.verify(pubKey, sigBuf)) {
      throw new DomainError('UNAUTHENTICATED', 'Auth0 ID token signature verification failed.', 401);
    }

    const tokenIssuer = typeof payload.iss === 'string' ? (payload.iss.endsWith('/') ? payload.iss : `${payload.iss}/`) : '';
    const now = Math.floor(Date.now() / 1000);
    if (
      tokenIssuer !== issuer ||
      (Array.isArray(payload.aud) ? !payload.aud.includes(cfg.clientId) : payload.aud !== cfg.clientId) ||
      typeof payload.exp !== 'number' ||
      now - 60 >= payload.exp ||
      !payload.sub ||
      !payload.email
    ) {
      throw new DomainError('UNAUTHENTICATED', 'Auth0 ID token claims validation failed.', 401);
    }
    if (expectedNonce && payload.nonce !== expectedNonce) {
      throw new DomainError('UNAUTHENTICATED', 'Auth0 ID token nonce mismatch.', 401);
    }

    return {
      issuer,
      providerSubject: payload.sub,
      email: payload.email.trim().toLowerCase(),
      emailVerified: Boolean(payload.email_verified),
      displayName: payload.name ?? null,
    };
  }

  public async verifyExternalSubjectOwnership(input: IdentityProviderVerificationInput) {
    const cfg = this.requireConfig();
    if (!input.providerSubject || !input.issuer) {
      return { verified: false, providerEmail: null, emailVerified: false };
    }
    const normalizedInputIssuer = input.issuer.endsWith('/') ? input.issuer : `${input.issuer}/`;
    if (normalizedInputIssuer !== cfg.issuerBaseUrl) {
      return { verified: false, providerEmail: null, emailVerified: false };
    }

    const mgmtToken = await this.getManagementToken(cfg);
    const userRes = await fetch(
      `${cfg.issuerBaseUrl}api/v2/users/${encodeURIComponent(input.providerSubject)}`,
      {
        headers: {
          authorization: `Bearer ${mgmtToken}`,
          accept: 'application/json',
        },
      },
    );

    if (userRes.status === 404) {
      return { verified: false, providerEmail: null, emailVerified: false };
    }
    if (userRes.status === 401 || userRes.status === 403 || !userRes.ok) {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        `Auth0 Management API lookup failed (${userRes.status}).`,
        503,
      );
    }

    const userRecord = (await userRes.json()) as {
      user_id?: string;
      email?: string;
      email_verified?: boolean;
    };
    const matchesSubject = !userRecord.user_id || userRecord.user_id === input.providerSubject;
    return {
      verified: matchesSubject,
      providerEmail:
        typeof userRecord.email === 'string' && userRecord.email.trim().length > 0
          ? userRecord.email.trim().toLowerCase()
          : null,
      emailVerified: Boolean(userRecord.email_verified),
    };
  }

  public async signUpWithEmailPassword(params: {
    readonly email: string;
    readonly password: string;
  }): Promise<AuthenticatedProviderIdentity> {
    const cfg = this.requireConfig();
    const connection = process.env.AUTH0_DB_CONNECTION?.trim() || 'Username-Password-Authentication';
    const res = await fetch(`${cfg.issuerBaseUrl}dbconnections/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: cfg.clientId,
        email: params.email,
        password: params.password,
        connection,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 400 && errText.toLowerCase().includes('password')) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'Password does not satisfy minimum security complexity rules.',
          400,
        );
      }
      if (res.status === 400 || res.status === 409) {
        throw new DomainError(
          'CONFLICT',
          'Unable to complete registration with those credentials.',
          409,
        );
      }
      throw new DomainError('TRANSIENT_UNAVAILABLE', 'Auth0 sign-up service unavailable.', 503);
    }

    const body = (await res.json()) as { _id?: string; email?: string; email_verified?: boolean };
    if (!body._id || !body.email) {
      throw new DomainError('TRANSIENT_UNAVAILABLE', 'Unexpected Auth0 signup response.', 503);
    }
    return {
      provider: 'email_password',
      issuer: cfg.issuerBaseUrl,
      providerSubject: `auth0|${body._id}`,
      email: body.email.trim().toLowerCase(),
      emailVerified: Boolean(body.email_verified),
      displayName: null,
    };
  }

  public async signInWithEmailPassword(params: {
    readonly email: string;
    readonly password: string;
  }): Promise<AuthenticatedProviderIdentity> {
    const cfg = this.requireConfig();
    const res = await fetch(`${cfg.issuerBaseUrl}oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'password',
        client_id: cfg.clientId,
        ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}),
        username: params.email,
        password: params.password,
        scope: 'openid profile email',
        ...(cfg.audience ? { audience: cfg.audience } : {}),
      }),
    });

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new DomainError('UNAUTHENTICATED', 'Invalid email or password.', 401);
      }
      throw new DomainError('TRANSIENT_UNAVAILABLE', 'Authentication provider unavailable.', 503);
    }

    const tokenData = (await res.json()) as { id_token?: string };
    if (!tokenData.id_token) {
      throw new DomainError('UNAUTHENTICATED', 'Missing ID token from Auth0 response.', 401);
    }
    const verified = await this.verifyIdToken(tokenData.id_token, cfg);
    return { provider: 'email_password', ...verified };
  }

  public async exchangeAuthorizationCode(params: {
    readonly provider: Exclude<AuthProviderKind, 'email_password'>;
    readonly authorizationCode: string;
    readonly redirectUri: string;
    readonly codeVerifier?: string | undefined;
    readonly nonce?: string | undefined;
  }): Promise<AuthenticatedProviderIdentity> {
    const cfg = this.requireConfig();
    const res = await fetch(`${cfg.issuerBaseUrl}oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: cfg.clientId,
        ...(!params.codeVerifier && cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}),
        code: params.authorizationCode,
        redirect_uri: params.redirectUri,
        ...(params.codeVerifier ? { code_verifier: params.codeVerifier } : {}),
      }),
    });

    if (!res.ok) {
      throw new DomainError(
        'UNAUTHENTICATED',
        'Identity provider authorization code exchange failed or was cancelled.',
        401,
      );
    }

    const tokenData = (await res.json()) as { id_token?: string };
    if (!tokenData.id_token) {
      throw new DomainError('UNAUTHENTICATED', 'Missing ID token from Auth0 code exchange.', 401);
    }
    const verified = await this.verifyIdToken(tokenData.id_token, cfg, params.nonce);
    return { provider: params.provider, ...verified };
  }

  public async requestPasswordReset(email: string): Promise<void> {
    const cfg = this.requireConfig();
    const connection = process.env.AUTH0_DB_CONNECTION?.trim() || 'Username-Password-Authentication';
    const res = await fetch(`${cfg.issuerBaseUrl}dbconnections/change_password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: cfg.clientId,
        email,
        connection,
      }),
    });
    if (!res.ok && res.status >= 500) {
      throw new DomainError('TRANSIENT_UNAVAILABLE', 'Auth0 recovery endpoint unavailable.', 503);
    }
  }

  public async confirmPasswordReset(): Promise<null> {
    throw new DomainError(
      'TRANSIENT_UNAVAILABLE',
      'Auth0 Universal Password Reset completes via hosted Auth0 recovery ticket flow (AUTH-01).',
      503,
    );
  }
}
