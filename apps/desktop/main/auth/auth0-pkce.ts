import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DomainError, sanitizeProtectedDeepLink } from '@cwos/domain';
import type { SafeStorageLike } from './key-manager.js';

export interface PkceAuthRequest {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly authorizeUrl: string;
  readonly redirectUri: string;
  readonly provider: 'google' | 'microsoft' | null;
  readonly mode: 'sign_in' | 'sign_up' | 'reauth';
  readonly deepLink: string | null;
  readonly invitationToken: string | null;
  readonly createdAtMs: number;
}

export interface PkceStorageOptions {
  readonly stateFilePath?: string;
  readonly safeStorage?: SafeStorageLike;
}

/**
 * Auth0 Authorization Code + PKCE coordinator for main-process system-browser login (Tech §40.2, Phase 01 §23).
 * - Code verifiers, states, and nonces NEVER cross preload IPC to the untrusted renderer.
 * - Supports optional OS `safeStorage`-encrypted disk persistence for app-restart callback survival.
 * - Rejects untrusted redirect targets, expired requests, cancellations, and duplicate callback replays.
 */
export class Auth0PkceCoordinator {
  private pending: PkceAuthRequest | null = null;
  private readonly consumedStates = new Set<string>();

  constructor(private readonly storage?: PkceStorageOptions) {
    this.restorePendingFromDisk();
  }

