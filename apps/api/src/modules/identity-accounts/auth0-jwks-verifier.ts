import { createPublicKey, createVerify, type JsonWebKey as NodeJsonWebKey } from 'node:crypto';
import type { Request } from 'express';
import { DomainError } from '@cwos/domain';
import type { TokenVerifierPort } from '../../common/auth-context.js';

export interface JwkKeyRecord extends NodeJsonWebKey {
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly kty: string;
}

export interface JwksDocument {
  readonly keys: readonly JwkKeyRecord[];
}

export interface Auth0JwksVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly jwksUri?: string;
  readonly sessionClaimNamespace?: string;
  readonly clockSkewSeconds?: number;
  readonly fetchJwks?: (uri: string) => Promise<JwksDocument>;
}

interface JwtHeader {
  readonly alg?: string;
  readonly typ?: string;
  readonly kid?: string;
}

interface JwtPayload {
  readonly iss?: string;
  readonly aud?: string | readonly string[];
  readonly sub?: string;
  readonly exp?: number;
  readonly nbf?: number;
  readonly [key: string]: unknown;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const raw = Buffer.from(padded, 'base64').toString('utf8');
  return JSON.parse(raw) as T;
}

function decodeBase64UrlBuffer(segment: string): Buffer {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  return Buffer.from(padded, 'base64');
}

/**
 * Shared RSA-2048+ JWK resolver & cache for Auth0 RS256 JWKS verification.
 */
export class JwksKeyResolver {
  private readonly keyCache = new Map<string, ReturnType<typeof createPublicKey>>();
  private readonly fetchJwks: (uri: string) => Promise<JwksDocument>;

  constructor(
    private readonly jwksUri: string,
    fetchJwks?: (uri: string) => Promise<JwksDocument>,
  ) {
    this.fetchJwks =
      fetchJwks ??
      (async (uri: string) => {
        const res = await fetch(uri, { headers: { accept: 'application/json' } });
        if (!res.ok) {
          throw new DomainError(
            'TRANSIENT_UNAVAILABLE',
            `Failed to fetch Auth0 JWKS (${res.status}).`,
            503,
          );
        }
        return (await res.json()) as JwksDocument;
      });
  }

  public async resolvePublicKey(kid: string) {
    const cached = this.keyCache.get(kid);
    if (cached) {
      return cached;
    }

    const jwks = await this.fetchJwks(this.jwksUri);
    for (const jwk of jwks.keys) {
      if (jwk.kty !== 'RSA' || !jwk.kid) {
        continue;
      }
      if (jwk.use && jwk.use !== 'sig') {
        continue;
      }
      if (jwk.alg && jwk.alg !== 'RS256') {
        continue;
      }
      const keyObj = createPublicKey({ key: jwk, format: 'jwk' });
      this.keyCache.set(jwk.kid, keyObj);
    }

    const resolved = this.keyCache.get(kid);
    if (!resolved) {
      throw new DomainError('UNAUTHENTICATED', `Signing key ${kid} not found in Auth0 JWKS.`, 401);
    }
    return resolved;
  }
}

/**
 * Auth0 RS256 JWKS JWT Token Verifier (Open Gate AUTH-01):
 * - Enforces strict algorithm allowlist (`RS256` only — rejects `none`, HMAC confusion, etc.).
 * - Caches JWK keys by `kid` and refreshes once if an unknown `kid` is observed.
 * - Validates cryptographic signature via Node `crypto.createVerify('RSA-SHA256')`.
 * - Enforces issuer, audience, `exp`, and `nbf` with bounded clock skew.
 */
export class Auth0JwksTokenVerifier implements TokenVerifierPort {
  private readonly normalizedIssuer: string;
  private readonly jwksUri: string;
  private readonly claimNamespace: string;
  private readonly clockSkewSeconds: number;
  private readonly jwksResolver: JwksKeyResolver;

