import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { DESKTOP_IPC_CHANNELS } from '@cwos/desktop-contracts';
import {
  Auth0PkceCoordinator,
  DesktopAuthCoordinator,
  type DesktopAuthApiTransport,
} from '@cwos/desktop/auth';
import { DesktopIpcBroker } from '@cwos/desktop/ipc';
import {
  LocalDataCoordinator,
  type SafeStorageLike,
  TestOnlyInMemoryKeyProvider,
} from '@cwos/desktop/local-data';
import { FileOperationCoordinator } from '../../apps/desktop/main/operations/coordinator.js';
import { MainSourceRegistry } from '../../apps/desktop/main/source-registry/registry.js';

v8.setFlagsFromString('--expose_gc');
const triggerGc = vm.runInNewContext('gc') as () => void;

class MockOsSafeStorage implements SafeStorageLike {
  public isEncryptionAvailable() {
    return true;
  }
  public encryptString(plainText: string): Buffer {
    return Buffer.from(`sealed:${Buffer.from(plainText, 'utf8').toString('base64')}`, 'utf8');
  }
  public decryptString(encrypted: Buffer): string {
    const raw = encrypted.toString('utf8');
    if (!raw.startsWith('sealed:')) {
      throw new Error('Bad sealed blob');
    }
    return Buffer.from(raw.slice('sealed:'.length), 'base64').toString('utf8');
  }
}