  private persistPendingToDisk(): void {
    if (!this.storage?.stateFilePath || !this.storage?.safeStorage) {
      return;
    }
    if (!this.pending) {
      try {
        rmSync(this.storage.stateFilePath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
      return;
    }
    if (!this.storage.safeStorage.isEncryptionAvailable()) {
      throw new DomainError(
        'ENCRYPTION_BACKEND_UNAVAILABLE',
        'OS credential protection is unavailable for pending PKCE state.',
        503,
      );
    }
    mkdirSync(path.dirname(this.storage.stateFilePath), { recursive: true });
    const sealed = this.storage.safeStorage.encryptString(JSON.stringify(this.pending));
    writeFileSync(this.storage.stateFilePath, sealed, { mode: 0o600 });
  }

  private restorePendingFromDisk(): void {
    if (!this.storage?.stateFilePath || !this.storage?.safeStorage) {
      return;
    }
    if (!existsSync(this.storage.stateFilePath) || !this.storage.safeStorage.isEncryptionAvailable()) {
      return;
    }
    try {
      const raw = readFileSync(this.storage.stateFilePath);
      const parsed = JSON.parse(this.storage.safeStorage.decryptString(raw)) as PkceAuthRequest;
      if (Date.now() - parsed.createdAtMs <= 10 * 60 * 1000) {
        this.pending = parsed;
      } else {
        rmSync(this.storage.stateFilePath, { force: true });
      }
    } catch {
      rmSync(this.storage.stateFilePath, { force: true });
    }
  }

  public getPendingSummary(): {
    readonly hasPending: boolean;
    readonly mode: 'sign_in' | 'sign_up' | 'reauth' | null;
    readonly deepLink: string | null;
    readonly invitationToken: string | null;
  } {
    if (!this.pending || Date.now() - this.pending.createdAtMs > 10 * 60 * 1000) {
      return { hasPending: false, mode: null, deepLink: null, invitationToken: null };
    }
    return {
      hasPending: true,
      mode: this.pending.mode,
      deepLink: this.pending.deepLink,
      invitationToken: this.pending.invitationToken,
    };
  }

  public createLoginRequest(params: {
    readonly auth0Domain: string;
    readonly issuerBaseUrl?: string;
    readonly clientId: string;
    readonly audience: string;
    readonly redirectUri: string;
    readonly provider?: 'google' | 'microsoft';
    readonly connectionName?: string;
    readonly mode?: 'sign_in' | 'sign_up' | 'reauth';
    readonly deepLink?: string | null;
    readonly invitationToken?: string | null;
  }): PkceAuthRequest {
    const parsedRedirect = new URL(params.redirectUri);
    const allowedScheme =
      parsedRedirect.protocol === 'cwos:' ||
      (parsedRedirect.protocol === 'http:' &&
        (parsedRedirect.hostname === '127.0.0.1' || parsedRedirect.hostname === 'localhost'));
    if (!allowedScheme) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'Untrusted PKCE redirect URI scheme rejected.',
        400,
      );
    }

    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    const mode = params.mode ?? 'sign_in';
    const provider = params.provider ?? null;
    const issuerBase = (params.issuerBaseUrl?.trim() || `https://${params.auth0Domain}/`).replace(/\/+$/, '');
    const url = new URL(`${issuerBase}/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', params.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri);
    if (params.audience) {
      url.searchParams.set('audience', params.audience);
    }
    url.searchParams.set('scope', 'openid profile email offline_access');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (provider === 'google') {
      url.searchParams.set(
        'connection',
        params.connectionName || process.env.AUTH0_GOOGLE_CONNECTION?.trim() || 'google-oauth2',
      );
    } else if (provider === 'microsoft') {
      url.searchParams.set(
        'connection',
        params.connectionName || process.env.AUTH0_MICROSOFT_CONNECTION?.trim() || 'windowslive',
      );
    }
    if (mode === 'sign_up') {
      url.searchParams.set('screen_hint', 'signup');
    } else if (mode === 'reauth') {
      url.searchParams.set('prompt', 'login');
    }

    this.pending = {
      state,
      nonce,
      codeVerifier,
      codeChallenge,
      authorizeUrl: url.toString(),
      redirectUri: params.redirectUri,
      provider,
      mode,
      deepLink: sanitizeProtectedDeepLink(params.deepLink),
      invitationToken: params.invitationToken?.trim() || null,
      createdAtMs: Date.now(),
    };
    this.persistPendingToDisk();
    return this.pending;
  }

  public validateCallback(
    callbackUrl: string,
    nowMs = Date.now(),
  ): {
    readonly code: string;
    readonly codeVerifier: string;
    readonly nonce: string;
    readonly redirectUri: string;
    readonly provider: 'google' | 'microsoft' | null;
    readonly mode: 'sign_in' | 'sign_up' | 'reauth';
    readonly deepLink: string | null;
    readonly invitationToken: string | null;
  } {
    let parsed: URL;
    try {
      parsed = new URL(callbackUrl);
    } catch {
      throw new DomainError('VALIDATION_ERROR', 'Malformed authentication callback URL.', 400);
    }

    const stateParam = parsed.searchParams.get('state');
    if (stateParam && this.consumedStates.has(stateParam)) {
      throw new DomainError(
        'UNAUTHENTICATED',
        'Authentication callback has already been processed.',
        401,
      );
    }

    if (!this.pending) {
      throw new DomainError('UNAUTHENTICATED', 'No pending sign-in flow.', 401);
    }

    const expectedRedirect = new URL(this.pending.redirectUri);
    if (
      parsed.protocol !== expectedRedirect.protocol ||
      parsed.host !== expectedRedirect.host ||
      parsed.pathname !== expectedRedirect.pathname
    ) {
      throw new DomainError(
        'UNAUTHENTICATED',
        'Authentication callback does not match registered redirect binding.',
        401,
      );
    }

    if (nowMs - this.pending.createdAtMs > 10 * 60 * 1000) {
      this.consumedStates.add(this.pending.state);
      this.pending = null;
      this.persistPendingToDisk();
      throw new DomainError('UNAUTHENTICATED', 'Sign-in flow expired; please retry.', 401);
    }

    const error = parsed.searchParams.get('error');
    if (error) {
      this.consumedStates.add(this.pending.state);
      this.pending = null;
      this.persistPendingToDisk();
      const cancelled = error === 'access_denied' || error === 'user_cancelled';
      throw new DomainError(
        'UNAUTHENTICATED',
        cancelled
          ? 'Sign-in was cancelled before completion.'
          : `Authentication could not complete (${error}).`,
        401,
      );
    }

    const code = parsed.searchParams.get('code');
    if (!stateParam || stateParam !== this.pending.state || !code) {
      throw new DomainError('UNAUTHENTICATED', 'Invalid authentication callback state.', 401);
    }

    const verified = {
      code,
      codeVerifier: this.pending.codeVerifier,
      nonce: this.pending.nonce,
      redirectUri: this.pending.redirectUri,
      provider: this.pending.provider,
      mode: this.pending.mode,
      deepLink: this.pending.deepLink,
      invitationToken: this.pending.invitationToken,
    };
    this.consumedStates.add(this.pending.state);
    this.pending = null;
    this.persistPendingToDisk();
    return verified;
  }
}
