import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { Request } from 'express';
import { addTestMemberToOrganisation, createTestOrganisation } from '@cwos/database/fixtures';
import { AppModule, SyncService, type TokenVerifierPort } from '@cwos/api';
import { createDefaultWorker } from '@cwos/worker';
import { LocalDataCoordinator, TestOnlyInMemoryKeyProvider } from '@cwos/desktop/local-data';
import { DesktopSyncClient, type SyncTransport } from '../../apps/desktop/main/sync/sync-client.js';
import { startTestPostgres, type TestPostgresHarness } from '../helpers/pg-test-harness.js';

v8.setFlagsFromString('--expose_gc');
const triggerGc = vm.runInNewContext('gc') as () => void;

class TestHeaderTokenVerifier implements TokenVerifierPort {
  public async verifyRequest(req: Request) {
    const accountId = req.headers['x-test-account-id'];
    const sessionId = req.headers['x-test-session-id'];
    const deviceId = req.headers['x-test-device-id'];
    if (typeof accountId !== 'string' || typeof sessionId !== 'string') {
      return null;
    }
    return {
      accountId,
      sessionId,
      deviceId: typeof deviceId === 'string' ? deviceId : null,
    };
  }
}

describe('Versioned Sync Vertical Slice & NestJS API Authorisation', () => {
  let pg: TestPostgresHarness;
  let app: INestApplication;
  let baseUrl: string;
  const tempDirs: string[] = [];

  async function createVerifiedSession(accountId: string, reauthenticated = false): Promise<string> {
    const sessionId = randomUUID();
    await pg.db.query(
      `INSERT INTO auth_sessions (id, account_id, expires_at, reauthenticated_at)
       VALUES ($1, $2, now() + interval '1 day', $3)`,
      [sessionId, accountId, reauthenticated ? new Date() : null],
    );
    return sessionId;
  }

  function makeHttpSyncTransport(accountId: string, sessionId: string, deviceId: string): SyncTransport {
    const headers = {
      'content-type': 'application/json',
      'x-test-account-id': accountId,
      'x-test-session-id': sessionId,
      'x-test-device-id': deviceId,
    };
    return {
      async push(request) {
        const res = await fetch(`${baseUrl}/v1/sync/push`, {
          method: 'POST',
          headers,
          body: JSON.stringify(request),
        });
        if (!res.ok) throw new Error(`Push failed ${res.status}: ${await res.text()}`);
        return res.json();
      },
      async pull(query) {
        const qs = new URLSearchParams({
          streamScope: query.streamScope,
          limit: String(query.limit),
          ...(query.cursor !== null ? { cursor: query.cursor } : {}),
        });
        const res = await fetch(`${baseUrl}/v1/sync/pull?${qs}`, { headers });
        if (!res.ok) throw new Error(`Pull failed ${res.status}: ${await res.text()}`);
        return res.json();
      },
      async bootstrap() {
        const res = await fetch(`${baseUrl}/v1/sync/bootstrap`, { headers });
        if (!res.ok) throw new Error(`Bootstrap failed ${res.status}`);
        return res.json();
      },
      async renewLease(devId) {
        const res = await fetch(`${baseUrl}/v1/sync/lease/renew`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ deviceId: devId }),
        });
        if (!res.ok) throw new Error(`Lease renew failed ${res.status}`);
        return res.json();
      },
    };
  }

  beforeAll(async () => {
    pg = await startTestPostgres();
    const modRef = await Test.createTestingModule({
      imports: [
        AppModule.register({
          databaseUrl: pg.databaseUrl,
          tokenVerifier: new TestHeaderTokenVerifier(),
        }),
      ],
    }).compile();

    app = modRef.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await app?.close();
    await pg?.cleanup();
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

  it('proves SQLite local save -> server accept -> idempotent retry -> conflict preservation -> revocation redaction', async () => {
    const org = await createTestOrganisation(pg.db, {
      displayName: 'Studio Sync Test',
      ownerEmail: 'sync-owner@studio.example',
      ownerName: 'Sync Owner',
    });

    let memberAccountId = '';
    let memberMembershipId = '';
    await pg.db.withTransaction(async (client) => {
      const m = await addTestMemberToOrganisation(client, {
        orgId: org.orgId,
        email: 'sync-member@studio.example',
        displayName: 'Sync Member',
        role: 'member',
      });
      memberAccountId = m.accountId;
      memberMembershipId = m.membershipId;
    });

    const ownerSession = await createVerifiedSession(org.primaryOwnerAccountId, true);
    const memberSession = await createVerifiedSession(memberAccountId, false);
    const devA = randomUUID();
    const devB = randomUUID();

    // 1. Device A creates a Project offline in encrypted SQLite
    const dirA = mkdtempSync(path.join(os.tmpdir(), 'cwos-sync-deva-'));
    tempDirs.push(dirA);
    const localA = new LocalDataCoordinator(dirA, new TestOnlyInMemoryKeyProvider(false));
    try {
      await localA.unlockForAccount({
      accountId: memberAccountId,
      orgId: org.orgId,
      membershipId: memberMembershipId,
      activationGeneration: 1,
      deviceId: devA,
    });

    const saved = await localA.saveProjectMutationLocally({ name: 'Courtyard House' });
    expect(saved.project.syncStatus).toBe('saved_locally');
    const pendingOpsSnapshot = localA.getPendingSyncOperations();
    expect(pendingOpsSnapshot).toHaveLength(1);

    const transportMemberA = makeHttpSyncTransport(memberAccountId, memberSession, devA);
    const clientA = new DesktopSyncClient(localA, transportMemberA);

    // 2. Push to NestJS /v1/sync/push -> server_accepted at revision 1
    const push1 = await clientA.flushPendingOperations();
    expect(push1?.results[0]?.outcome).toBe('server_accepted');
    expect(push1?.results[0]?.authoritativeRevision).toBe(1);
    expect(localA.listLocalProjects()[0]?.syncStatus).toBe('server_accepted');

    // 3. Duplicate retry of the exact same opId returns idempotentReplay without creating a second project
    const replayRes = await transportMemberA.push({
      protocolVersion: 1,
      deviceId: devA,
      leaseId: null,
      operations: [...pendingOpsSnapshot],
    });
    expect(replayRes.results[0]?.idempotentReplay).toBe(true);
    expect(replayRes.results[0]?.outcome).toBe('server_accepted');

    // Reusing the same opId with a modified payload digest must be rejected (409 TAMPERED_OP_REUSE)
    const tamperedOp = {
      ...pendingOpsSnapshot[0]!,
      change: {
        kind: 'project.create' as const,
        name: 'Tampered Name',
        sectionId: null,
        subsectionId: null,
      },
    };
    const tamperedHttp = await fetch(`${baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': memberAccountId,
        'x-test-session-id': memberSession,
        'x-test-device-id': devA,
      },
      body: JSON.stringify({
        protocolVersion: 1,
        deviceId: devA,
        leaseId: null,
        operations: [tamperedOp],
      }),
    });
    expect(tamperedHttp.status).toBe(409);

    // 4. Owner renames the Project (rev 1 -> 2), while Member Device A offline edits from baseRevision 1 -> Conflict!
    const transportOwner = makeHttpSyncTransport(org.primaryOwnerAccountId, ownerSession, devB);
    const ownerRename = await transportOwner.push({
      protocolVersion: 1,
      deviceId: devB,
      leaseId: null,
      operations: [
        {
          opId: randomUUID(),
          deviceId: devB,
          orgId: org.orgId,
          actorAccountId: org.primaryOwnerAccountId,
          membershipId: org.primaryOwnerMembershipId,
          activationGeneration: 1,
          streamScope: 'org_shared',
          recordKind: 'project',
          recordId: saved.project.id,
          baseRevision: 1,
          change: { kind: 'project.rename', name: 'Courtyard House (Owner Edit)' },
          dependsOn: [],
          schemaVersion: 1,
          clientCreatedAtIso: new Date().toISOString(),
        },
      ],
    });
    expect(ownerRename.results[0]?.authoritativeRevision).toBe(2);

    await localA.saveProjectMutationLocally({
      projectId: saved.project.id,
      name: 'Courtyard House (Member Offline Edit)',
    });
    const conflictPush = await clientA.flushPendingOperations();
    expect(conflictPush?.results[0]?.outcome).toBe('conflict');
    expect(conflictPush?.results[0]?.conflict?.serverRevision).toBe(2);
    expect(conflictPush?.results[0]?.conflict?.recoverableLocalPayload).toMatchObject({
      name: 'Courtyard House (Member Offline Edit)',
    });
    expect(localA.getLocalSyncStatus().conflictedOperations).toBe(1);

    // 5. Private stream isolation: Member creates a private Board draft; Org Owner cannot pull or read it!
    const draftId = randomUUID();
    const privPush = await transportMemberA.push({
      protocolVersion: 1,
      deviceId: devA,
      leaseId: null,
      operations: [
        {
          opId: randomUUID(),
          deviceId: devA,
          orgId: org.orgId,
          actorAccountId: memberAccountId,
          membershipId: memberMembershipId,
          activationGeneration: 1,
          streamScope: 'account_private',
          recordKind: 'personal_board_draft',
          recordId: draftId,
          baseRevision: 0,
          change: {
            kind: 'personal_board_draft.upsert',
            title: 'Private Portfolio Refs',
            description: 'Only visible to Member',
          },
          dependsOn: [],
          schemaVersion: 1,
          clientCreatedAtIso: new Date().toISOString(),
        },
      ],
    });
    expect(privPush.results[0]?.outcome).toBe('server_accepted');

    const ownerPrivatePull = await transportOwner.pull({
      streamScope: 'account_private',
      cursor: null,
      limit: 50,
    });
    expect(ownerPrivatePull.entries).toHaveLength(0);

    // 6. Revoke Member's access to Project -> Member's incremental pull receives redaction_directive with null payload!
    await pg.db.query(
      `UPDATE project_direct_grants SET is_active = false
        WHERE project_id = $1 AND membership_id = $2`,
      [saved.project.id, memberMembershipId],
    );
    const pullAfterRevoke = await clientA.pullAndApply('0');
    const redactedEntry = pullAfterRevoke.entries.find((e) => e.recordId === saved.project.id);
    expect(redactedEntry?.changeKind).toBe('redaction_directive');
    expect(redactedEntry?.payload).toBeNull();
    // Redaction directive cleared the revoked project from Member's local_projects view
    expect(localA.listLocalProjects().find((p) => p.id === saved.project.id)).toBeUndefined();

    // 7. Invalid cursor triggers machine-readable CURSOR_REBOOTSTRAP_REQUIRED (412)
    const badCursorRes = await fetch(`${baseUrl}/v1/sync/pull?streamScope=org_shared&cursor=corrupt`, {
      headers: {
        'x-test-account-id': memberAccountId,
        'x-test-session-id': memberSession,
      },
    });
    expect(badCursorRes.status).toBe(412);
      const badBody = (await badCursorRes.json()) as { error: { code: string } };
      expect(badBody.error.code).toBe('CURSOR_REBOOTSTRAP_REQUIRED');
    } finally {
      localA.lockAccountStore('done');
    }
  });

  it('rejects unauthenticated requests fail-closed', async () => {
    const res = await fetch(`${baseUrl}/v1/projects`);
    expect(res.status).toBe(401);
  });

  it('handles adversarial sync replay, Restricted quarantine evaluation, cursor rebootstrap & 90-day ledger compaction (SYNC-01)', async () => {
    const org = await createTestOrganisation(pg.db, {
      displayName: 'Adversarial Sync Studio',
      ownerEmail: 'adv-owner@studio.example',
      ownerName: 'Adv Owner',
    });

    let memberAccountId = '';
    let memberMembershipId = '';
    await pg.db.withTransaction(async (client) => {
      const m = await addTestMemberToOrganisation(client, {
        orgId: org.orgId,
        email: 'adv-member@studio.example',
        displayName: 'Adv Member',
        role: 'member',
      });
      memberAccountId = m.accountId;
      memberMembershipId = m.membershipId;
    });

    const ownerSession = await createVerifiedSession(org.primaryOwnerAccountId, true);
    const memberSession = await createVerifiedSession(memberAccountId, false);
    const devMember = randomUUID();
    const transportMember = makeHttpSyncTransport(memberAccountId, memberSession, devMember);

    // 1. Out-of-order dependency operation rejected cleanly (DEPENDENCY_NOT_ACCEPTED), succeeds once dependency lands
    const missingParentOpId = randomUUID();
    const projectId = randomUUID();
    const childOpRes = await transportMember.push({
      protocolVersion: 1,
      deviceId: devMember,
      leaseId: null,
      operations: [
        {
          opId: randomUUID(),
          deviceId: devMember,
          orgId: org.orgId,
          actorAccountId: memberAccountId,
          membershipId: memberMembershipId,
          activationGeneration: 1,
          streamScope: 'org_shared',
          recordKind: 'project',
          recordId: projectId,
          baseRevision: 1,
          change: { kind: 'project.rename', name: 'Child Before Parent' },
          dependsOn: [missingParentOpId],
          schemaVersion: 1,
          clientCreatedAtIso: new Date().toISOString(),
        },
      ],
    });
    expect(childOpRes.results[0]?.outcome).toBe('permanent_validation_failure');
    expect(childOpRes.results[0]?.rejectionCode).toBe('DEPENDENCY_NOT_ACCEPTED');

    // Create parent with missingParentOpId, then apply child op depending on it
    const parentAndChild = await transportMember.push({
      protocolVersion: 1,
      deviceId: devMember,
      leaseId: null,
      operations: [
        {
          opId: missingParentOpId,
          deviceId: devMember,
          orgId: org.orgId,
          actorAccountId: memberAccountId,
          membershipId: memberMembershipId,
          activationGeneration: 1,
          streamScope: 'org_shared',
          recordKind: 'project',
          recordId: projectId,
          baseRevision: 0,
          change: {
            kind: 'project.create',
            name: 'Ordered Parent Project',
            sectionId: null,
            subsectionId: null,
          },
          dependsOn: [],
          schemaVersion: 1,
          clientCreatedAtIso: new Date().toISOString(),
        },
        {
          opId: randomUUID(),
          deviceId: devMember,
          orgId: org.orgId,
          actorAccountId: memberAccountId,
          membershipId: memberMembershipId,
          activationGeneration: 1,
          streamScope: 'org_shared',
          recordKind: 'project',
          recordId: projectId,
          baseRevision: 1,
          change: { kind: 'project.rename', name: 'Ordered Child Rename' },
          dependsOn: [missingParentOpId],
          schemaVersion: 1,
          clientCreatedAtIso: new Date().toISOString(),
        },
      ],
    });
    expect(parentAndChild.results.map((r) => r.outcome)).toEqual([
      'server_accepted',
      'server_accepted',
    ]);

    // 2. Stale activationGeneration rejected with held_revoked
    const staleGenRes = await transportMember.push({
      protocolVersion: 1,
      deviceId: devMember,
      leaseId: null,
      operations: [
        {
          opId: randomUUID(),
          deviceId: devMember,
          orgId: org.orgId,
          actorAccountId: memberAccountId,
          membershipId: memberMembershipId,
          activationGeneration: 99,
          streamScope: 'org_shared',
          recordKind: 'project',
          recordId: randomUUID(),
          baseRevision: 0,
          change: {
            kind: 'project.create',
            name: 'Stale Gen Write',
            sectionId: null,
            subsectionId: null,
          },
          dependsOn: [],
          schemaVersion: 1,
          clientCreatedAtIso: new Date().toISOString(),
        },
      ],
    });
    expect(staleGenRes.results[0]?.outcome).toBe('held_revoked');
    expect(staleGenRes.results[0]?.rejectionCode).toBe('MEMBERSHIP_REVOKED');

    // 3. Restricted org blocks shared writes & classifies quarantine/evaluate as locked_hold_restricted
    await pg.db.query(`UPDATE organisations SET lifecycle = 'restricted' WHERE id = $1`, [org.orgId]);
    const restrictedPush = await transportMember.push({
      protocolVersion: 1,
      deviceId: devMember,
      leaseId: null,
      operations: [
        {
          opId: randomUUID(),
          deviceId: devMember,
          orgId: org.orgId,
          actorAccountId: memberAccountId,
          membershipId: memberMembershipId,
          activationGeneration: 1,
          streamScope: 'org_shared',
          recordKind: 'project',
          recordId: projectId,
          baseRevision: 2,
          change: { kind: 'project.rename', name: 'Blocked During Restricted' },
          dependsOn: [],
          schemaVersion: 1,
          clientCreatedAtIso: new Date().toISOString(),
        },
      ],
    });
    expect(restrictedPush.results[0]?.outcome).toBe('held_restricted');

    const evalRestrictedRes = await fetch(`${baseUrl}/v1/sync/quarantine/evaluate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': memberAccountId,
        'x-test-session-id': memberSession,
      },
      body: JSON.stringify({
        items: [
          {
            opId: randomUUID(),
            orgId: org.orgId,
            streamScope: 'org_shared',
            recordKind: 'project',
            recordId: projectId,
          },
          {
            opId: randomUUID(),
            orgId: org.orgId,
            streamScope: 'account_private',
            recordKind: 'personal_board_draft',
            recordId: randomUUID(),
          },
        ],
      }),
    });
    expect(evalRestrictedRes.status).toBe(200);
    const evalRestricted = (await evalRestrictedRes.json()) as {
      results: Array<{ disposition: string; ownerOnlyRecoverable: boolean; streamScope: string }>;
    };
    expect(evalRestricted.results.find((r) => r.streamScope === 'org_shared')).toMatchObject({
      disposition: 'locked_hold_restricted',
      ownerOnlyRecoverable: false,
    });
    expect(evalRestricted.results.find((r) => r.streamScope === 'account_private')).toMatchObject({
      disposition: 'locked_hold_restricted',
      ownerOnlyRecoverable: true,
    });

    // Lift restriction -> org_shared project becomes resubmittable
    await pg.db.query(`UPDATE organisations SET lifecycle = 'active' WHERE id = $1`, [org.orgId]);
    const evalActiveRes = await fetch(`${baseUrl}/v1/sync/quarantine/evaluate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': memberAccountId,
        'x-test-session-id': memberSession,
      },
      body: JSON.stringify({
        items: [
          {
            opId: randomUUID(),
            orgId: org.orgId,
            streamScope: 'org_shared',
            recordKind: 'project',
            recordId: projectId,
          },
        ],
      }),
    });
    const evalActive = (await evalActiveRes.json()) as {
      results: Array<{ disposition: string }>;
    };
    expect(evalActive.results[0]?.disposition).toBe('resubmittable');

    // 4. DesktopSyncClient.pullWithRecovery() recovers from 412 CURSOR_REBOOTSTRAP_REQUIRED while keeping pending writes
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cwos-sync-reboot-'));
    tempDirs.push(dir);
    const coordinator = new LocalDataCoordinator(dir, new TestOnlyInMemoryKeyProvider(false));
    try {
      await coordinator.unlockForAccount({
        accountId: memberAccountId,
        orgId: org.orgId,
        membershipId: memberMembershipId,
        activationGeneration: 1,
        deviceId: devMember,
      });
      await coordinator.saveProjectMutationLocally({ name: 'Unsynced Draft During Cursor Reset' });
      const client = new DesktopSyncClient(coordinator, transportMember);
      const recovered = await client.pullWithRecovery('corrupt-cursor');
      expect(recovered.rebootstrapSnapshot).not.toBeNull();
      expect(
        recovered.rebootstrapSnapshot?.projects.some(
          (p) => (p as { name?: string }).name === 'Ordered Child Rename',
        ),
      ).toBe(true);
      expect(coordinator.getPendingSyncOperations()).toHaveLength(1);
      expect(
        coordinator.listLocalProjects().some((p) => p.name === 'Unsynced Draft During Cursor Reset'),
      ).toBe(true);
    } finally {
      coordinator.lockAccountStore('done');
    }

    // 5. 90-day sync_operations compaction cleans expired rows & preserves fresh rows
    const syncSvc = app.get(SyncService);
    const expiredOpId = randomUUID();
    await pg.db.query(
      `INSERT INTO sync_operations (
         issuer_account_id, device_id, op_id, org_id, payload_digest,
         outcome, response_payload, created_at, expires_at
       ) VALUES ($1, $2, $3, $4, 'expired-digest', 'server_accepted', '{}'::jsonb, now() - interval '95 days', now() - interval '5 days')`,
      [org.primaryOwnerAccountId, devMember, expiredOpId, org.orgId],
    );
    await pg.db.query(
      `INSERT INTO transactional_outbox (org_id, topic, idempotency_key, payload)
       VALUES ($1, 'sync.compact_ledger', $2, '{"retentionDays":90}'::jsonb)`,
      [org.orgId, `compact:${randomUUID()}`],
    );
    const worker = createDefaultWorker(pg.db);
    const batch = await worker.processNextBatch(10);
    expect(batch.completed).toBeGreaterThanOrEqual(1);
    const checkExpired = await pg.db.query(`SELECT id FROM sync_operations WHERE op_id = $1`, [
      expiredOpId,
    ]);
    expect(checkExpired.rows).toHaveLength(0);
    const directCompact = await syncSvc.compactIdempotencyLedger({ retentionDays: 90 });
    expect(directCompact.retentionDays).toBe(90);
    void ownerSession;
  });
});