describe('Phase 01 Electron PKCE, Callback Security, Offline Entry & Sign-out Lock', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cwos-p1-desk-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        triggerGc();
        await new Promise((resolve) => setImmediate(resolve));
        try {
          rmSync(d, { recursive: true, force: true });
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if ((code === 'EPERM' || code === 'EBUSY') && attempt < 9) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            continue;
          }
          throw err;
        }
      }
    }
  });

  it('validates PKCE authorize/callback binding, survives app restart via safeStorage, and blocks cancellation & replay', () => {
    const dir = makeDir();
    const safeStorage = new MockOsSafeStorage();
    const stateFilePath = path.join(dir, 'pkce.sealed');

    const pkce1 = new Auth0PkceCoordinator({ stateFilePath, safeStorage });
    const req = pkce1.createLoginRequest({
      auth0Domain: 'studio.us.auth0.com',
      clientId: 'client-123',
      audience: 'https://api.creativeworkos.test',
      redirectUri: 'cwos://auth/callback',
      provider: 'google',
      mode: 'sign_in',
      deepLink: 'https://evil.example/steal',
      invitationToken: 'inv-tok-1',
    });
    expect(req.authorizeUrl).toContain('connection=google-oauth2');
    expect(req.authorizeUrl).toContain('code_challenge_method=S256');
    // Untrusted deep link stripped
    expect(req.deepLink).toBeNull();

    // App restart restores encrypted pending PKCE state safely
    const pkceRestarted = new Auth0PkceCoordinator({ stateFilePath, safeStorage });
    expect(pkceRestarted.getPendingSummary().hasPending).toBe(true);
    expect(pkceRestarted.getPendingSummary().invitationToken).toBe('inv-tok-1');

    // Wrong callback redirect host rejected
    expect(() =>
      pkceRestarted.validateCallback(`https://evil.example/callback?code=c1&state=${req.state}`),
    ).toThrow(/redirect binding/i);

    // Valid callback succeeds once and rejects duplicate replay
    const callbackUrl = `cwos://auth/callback?code=authcode-1&state=${req.state}`;
    const verified = pkceRestarted.validateCallback(callbackUrl);
    expect(verified.code).toBe('authcode-1');
    expect(verified.codeVerifier).toBe(req.codeVerifier);
    expect(() => pkceRestarted.validateCallback(callbackUrl)).toThrow(/already been processed/i);

    // Cancellation clears pending state gracefully
    const req2 = pkceRestarted.createLoginRequest({
      auth0Domain: 'studio.us.auth0.com',
      clientId: 'client-123',
      audience: 'https://api.creativeworkos.test',
      redirectUri: 'cwos://auth/callback',
      provider: 'microsoft',
    });
    expect(() =>
      pkceRestarted.validateCallback(
        `cwos://auth/callback?error=access_denied&state=${req2.state}`,
      ),
    ).toThrow(/cancelled/i);
  });

  it('enforces offline creation blocks, safe sign-out SQLite lock, account isolation, and zero token exposure over IPC', async () => {
    const dir = makeDir();
    let offline = false;
    let signOutCalls = 0;

    const fakeTransport: DesktopAuthApiTransport = {
      async signUpEmail() {
        throw new Error('unused');
      },
      async signInEmail(input) {
        const isAccountB = input.email === 'userb@studio.example';
        return {
          sessionToken: isAccountB ? 'secret_tok_B' : 'secret_tok_A',
          summary: {
            sessionId: isAccountB ? 'sess-b' : 'sess-a',
            accountId: isAccountB ? '11111111-1111-4111-8111-111111111112' : '11111111-1111-4111-8111-111111111111',
            canonicalEmail: input.email,
            emailVerified: true,
            displayName: isAccountB ? 'User B' : 'User A',
            recentlyReauthenticated: true,
            activeMembership: {
              orgId: '22222222-2222-4222-8222-222222222222',
              orgDisplayName: 'Studio Desktop Test',
              membershipId: isAccountB ? '33333333-3333-4333-8333-333333333332' : '33333333-3333-4333-8333-333333333331',
              role: 'member',
              activationGeneration: 1,
              isPrimaryOwner: false,
              orgLifecycle: 'active',
              trialEndsAtIso: new Date(Date.now() + 20 * 86400 * 1000).toISOString(),
              entitlementVerifiedThroughIso: null,
            },
          },
        };
      },
      async exchangeProvider() {
        throw new Error('unused');
      },
      async getSession() {
        throw new Error('unused');
      },
      async resendVerification() {
        return { sent: true, message: 'sent' };
      },
      async verifyEmailToken() {
        return { verified: true };
      },
      async forgotPassword() {
        return { acknowledged: true, message: 'ack' };
      },
      async resetPassword() {
        return { reset: true, message: 'reset' };
      },
      async createOrganisation() {
        throw new Error('unused');
      },
      async listPendingInvitations() {
        return [];
      },
      async previewInvitation() {
        return {
          state: 'ready',
          message: 'ready',
          invitationId: null,
          organisationName: 'Studio',
          verifiedTargetEmail: 'a@b.c',
        };
      },
      async acceptInvitation() {
        return { accepted: true };
      },
      async resolveRouting() {
        return {
          destination: 'organisation_home',
          routePath: '/home',
          readOnlyRestricted: false,
          noticeMessage: null,
        };
      },
      async signOut() {
        signOutCalls += 1;
      },
      async renewOfflineLease(_tok, deviceId) {
        return {
          leaseId: 'lease-desk-1',
          accountId: '11111111-1111-4111-8111-111111111111',
          orgId: '22222222-2222-4222-8222-222222222222',
          membershipId: '33333333-3333-4333-8333-333333333331',
          activationGeneration: 1,
          deviceId,
          issuedAtIso: new Date().toISOString(),
          expiresAtIso: new Date(Date.now() + 14 * 86400 * 1000).toISOString(),
          entitlementVerifiedThroughIso: new Date(Date.now() + 20 * 86400 * 1000).toISOString(),
          authorizationEpoch: 1,
          signatureKeyId: 'k1',
        };
      },
    };

    const localData = new LocalDataCoordinator(dir, new TestOnlyInMemoryKeyProvider(false));
    const safeStorage = new MockOsSafeStorage();
    const authCoordinator = new DesktopAuthCoordinator({
      userDataDir: dir,
      localData,
      pkce: new Auth0PkceCoordinator(),
      transport: fakeTransport,
      safeStorage,
      getOfflineState: () => offline,
    });

    const sourceRegistry = new MainSourceRegistry();
    const broker = new DesktopIpcBroker({
      localData,
      sourceRegistry,
      fileOperations: new FileOperationCoordinator(sourceRegistry),
      authCoordinator,
      trustedOriginOptions: {
        rendererIndexHtmlPath: path.join(dir, 'renderer/index.html'),
        devServerOrigin: 'http://localhost:5173',
      },
      promptUserForSourcePath: async () => dir,
      openPathInOs: async () => '',
      getProjectAccessForCurrentAccount: async () => 'edit',
      getNetworkOfflineState: () => offline,
      getOrgDisplayName: () => authCoordinator.getOrgDisplayName(),
    });
    const sender = 'http://localhost:5173/index.html';

    // 1. Account A signs in over allowlisted IPC -> SQLite unlocks, secrets NEVER leak in IPC payload
    const stateA = (await broker.dispatch(
      DESKTOP_IPC_CHANNELS.AUTH_SIGN_IN_EMAIL,
      { email: 'usera@studio.example', password: 'SecretPassword1!' },
      sender,
    )) as { authenticated: boolean; localStoreLocked: boolean };
    expect(stateA.authenticated).toBe(true);
    expect(stateA.localStoreLocked).toBe(false);
    expect(JSON.stringify(stateA)).not.toContain('secret_tok_A');
    expect(JSON.stringify(stateA)).not.toContain('SecretPassword1!');

    await localData.saveProjectMutationLocally({ name: 'Account A Secret Project' });
    expect(localData.listLocalProjects()).toHaveLength(1);

    // 2. While offline, cannot create Org or signup, while existing authorized workspace stays readable!
    offline = true;
    await expect(
      broker.dispatch(
        DESKTOP_IPC_CHANNELS.AUTH_CREATE_ORGANISATION,
        { displayName: 'Offline Org', idempotencyKey: '1234567890' },
        sender,
      ),
    ).rejects.toThrow(/offline/i);
    const offlineBootstrap = (await broker.dispatch(
      DESKTOP_IPC_CHANNELS.AUTH_GET_BOOTSTRAP_STATE,
      undefined,
      sender,
    )) as { isOffline: boolean; localStoreLocked: boolean };
    expect(offlineBootstrap.isOffline).toBe(true);
    expect(offlineBootstrap.localStoreLocked).toBe(false);

    // 3. Sign out clears tokens/keys & locks Account A's SQLite store immediately
    offline = false;
    await broker.dispatch(DESKTOP_IPC_CHANNELS.AUTH_SIGN_OUT, undefined, sender);
    expect(signOutCalls).toBe(1);
    expect(authCoordinator.hasTokenInMemory()).toBe(false);
    expect(localData.isUnlocked).toBe(false);
    expect(localData.hasKeyMaterialInMemory()).toBe(false);

    // 4. Signing in as Account B opens an isolated DB and sees ZERO of Account A's local projects!
    await broker.dispatch(
      DESKTOP_IPC_CHANNELS.AUTH_SIGN_IN_EMAIL,
      { email: 'userb@studio.example', password: 'PasswordB1!' },
      sender,
    );
    expect(localData.listLocalProjects()).toHaveLength(0);
    await authCoordinator.signOut();
  });
});
