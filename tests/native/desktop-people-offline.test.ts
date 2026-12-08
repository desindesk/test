import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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

describe('Phase 02 Desktop Offline People/Teams Cache, Encryption at Rest & Write Guards', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cwos-p2-desk-'));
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

  it('encrypts synced People/Teams cache at rest, serves offline reads within 14-day lease, blocks mutations offline, and locks on leave/sign-out', async () => {
    const dir = makeDir();
    let offline = false;
    const orgId = '22222222-2222-4222-8222-222222222222';
    const memberAId = '33333333-3333-4333-8333-333333333331';
    const memberBId = '33333333-3333-4333-8333-333333333339';
    const teamId = '44444444-4444-4444-8444-444444444441';

    const fakeTransport: DesktopAuthApiTransport = {
      async signUpEmail() {
        throw new Error('unused');
      },
      async signInEmail(input) {
        const isSecond = input.email === 'second@studio.example';
        return {
          sessionToken: isSecond ? 'tok_second' : 'tok_first',
          summary: {
            sessionId: isSecond ? 'sess-2' : 'sess-1',
            accountId: isSecond
              ? '11111111-1111-4111-8111-111111111112'
              : '11111111-1111-4111-8111-111111111111',
            canonicalEmail: input.email,
            emailVerified: true,
            displayName: isSecond ? 'Second User' : 'Alice Director',
            recentlyReauthenticated: true,
            activeMembership: {
              orgId,
              orgDisplayName: 'Studio Offline Film',
              membershipId: isSecond ? memberBId : memberAId,
              role: isSecond ? 'member' : 'admin',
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
        throw new Error('unused');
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
        return;
      },
      async renewOfflineLease(_tok, deviceId) {
        return {
          leaseId: 'lease-p2-1',
          accountId: '11111111-1111-4111-8111-111111111111',
          orgId,
          membershipId: memberAId,
          activationGeneration: 1,
          deviceId,
          issuedAtIso: new Date().toISOString(),
          expiresAtIso: new Date(Date.now() + 14 * 86400 * 1000).toISOString(),
          entitlementVerifiedThroughIso: new Date(Date.now() + 20 * 86400 * 1000).toISOString(),
          authorizationEpoch: 1,
          signatureKeyId: 'k1',
        };
      },
      async rawRequest(route, options) {
        if (route === `/v1/orgs/${orgId}/members` && options?.method === 'GET') {
          return {
            members: [
              {
                membershipId: memberAId,
                accountId: '11111111-1111-4111-8111-111111111111',
                displayName: 'Alice Director',
                resolvedDisplayName: 'Alice Director',
                designation: 'Confidential Lead Producer',
                avatarUrl: null,
                isCurrentUser: true,
              },
              {
                membershipId: memberBId,
                accountId: '11111111-1111-4111-8111-111111111112',
                displayName: 'Bob Lighter',
                resolvedDisplayName: 'Bob Lighter',
                designation: 'Lighting TD',
                avatarUrl: null,
                isCurrentUser: false,
              },
            ],
          };
        }
        if (route === `/v1/orgs/${orgId}/members/${memberAId}` && options?.method === 'GET') {
          return {
            membershipId: memberAId,
            accountId: '11111111-1111-4111-8111-111111111111',
            displayName: 'Alice Director',
            resolvedDisplayName: 'Alice Director',
            canonicalEmail: 'alice.secret@studio.example',
            designation: 'Confidential Lead Producer',
            phone: '+44-555-0199',
            avatarUrl: null,
            extension: '401',
            employeeId: 'EMP-901',
            profileRevision: 1,
            isCurrentUser: true,
            isPrimaryOwner: false,
            role: 'admin',
            teams: [{ teamId, name: 'Finishing', archivedAtIso: null }],
            editableFields: ['displayName', 'designation', 'phone', 'avatarUrl', 'extension', 'employeeId'],
            canLeaveOrganisation: true,
          };
        }
        if (route === `/v1/orgs/${orgId}/teams` && options?.method === 'GET') {
          return {
            teams: [
              {
                teamId,
                orgId,
                name: 'Finishing',
                activeMemberCount: 1,
                archivedAtIso: null,
                rowRevision: 1,
              },
            ],
          };
        }
        if (route === `/v1/orgs/${orgId}/teams/${teamId}` && options?.method === 'GET') {
          return {
            teamId,
            orgId,
            name: 'Finishing',
            archivedAtIso: null,
            rowRevision: 1,
            members: [
              {
                membershipId: memberAId,
                accountId: '11111111-1111-4111-8111-111111111111',
                displayName: 'Alice Director',
                resolvedDisplayName: 'Alice Director',
                designation: 'Confidential Lead Producer',
                avatarUrl: null,
                isCurrentUser: true,
              },
            ],
            linkedProjects: [],
          };
        }
        if (route === `/v1/orgs/${orgId}/leave` && options?.method === 'POST') {
          return {
            offboarded: true,
            impact: {
              targetMembershipId: memberAId,
              targetDisplayName: 'Alice Director',
              targetRole: 'admin',
              activeTeamNames: ['Finishing'],
              removedProjectTeamCount: 0,
              revokedDirectGrantCount: 0,
              affectedTasks: {
                soleAssigneeBecomingUnassignedCount: 0,
                multiAssigneeRemainingCount: 0,
                teamDynamicRecalculatedCount: 0,
                integrationStatus: 'contract_fixture_ready',
              },
              affectedMeetings: {
                futureItemsFlaggedForReviewCount: 0,
                externalInvitationsUntouched: true,
                integrationStatus: 'contract_fixture_ready',
              },
              sharedRecordsPreserved: true,
              accountRemainsIntact: true,
            },
          };
        }
        throw new Error(`Unexpected transport call: ${route} ${options?.method}`);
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
      getProjectAccessForCurrentAccount: async () => 'full',
      getNetworkOfflineState: () => offline,
      getOrgDisplayName: () => authCoordinator.getOrgDisplayName(),
    });
    const sender = 'http://localhost:5173/index.html';

    // 1. Sign in online and hydrate People/Teams local cache
    await broker.dispatch(
      DESKTOP_IPC_CHANNELS.AUTH_SIGN_IN_EMAIL,
      { email: 'alice.secret@studio.example', password: 'StrongPassword1!' },
      sender,
    );

    await broker.dispatch(DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND, { action: 'list_members', orgId }, sender);
    await broker.dispatch(
      DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND,
      { action: 'get_member', orgId, membershipId: memberAId },
      sender,
    );
    await broker.dispatch(DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND, { action: 'list_teams', orgId }, sender);
    await broker.dispatch(
      DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND,
      { action: 'get_team', orgId, teamId },
      sender,
    );

    // Inspect SQLite DB files on disk to verify AEAD encryption protects Member email/designation/phone at rest
    const walkFiles = (root: string): string[] => {
      const entries = readdirSync(root, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) {
          files.push(...walkFiles(full));
        } else {
          files.push(full);
        }
      }
      return files;
    };
    const dbFiles = walkFiles(dir).filter((f) => f.endsWith('.db') || f.endsWith('.sqlite'));
    expect(dbFiles.length).toBeGreaterThan(0);
    for (const dbFile of dbFiles) {
      if (existsSync(dbFile)) {
        const raw = readFileSync(dbFile);
        expect(raw.includes('Confidential Lead Producer')).toBe(false);
        expect(raw.includes('alice.secret@studio.example')).toBe(false);
        expect(raw.includes('EMP-901')).toBe(false);
      }
    }

    // 2. Switch offline -> cached directory, search filter, Member Details, and Teams remain readable
    offline = true;
    const offlineFiltered = (await broker.dispatch(
      DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND,
      { action: 'list_members', orgId, search: 'Lighting' },
      sender,
    )) as { members: Array<{ membershipId: string }> };
    expect(offlineFiltered.members.map((m) => m.membershipId)).toEqual([memberBId]);

    const offlineDetails = (await broker.dispatch(
      DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND,
      { action: 'get_member', orgId, membershipId: memberAId },
      sender,
    )) as { canonicalEmail: string; employeeId: string };
    expect(offlineDetails.canonicalEmail).toBe('alice.secret@studio.example');
    expect(offlineDetails.employeeId).toBe('EMP-901');

    const offlineTeam = (await broker.dispatch(
      DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND,
      { action: 'get_team', orgId, teamId },
      sender,
    )) as { name: string };
    expect(offlineTeam.name).toBe('Finishing');

    // 3. Offline blocks sensitive/authoritative writes and administrative reads immediately
    for (const cmd of [
      { action: 'update_member_profile', orgId, membershipId: memberAId, patch: { displayName: 'X' } },
      { action: 'invite_member', orgId, email: 'new@studio.example' },
      { action: 'change_member_role', orgId, membershipId: memberBId, targetRole: 'admin' },
      { action: 'offboard_member', orgId, membershipId: memberBId },
      { action: 'leave_organisation', orgId },
      { action: 'create_team', orgId, name: 'Offline Team' },
      { action: 'archive_team', orgId, teamId },
      { action: 'list_manage_members', orgId },
    ] as const) {
      await expect(
        broker.dispatch(DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND, cmd, sender),
      ).rejects.toThrow(/offline/i);
    }

    // 4. Untrusted renderer origin is rejected on PEOPLE_COMMAND
    await expect(
      broker.dispatch(
        DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND,
        { action: 'list_members', orgId },
        'https://untrusted.example/index.html',
      ),
    ).rejects.toThrow(/untrusted/i);

    // 5. Going online and leaving Organisation immediately locks local cache & wipes offline readability
    offline = false;
    await broker.dispatch(
      DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND,
      { action: 'leave_organisation', orgId },
      sender,
    );
    expect(localData.isUnlocked).toBe(false);

    // Signing in as another account starts with an isolated DB (no cached Alice records leaked)
    await broker.dispatch(
      DESKTOP_IPC_CHANNELS.AUTH_SIGN_IN_EMAIL,
      { email: 'second@studio.example', password: 'Password2!' },
      sender,
    );
    offline = true;
    await expect(
      broker.dispatch(DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND, { action: 'list_members', orgId }, sender),
    ).rejects.toThrow(/not been synced/i);

    offline = false;
    await authCoordinator.signOut();
  });
});