  constructor(private readonly options: Auth0JwksVerifierOptions) {
    this.normalizedIssuer = options.issuer.endsWith('/') ? options.issuer : `${options.issuer}/`;
    this.jwksUri = options.jwksUri ?? `${this.normalizedIssuer}.well-known/jwks.json`;
    this.claimNamespace = options.sessionClaimNamespace ?? 'https://creativeworkos.app/';
    this.clockSkewSeconds = options.clockSkewSeconds ?? 60;
    this.jwksResolver = new JwksKeyResolver(this.jwksUri, options.fetchJwks);
  }

  public async verifyJwt(
    token: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000),
  ): Promise<{
    readonly subject: string;
    readonly accountId: string;
    readonly sessionId: string;
    readonly deviceId: string | null;
    readonly claims: JwtPayload;
  }> {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new DomainError('UNAUTHENTICATED', 'Malformed JWT bearer token.', 401);
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    let header: JwtHeader;
    let payload: JwtPayload;
    try {
      header = decodeBase64UrlJson<JwtHeader>(headerB64);
      payload = decodeBase64UrlJson<JwtPayload>(payloadB64);
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Invalid JWT encoding.', 401);
    }

    if (header.alg !== 'RS256' || !header.kid) {
      throw new DomainError(
        'UNAUTHENTICATED',
        'Unsupported JWT signing algorithm or missing key ID.',
        401,
      );
    }

    const pubKey = await this.jwksResolver.resolvePublicKey(header.kid);
    const signingInput = `${headerB64}.${payloadB64}`;
    const signature = decodeBase64UrlBuffer(sigB64);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(signingInput);
    verifier.end();
    if (!verifier.verify(pubKey, signature)) {
      throw new DomainError('UNAUTHENTICATED', 'JWT cryptographic signature verification failed.', 401);
    }

    const tokenIssuer = typeof payload.iss === 'string'
      ? (payload.iss.endsWith('/') ? payload.iss : `${payload.iss}/`)
      : '';
    if (tokenIssuer !== this.normalizedIssuer) {
      throw new DomainError('UNAUTHENTICATED', 'JWT issuer mismatch.', 401);
    }

    const audiences = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === 'string'
        ? [payload.aud]
        : [];
    if (!audiences.includes(this.options.audience)) {
      throw new DomainError('UNAUTHENTICATED', 'JWT audience mismatch.', 401);
    }

    if (typeof payload.exp !== 'number' || nowEpochSeconds - this.clockSkewSeconds >= payload.exp) {
      throw new DomainError('UNAUTHENTICATED', 'JWT token has expired.', 401);
    }
    if (typeof payload.nbf === 'number' && nowEpochSeconds + this.clockSkewSeconds < payload.nbf) {
      throw new DomainError('UNAUTHENTICATED', 'JWT token is not yet valid.', 401);
    }
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      throw new DomainError('UNAUTHENTICATED', 'JWT subject missing.', 401);
    }

    const accountClaim = payload[`${this.claimNamespace}account_id`];
    const sessionClaim = payload[`${this.claimNamespace}session_id`];
    const deviceClaim = payload[`${this.claimNamespace}device_id`];

    if (typeof accountClaim !== 'string' || typeof sessionClaim !== 'string') {
      throw new DomainError(
        'UNAUTHENTICATED',
        'JWT missing required Creative Work OS session claims.',
        401,
      );
    }

    return {
      subject: payload.sub,
      accountId: accountClaim,
      sessionId: sessionClaim,
      deviceId: typeof deviceClaim === 'string' ? deviceClaim : null,
      claims: payload,
    };
  }

  public async verifyRequest(req: Request): Promise<{
    readonly accountId: string;
    readonly sessionId: string;
    readonly deviceId: string | null;
  } | null> {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return null;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      return null;
    }
    const verified = await this.verifyJwt(token);
    return {
      accountId: verified.accountId,
      sessionId: verified.sessionId,
      deviceId: verified.deviceId,
    };
  }
}
