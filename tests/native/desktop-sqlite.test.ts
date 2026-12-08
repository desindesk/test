import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';

v8.setFlagsFromString('--expose_gc');
const triggerGc = vm.runInNewContext('gc') as () => void;
import {
  LocalDataCoordinator,
  TestOnlyInMemoryKeyProvider,
  assertDeviceLocalSqlitePath,
  openEncryptedSqliteDatabase,
} from '@cwos/desktop/local-data';

describe('Desktop Encrypted SQLite Coordinator (T-DESK-01 / SEC-OFF-01 / OPS-01)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cwos-sqlite-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      // Allow V8 finalizers on Windows so libsql Statement wrappers release file locks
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

  it('rejects SMB/NAS paths for SQLite database storage', () => {
    expect(() => assertDeviceLocalSqlitePath('\\\\studio-nas\\projects\\cwos.db')).toThrow(
      /NAS or SMB/,
    );
    expect(() => assertDeviceLocalSqlitePath('smb://nas.local/share/cwos.db')).toThrow(
      /NAS or SMB/,
    );
  });

  it('fails closed when OS encryption key backend is unavailable (never downgrades to plaintext)', async () => {
    const dir = makeTempDir();
    const coordinator = new LocalDataCoordinator(dir, new TestOnlyInMemoryKeyProvider(true));
    await expect(
      coordinator.unlockForAccount({
        accountId: 'acc-1',
        orgId: 'org-1',
        membershipId: 'mem-1',
        activationGeneration: 1,
        deviceId: 'dev-1',
      }),
    ).rejects.toThrow(/unavailable/i);
    expect(coordinator.isUnlocked).toBe(false);
  });

  it('encrypts SQLite pages at rest and rejects wrong keys', async () => {
    const dir = makeTempDir();
    const keyProvider = new TestOnlyInMemoryKeyProvider(false);
    const coordinator = new LocalDataCoordinator(dir, keyProvider);
    await coordinator.unlockForAccount({
      accountId: 'acc-1',
      orgId: 'org-1',
      membershipId: 'mem-1',
      activationGeneration: 1,
      deviceId: 'dev-1',
    });

    const saved = await coordinator.saveProjectMutationLocally({ name: 'Confidential Villa' });
    expect(saved.project.syncStatus).toBe('saved_locally');

    const dbPath = coordinator.getAccountDatabasePath('acc-1');
    coordinator.lockAccountStore('test_inspect');
    expect(coordinator.hasKeyMaterialInMemory()).toBe(false);

    // Raw file bytes on disk must NOT contain plaintext SQLite header, table names, or record title (page-level encryption!)
    const rawBuffer = readFileSync(dbPath);
    expect(rawBuffer.subarray(0, 15).toString('utf8')).not.toBe('SQLite format 3');
    const rawContent = rawBuffer.toString('utf8');
    expect(rawContent).not.toContain('Confidential Villa');
    expect(rawContent).not.toContain('local_projects');

    // Wrong 256-bit key must fail page decryption immediately
    const wrongKey = 'f'.repeat(64);
    expect(() => openEncryptedSqliteDatabase(dbPath, wrongKey, 'acc-1')).toThrow();

    // Correct key re-unlocks seamlessly across lock/unlock cycles on the same encrypted DB
    await coordinator.unlockForAccount({
      accountId: 'acc-1',
      orgId: 'org-1',
      membershipId: 'mem-1',
      activationGeneration: 1,
      deviceId: 'dev-1',
    });
    expect(coordinator.listLocalProjects().map((p) => p.name)).toContain('Confidential Villa');
    coordinator.lockAccountStore('done');
  });

  it('rolls back record + draft + pending operation atomically on simulated crash', async () => {
    const dir = makeTempDir();
    const coordinator = new LocalDataCoordinator(dir, new TestOnlyInMemoryKeyProvider(false));
    await coordinator.unlockForAccount({
      accountId: 'acc-1',
      orgId: 'org-1',
      membershipId: 'mem-1',
      activationGeneration: 1,
      deviceId: 'dev-1',
    });

    await expect(
      coordinator.saveProjectMutationLocally({
        name: 'Crashed Mid Transaction',
        simulatedCrashAfterWrite: true,
      }),
    ).rejects.toThrow('SIMULATED_MID_TRANSACTION_CRASH');

    expect(coordinator.listLocalProjects()).toHaveLength(0);
    expect(coordinator.getPendingSyncOperations()).toHaveLength(0);
    coordinator.lockAccountStore('done');
  });

  it('quarantines pending writes on known revocation and isolates accounts on switch', async () => {
    const dir = makeTempDir();
    const keyProvider = new TestOnlyInMemoryKeyProvider(false);
    const coordinator = new LocalDataCoordinator(dir, keyProvider);

    await coordinator.unlockForAccount({
      accountId: 'acc-a',
      orgId: 'org-1',
      membershipId: 'mem-a',
      activationGeneration: 1,
      deviceId: 'dev-1',
    });

    const nowIso = new Date().toISOString();
    await coordinator.storeOfflineLease({
      leaseId: 'lease-a',
      accountId: 'acc-a',
      orgId: 'org-1',
      membershipId: 'mem-a',
      activationGeneration: 1,
      deviceId: 'dev-1',
      issuedAtIso: nowIso,
      expiresAtIso: new Date(Date.now() + 14 * 86400 * 1000).toISOString(),
      entitlementVerifiedThroughIso: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
      authorizationEpoch: 1,
      signatureKeyId: 'k1',
    });

    await coordinator.saveProjectMutationLocally({ name: 'Account A Offline Project' });
    await coordinator.markKnownRevocation(1);

    const quarantined = coordinator.getQuarantinedEntries();
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]?.reason).toBe('known_revocation');
    expect(coordinator.getPendingSyncOperations()).toHaveLength(0);

    // Switch to Account B: Account A store closes, Account B sees zero Account A data
    await coordinator.unlockForAccount({
      accountId: 'acc-b',
      orgId: 'org-1',
      membershipId: 'mem-b',
      activationGeneration: 1,
      deviceId: 'dev-1',
    });
    expect(coordinator.listLocalProjects()).toHaveLength(0);
    expect(coordinator.getQuarantinedEntries()).toHaveLength(0);
    coordinator.lockAccountStore('done');
  });

  it('classifies REC-01 quarantine recovery: owner-only for account_private vs locked for org_shared', async () => {
    const dir = makeTempDir();
    const coordinator = new LocalDataCoordinator(dir, new TestOnlyInMemoryKeyProvider(false));
    await coordinator.unlockForAccount({
      accountId: 'acc-rec',
      orgId: 'org-1',
      membershipId: 'mem-rec',
      activationGeneration: 1,
      deviceId: 'dev-rec',
    });

    await coordinator.saveProjectMutationLocally({ name: 'Revoked Shared Project Edit' });
    await coordinator.savePersonalBoardDraftLocally({
      title: 'Private Portfolio Idea',
      description: 'Owned strictly by acc-rec',
    });
    await coordinator.markKnownRevocation(1);

    const report = coordinator.getQuarantinedRecoveryReport();
    expect(report).toHaveLength(2);
    const sharedItem = report.find((r) => r.streamScope === 'org_shared');
    const privateItem = report.find((r) => r.streamScope === 'account_private');
    expect(sharedItem?.ownerOnlyRecoverable).toBe(false);
    expect(privateItem?.ownerOnlyRecoverable).toBe(true);

    // Owner cannot bypass server revocation lock to extract shared Org edit as personal
    await expect(
      coordinator.recoverPersonalQuarantinedEntry(sharedItem!.quarantineId),
    ).rejects.toThrow(/without server authorization/i);

    // Owner CAN recover personal private draft without org re-authorization
    const recovered = await coordinator.recoverPersonalQuarantinedEntry(privateItem!.quarantineId);
    expect(recovered.recordKind).toBe('personal_board_draft');
    expect(recovered.recoveredPayload).toMatchObject({
      kind: 'personal_board_draft.upsert',
      title: 'Private Portfolio Idea',
    });

    coordinator.lockAccountStore('done');
  });
});
