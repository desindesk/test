import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CapacitorSqliteStore,
  MobileAuthCoordinator,
  type MobileSecureKeyStorePort,
  type MobileSqliteDatabasePort,
  type SqliteParam,
} from '@cwos/mobile';

class NodeSqliteMobileBridge implements MobileSqliteDatabasePort {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  }

  public async execute(sql: string, params: readonly SqliteParam[] = []): Promise<void> {
    const stmt = this.db.prepare(sql);
    stmt.run(...params);
  }

  public async query<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqliteParam[] = [],
  ): Promise<readonly T[]> {
    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as T[];
  }

  public async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = await fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  public async checkpoint(): Promise<void> {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  }

  public async close(): Promise<void> {
    this.db.close();
  }
}

class InMemoryKeychainStore implements MobileSecureKeyStorePort {
  private readonly store = new Map<string, string>();
  public async setSecret(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  public async getSecret(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  public async removeSecret(key: string): Promise<void> {
    this.store.delete(key);
  }
  public countKeys(): number {
    return this.store.size;
  }
}

describe('Capacitor Mobile Auth, cwos:// Deep Link & Native SQLite Persistence (MOBILE-01)', () => {
  const tempDirs: string[] = [];
  const openDbs: NodeSqliteMobileBridge[] = [];

  afterEach(async () => {
    for (const db of openDbs.splice(0)) {
      await db.close().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    }
  });

  it('completes mobile PKCE cwos:// callback, preserves drafts across OS kill/suspend in SQLite, enforces 14-day offline lease, and locks on sign-out', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cwos-mob-test-'));
    tempDirs.push(dir);
    const dbFile = path.join(dir, 'cwos-mobile.db');

    const keychain = new InMemoryKeychainStore();
    const accountId = randomUUID();
    const orgId = randomUUID();
    const membershipId = randomUUID();
    const nowIso = new Date().toISOString();
    const validLeaseUntilIso = new Date(Date.now() + 14 * 86400 * 1000).toISOString();
    const trialEndsAtIso = new Date(Date.now() + 30 * 86400 * 1000).toISOString();

    let isOffline = false;
    let exchangedNonce = '';
    let exchangedVerifier = '';
    const originalFetch = globalThis.fetch;

    const mockApiFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const pathname = new URL(url).pathname;

      if (pathname === '/v1/auth/provider/exchange') {
        const body = JSON.parse(String(init?.body || '{}')) as {
          codeVerifier: string;
          nonce: string;
          redirectUri: string;
        };
        exchangedVerifier = body.codeVerifier;
        exchangedNonce = body.nonce;
        return new Response(
          JSON.stringify({
            sessionToken: 'cwos_s1.mob.sig',
            summary: {
              sessionId: randomUUID(),
              accountId,
              canonicalEmail: 'mobile.architect@studio.example',
              emailVerified: true,
              displayName: 'Mobile Architect',
              recentlyReauthenticated: true,
              activeMembership: {
                orgId,
                orgDisplayName: 'Mobile Studio',
                membershipId,
                role: 'owner',
                activationGeneration: 1,
                isPrimaryOwner: true,
                orgLifecycle: 'active',
                trialEndsAtIso,
                entitlementVerifiedThroughIso: validLeaseUntilIso,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (pathname === '/v1/sync/lease/renew') {
        return new Response(
          JSON.stringify({
            leaseId: randomUUID(),
            accountId,
            orgId,
            membershipId,
            activationGeneration: 1,
            deviceId: 'mob-dev-1',
            issuedAtIso: nowIso,
            expiresAtIso: validLeaseUntilIso,
            entitlementVerifiedThroughIso: validLeaseUntilIso,
            authorizationEpoch: 1,
            signatureKeyId: 'cwos-lease-v1',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (pathname === '/v1/auth/session') {
        return new Response(
          JSON.stringify({
            sessionId: randomUUID(),
            accountId,
            canonicalEmail: 'mobile.architect@studio.example',
            emailVerified: true,
            displayName: 'Mobile Architect',
            recentlyReauthenticated: true,
            activeMembership: {
              orgId,
              orgDisplayName: 'Mobile Studio',
              membershipId,
              role: 'owner',
              activationGeneration: 1,
              isPrimaryOwner: true,
              orgLifecycle: 'active',
              trialEndsAtIso,
              entitlementVerifiedThroughIso: validLeaseUntilIso,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (pathname === '/v1/auth/routing/resolve') {
        return new Response(
          JSON.stringify({
            destination: 'organisation_home',
            routePath: '/home',
            readOnlyRestricted: false,
            noticeMessage: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (pathname === '/v1/auth/sign-out') {
        return new Response(JSON.stringify({ signedOut: true }), { status: 200 });
      }

      return new Response('{}', { status: 404 });
    };

    globalThis.fetch = mockApiFetch;

    try {
      // Phase 1: Initial mobile launch, start PKCE, receive OS appUrlOpen cwos://auth/callback
      const db1 = new NodeSqliteMobileBridge(dbFile);
      openDbs.push(db1);
      const store1 = new CapacitorSqliteStore(db1);
      let openedBrowserUrl = '';

      const coordinator1 = new MobileAuthCoordinator({
        apiBaseUrl: 'http://127.0.0.1:4000',
        sqliteStore: store1,
        secureKeyStore: keychain,
        getOfflineState: () => isOffline,
        openSystemBrowser: async (url) => {
          openedBrowserUrl = url;
        },
        getAuth0Config: () => ({
          domain: 'cwos-mob.us.auth0.com',
          clientId: 'mob-client-1',
          audience: 'https://api.creativeworkos.local',
        }),
      });

      const pushedUpdates: string[] = [];
      coordinator1.subscribeBootstrapUpdates((u) => {
        if (u.bootstrap) {
          pushedUpdates.push(u.bootstrap.routeDestination);
        }
      });

      const pkceStart = await coordinator1.startProviderAuth({
        provider: 'google',
        mode: 'sign_in',
      });
      const authUrl = new URL(openedBrowserUrl);
      expect(authUrl.searchParams.get('redirect_uri')).toBe('cwos://auth/callback');
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

      const completed = await coordinator1.handleDeepLinkUrl(
        `cwos://auth/callback?code=mob-code-1&state=${pkceStart.state}`,
      );
      expect(completed.authenticated).toBe(true);
      expect(completed.routeDestination).toBe('organisation_home');
      expect(completed.localStoreLocked).toBe(false);
      expect(pushedUpdates).toEqual(['organisation_home']);

      // Confirm PKCE S256 challenge matches verifier sent to exchange
      const derivedChallenge = createHash('sha256')
        .update(exchangedVerifier)
        .digest('base64url');
      expect(derivedChallenge).toBe(authUrl.searchParams.get('code_challenge'));
      expect(exchangedNonce).toBe(authUrl.searchParams.get('nonce'));

      // Commit local draft & pending SyncOperation offline, then trigger iOS/Android OS suspend + process kill
      isOffline = true;
      const opId = randomUUID();
      const projectId = randomUUID();
      await store1.commitLocalDraftAndPendingOp({
        recordKind: 'project',
        recordId: projectId,
        payloadJson: JSON.stringify({ name: 'Field Site Sketch' }),
        pendingOp: {
          opId,
          orgId,
          deviceId: 'mob-dev-1',
          recordKind: 'project',
          recordId: projectId,
          opKind: 'create',
          payload: { name: 'Field Site Sketch' },
          baseRevision: 0,
          idempotencyKey: `mob-${opId}`,
          createdAtIso: nowIso,
        },
      });
      const suspendRes = await store1.handleOsBackgroundSuspend();
      expect(suspendRes.flushedPendingTx).toBe(true);

      // Close DB connection cleanly to simulate iOS/Android OS process termination
      await db1.close();

      // Phase 2: Cold app restart while STILL offline -> restores keychain session + native SQLite drafts/ops!
      const db2 = new NodeSqliteMobileBridge(dbFile);
      openDbs.push(db2);
      const store2 = new CapacitorSqliteStore(db2);
      const coordinator2 = new MobileAuthCoordinator({
        apiBaseUrl: 'http://127.0.0.1:4000',
        sqliteStore: store2,
        secureKeyStore: keychain,
        getOfflineState: () => true,
        openSystemBrowser: async () => undefined,
      });

      const resumedBootstrap = await coordinator2.getBootstrapState();
      expect(resumedBootstrap.authenticated).toBe(true);
      expect(resumedBootstrap.isOffline).toBe(true);
      expect(resumedBootstrap.offlineLeaseStatus).toBe('valid');
      expect(resumedBootstrap.localStoreLocked).toBe(false);

      const drafts = await store2.listLocalDrafts('project');
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.recordId).toBe(projectId);
      const pendingOps = await store2.listPendingOperations();
      expect(pendingOps).toHaveLength(1);
      expect(pendingOps[0]?.opId).toBe(opId);

      // Sign-out wipes keychain session and locks SQLite store immediately
      const signedOut = await coordinator2.signOut();
      expect(signedOut.authenticated).toBe(false);
      expect(signedOut.localStoreLocked).toBe(true);
      expect(store2.isUnlocked).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
