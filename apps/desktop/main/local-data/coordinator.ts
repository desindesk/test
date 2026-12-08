import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  DomainError,
  type OfflineWorkspaceLease,
  type StorageProviderKind,
  evaluateOfflineLease,
} from '@cwos/domain';
import type {
  SyncBootstrapResponse,
  SyncDeltaEntry,
  SyncOperation,
  SyncOperationState,
  SyncPushOperationResult,
} from '@cwos/sync-contracts';
import type { LocalProjectRecordView, LocalSyncStatus } from '@cwos/desktop-contracts';
import type { AccountKeyProvider } from '../auth/key-manager.js';
import { runLocalSqliteMigrations } from './migrations.js';
import { openEncryptedSqliteDatabase, type SqliteDbHandle } from './sqlite-engine.js';

export interface ActiveLocalSession {
  readonly accountId: string;
  readonly orgId: string;
  readonly membershipId: string;
  readonly activationGeneration: number;
  readonly deviceId: string;
}

interface StoredLeaseEnvelope {
  readonly lease: OfflineWorkspaceLease;
  readonly knownRevokedAtEpoch: number | null;
  readonly orgKnownRestricted: boolean;
  readonly lastObservedDeviceMs: number;
}

interface StoredPendingOpEnvelope {
  readonly deviceId: string;
  readonly orgId: string;
  readonly actorAccountId: string;
  readonly membershipId: string;
  readonly activationGeneration: number;
  readonly streamScope: 'org_shared' | 'account_private';
  readonly recordKind: SyncOperation['recordKind'];
  readonly baseRevision: number;
  readonly change: SyncOperation['change'];
  readonly dependsOn: readonly string[];
  readonly schemaVersion: number;
  readonly authoritativeRevision: number | null;
  readonly conflict: SyncPushOperationResult['conflict'];
  readonly rejectionCode: string | null;
  readonly rejectionMessage: string | null;
}

/**
 * Main-coordinated single-writer SQLite persistence service (Prompt §10, Tech §40.2).
 * - Account-isolated database files + AES-256-GCM AEAD encryption via OS-backed DEK.
 * - Serialised transaction queue prevents multi-writer corruption.
 * - Atomically commits record materialisation + draft revision + pending op + dependencies.
 * - Locks and quarantines revoked/expired data without discarding unsynchronised user edits.
 */
export class LocalDataCoordinator {
  private db: SqliteDbHandle | null = null;
  private activeSession: ActiveLocalSession | null = null;
  private activeKeyHex: string | null = null;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly baseUserDataDir: string,
    private readonly keyProvider: AccountKeyProvider,
  ) {}

  public get isUnlocked(): boolean {
    return this.db !== null && this.activeSession !== null;
  }

  public get session(): ActiveLocalSession | null {
    return this.activeSession;
  }

  public async unlockForAccount(session: ActiveLocalSession): Promise<void> {
    if (this.activeSession && this.activeSession.accountId !== session.accountId) {
      this.lockAccountStore('account_switch');
    }

    const accountDir = path.join(this.baseUserDataDir, 'accounts', session.accountId);
    mkdirSync(accountDir, { recursive: true });
    const dbPath = path.join(accountDir, 'cwos-local.db');

    const keyHex = await this.keyProvider.getOrCreateAccountDbKeyHex(session.accountId);
    const handle = openEncryptedSqliteDatabase(dbPath, keyHex, session.accountId);
    runLocalSqliteMigrations(handle);

    this.db = handle;
    this.activeSession = session;
    this.activeKeyHex = keyHex;
  }

  /**
   * Immediately locks protected local records and wipes in-memory key material on
   * sign-out, account switching, lease expiration, or known revocation (Prompt §12, §23).
   */
  public lockAccountStore(_reason: string): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.activeSession = null;
    this.activeKeyHex = null;
  }

  private enqueueWrite<T>(fn: (db: SqliteDbHandle, session: ActiveLocalSession) => T): Promise<T> {
    const task = this.writeQueue.then(() => {
      if (!this.db || !this.activeSession) {
        throw new DomainError('UNAUTHENTICATED', 'Local account store is locked.', 401);
      }
      return fn(this.db, this.activeSession);
    });
    this.writeQueue = task.catch(() => undefined);
    return task;
  }

  public async storeOfflineLease(lease: OfflineWorkspaceLease): Promise<void> {
    return this.enqueueWrite((db) => {
      const env: StoredLeaseEnvelope = {
        lease,
        knownRevokedAtEpoch: null,
        orgKnownRestricted: false,
        lastObservedDeviceMs: Date.now(),
      };
      const sealed = db.encryptField(`local_leases:${lease.leaseId}`, JSON.stringify(env));
      db.prepare(
        `INSERT INTO local_leases (lease_id, account_id, org_id, issued_at_iso, envelope_enc)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(lease_id) DO UPDATE SET envelope_enc = excluded.envelope_enc`,
      ).run(lease.leaseId, lease.accountId, lease.orgId, lease.issuedAtIso, sealed);
    });
  }

  public async evaluateCurrentLease(nowMs = Date.now()) {
    if (!this.db || !this.activeSession) {
      return { status: 'none' as const, locked: true };
    }
    const row = this.db
      .prepare<{ lease_id: string; envelope_enc: string }>(
        `SELECT lease_id, envelope_enc FROM local_leases
          WHERE account_id = ? AND org_id = ?
          ORDER BY issued_at_iso DESC LIMIT 1`,
      )
      .get(this.activeSession.accountId, this.activeSession.orgId);

    if (!row) {
      return { status: 'none' as const, locked: false };
    }

    const env = JSON.parse(
      this.db.decryptField(`local_leases:${row.lease_id}`, row.envelope_enc),
    ) as StoredLeaseEnvelope;

    const result = evaluateOfflineLease({
      lease: env.lease,
      nowMs,
      lastObservedDeviceTimeMs: env.lastObservedDeviceMs,
      knownRevokedAtEpoch: env.knownRevokedAtEpoch,
      currentKnownGeneration: this.activeSession.activationGeneration,
      orgKnownRestricted: env.orgKnownRestricted,
    });

    if (nowMs > env.lastObservedDeviceMs) {
      const updatedEnv: StoredLeaseEnvelope = { ...env, lastObservedDeviceMs: nowMs };
      const sealed = this.db.encryptField(
        `local_leases:${row.lease_id}`,
        JSON.stringify(updatedEnv),
      );
      this.db
        .prepare('UPDATE local_leases SET envelope_enc = ? WHERE lease_id = ?')
        .run(sealed, row.lease_id);
    }

    if (result.mustLockProtectedCache) {
      await this.quarantinePendingWrites(result.status);
    }

    return {
      status: result.status,
      evaluation: result,
      locked: result.mustLockProtectedCache,
    };
  }

  public async markKnownRevocation(epoch: number): Promise<void> {
    await this.enqueueWrite((db, session) => {
      const rows = db
        .prepare<{ lease_id: string; envelope_enc: string }>(
          `SELECT lease_id, envelope_enc FROM local_leases WHERE account_id = ? AND org_id = ?`,
        )
        .all(session.accountId, session.orgId);
      for (const row of rows) {
        const env = JSON.parse(
          db.decryptField(`local_leases:${row.lease_id}`, row.envelope_enc),
        ) as StoredLeaseEnvelope;
        const updated: StoredLeaseEnvelope = { ...env, knownRevokedAtEpoch: epoch };
        const sealed = db.encryptField(`local_leases:${row.lease_id}`, JSON.stringify(updated));
        db.prepare('UPDATE local_leases SET envelope_enc = ? WHERE lease_id = ?').run(
          sealed,
          row.lease_id,
        );
      }
    });
    await this.quarantinePendingWrites('known_revocation');
  }

  public async quarantinePendingWrites(reason: string): Promise<number> {
    return this.enqueueWrite((db, session) => {
      const tx = db.transaction(() => {
        const pending = db
          .prepare<{ op_id: string; record_id: string; envelope_enc: string }>(
            `SELECT op_id, record_id, envelope_enc
               FROM local_pending_ops
              WHERE state IN ('pending_local', 'sending', 'retryable_failure')`,
          )
          .all();

        const nowIso = new Date().toISOString();
        for (const item of pending) {
          const env = JSON.parse(
            db.decryptField(`local_pending_ops:${item.op_id}`, item.envelope_enc),
          ) as StoredPendingOpEnvelope;
          const quarantineId = randomUUID();
          const qPayload = JSON.stringify({
            recordKind: env.recordKind,
            streamScope: env.streamScope,
            orgId: env.orgId,
            opId: item.op_id,
            reason,
            recoveredAtIso: null,
            change: env.change,
          });
          const qSealed = db.encryptField(`local_quarantine:${quarantineId}`, qPayload);

          db.prepare(
            `INSERT INTO local_quarantine (
               quarantine_id, account_id, record_id, quarantined_at_iso, envelope_enc
             ) VALUES (?, ?, ?, ?, ?)`,
          ).run(quarantineId, session.accountId, item.record_id, nowIso, qSealed);

          db.prepare(
            `UPDATE local_pending_ops SET state = 'held_revoked', updated_at_iso = ? WHERE op_id = ?`,
          ).run(nowIso, item.op_id);
        }
        return pending.length;
      });
      return tx();
    });
  }

  /**
   * Atomically persists (1) encrypted local record materialisation, (2) encrypted draft revision,
   * and (3) encrypted durable pending operation + dependencies.
   * Report 'saved_locally' ONLY after this transaction commits (Prompt §10, Tech §35.1).
   */
  public async saveProjectMutationLocally(params: {
    readonly projectId?: string;
    readonly name: string;
    readonly dependsOn?: readonly string[];
    readonly simulatedCrashAfterWrite?: boolean;
  }): Promise<{ readonly project: LocalProjectRecordView; readonly opId: string }> {
    return this.enqueueWrite((db, session) => {
      const nowIso = new Date().toISOString();
      const projectId = params.projectId ?? randomUUID();
      const opId = randomUUID();
      const draftId = randomUUID();

      const tx = db.transaction(() => {
        const existing = db
          .prepare<{ row_revision: number }>('SELECT row_revision FROM local_projects WHERE id = ?')
          .get(projectId);

        const isCreate = !existing;
        const baseRevision = existing ? existing.row_revision : 0;

        const projectSealed = db.encryptField(
          `local_projects:${projectId}`,
          JSON.stringify({ name: params.name, sectionId: null, subsectionId: null }),
        );

        db.prepare(
          `INSERT INTO local_projects (
             id, org_id, lifecycle, row_revision, sync_status, updated_at_iso, payload_enc
           ) VALUES (?, ?, 'active', ?, 'saved_locally', ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             sync_status = 'saved_locally',
             updated_at_iso = excluded.updated_at_iso,
             payload_enc = excluded.payload_enc`,
        ).run(projectId, session.orgId, baseRevision, nowIso, projectSealed);

        const changePayload: SyncOperation['change'] = isCreate
          ? {
              kind: 'project.create',
              name: params.name,
              sectionId: null,
              subsectionId: null,
            }
          : {
              kind: 'project.rename',
              name: params.name,
            };

        const draftSealed = db.encryptField(
          `local_drafts:${draftId}`,
          JSON.stringify(changePayload),
        );

        db.prepare(
          `INSERT INTO local_drafts (
             draft_id, record_kind, record_id, draft_revision, updated_at_iso, payload_enc
           ) VALUES (?, 'project', ?, ?, ?, ?)`,
        ).run(draftId, projectId, baseRevision + 1, nowIso, draftSealed);

        const opEnvelope: StoredPendingOpEnvelope = {
          deviceId: session.deviceId,
          orgId: session.orgId,
          actorAccountId: session.accountId,
          membershipId: session.membershipId,
          activationGeneration: session.activationGeneration,
          streamScope: 'org_shared',
          recordKind: 'project',
          baseRevision,
          change: changePayload,
          dependsOn: params.dependsOn ?? [],
          schemaVersion: 1,
          authoritativeRevision: null,
          conflict: null,
          rejectionCode: null,
          rejectionMessage: null,
        };
        const opSealed = db.encryptField(`local_pending_ops:${opId}`, JSON.stringify(opEnvelope));

        db.prepare(
          `INSERT INTO local_pending_ops (
             op_id, record_id, state, client_created_at_iso, updated_at_iso, envelope_enc
           ) VALUES (?, ?, 'pending_local', ?, ?, ?)`,
        ).run(opId, projectId, nowIso, nowIso, opSealed);

        if (params.simulatedCrashAfterWrite) {
          throw new Error('SIMULATED_MID_TRANSACTION_CRASH');
        }
      });

      tx();

      return {
        opId,
        project: {
          id: projectId,
          orgId: session.orgId,
          name: params.name,
          lifecycle: 'active',
          rowRevision:
            db
              .prepare<{ row_revision: number }>('SELECT row_revision FROM local_projects WHERE id = ?')
              .get(projectId)?.row_revision ?? 0,
          syncStatus: 'saved_locally',
          updatedAtIso: nowIso,
        },
      };
    });
  }

  /**
   * Saves an account-private personal Board draft locally into encrypted storage and
   * pending op log with `streamScope = 'account_private'`.
   */
  public async savePersonalBoardDraftLocally(params: {
    readonly draftRecordId?: string;
    readonly title: string;
    readonly description?: string | null;
    readonly baseRevision?: number;
  }): Promise<{ readonly recordId: string; readonly opId: string }> {
    return this.enqueueWrite((db, session) => {
      const nowIso = new Date().toISOString();
      const recordId = params.draftRecordId ?? randomUUID();
      const opId = randomUUID();
      const draftId = randomUUID();
      const baseRevision = params.baseRevision ?? 0;

      const changePayload: SyncOperation['change'] = {
        kind: 'personal_board_draft.upsert',
        title: params.title,
        description: params.description ?? null,
      };

      const tx = db.transaction(() => {
        const draftSealed = db.encryptField(
          `local_drafts:${draftId}`,
          JSON.stringify(changePayload),
        );
        db.prepare(
          `INSERT INTO local_drafts (
             draft_id, record_kind, record_id, draft_revision, updated_at_iso, payload_enc
           ) VALUES (?, 'personal_board_draft', ?, ?, ?, ?)`,
        ).run(draftId, recordId, baseRevision + 1, nowIso, draftSealed);

        const opEnvelope: StoredPendingOpEnvelope = {
          deviceId: session.deviceId,
          orgId: session.orgId,
          actorAccountId: session.accountId,
          membershipId: session.membershipId,
          activationGeneration: session.activationGeneration,
          streamScope: 'account_private',
          recordKind: 'personal_board_draft',
          baseRevision,
          change: changePayload,
          dependsOn: [],
          schemaVersion: 1,
          authoritativeRevision: null,
          conflict: null,
          rejectionCode: null,
          rejectionMessage: null,
        };
        const opSealed = db.encryptField(`local_pending_ops:${opId}`, JSON.stringify(opEnvelope));

        db.prepare(
          `INSERT INTO local_pending_ops (
             op_id, record_id, state, client_created_at_iso, updated_at_iso, envelope_enc
           ) VALUES (?, ?, 'pending_local', ?, ?, ?)`,
        ).run(opId, recordId, nowIso, nowIso, opSealed);
      });
      tx();

      return { recordId, opId };
    });
  }

  public listLocalProjects(): readonly LocalProjectRecordView[] {
    if (!this.db || !this.activeSession) {
      return [];
    }
    const db = this.db;
    return db
      .prepare<{
        id: string;
        org_id: string;
        lifecycle: 'active' | 'archived' | 'trashed';
        row_revision: number;
        sync_status: LocalProjectRecordView['syncStatus'];
        updated_at_iso: string;
        payload_enc: string;
      }>(
        `SELECT id, org_id, lifecycle, row_revision, sync_status, updated_at_iso, payload_enc
           FROM local_projects
          WHERE org_id = ? AND lifecycle <> 'trashed'
          ORDER BY updated_at_iso DESC`,
      )
      .all(this.activeSession.orgId)
      .map((r) => {
        const decoded = JSON.parse(
          db.decryptField(`local_projects:${r.id}`, r.payload_enc),
        ) as { name: string };
        return {
          id: r.id,
          orgId: r.org_id,
          name: decoded.name,
          lifecycle: r.lifecycle,
          rowRevision: r.row_revision,
          syncStatus: r.sync_status,
          updatedAtIso: r.updated_at_iso,
        };
      });
  }

  public getPendingSyncOperations(): readonly SyncOperation[] {
    if (!this.db || !this.activeSession) {
      return [];
    }
    const db = this.db;
    const rows = db
      .prepare<{
        op_id: string;
        record_id: string;
        client_created_at_iso: string;
        envelope_enc: string;
      }>(
        `SELECT op_id, record_id, client_created_at_iso, envelope_enc
           FROM local_pending_ops
          WHERE state IN ('pending_local', 'sending', 'retryable_failure')
          ORDER BY client_created_at_iso ASC`,
      )
      .all();

    return rows.map((r) => {
      const env = JSON.parse(
        db.decryptField(`local_pending_ops:${r.op_id}`, r.envelope_enc),
      ) as StoredPendingOpEnvelope;
      return {
        opId: r.op_id,
        deviceId: env.deviceId,
        orgId: env.orgId,
        actorAccountId: env.actorAccountId,
        membershipId: env.membershipId,
        activationGeneration: env.activationGeneration,
        streamScope: env.streamScope,
        recordKind: env.recordKind,
        recordId: r.record_id,
        baseRevision: env.baseRevision,
        change: env.change,
        dependsOn: [...env.dependsOn],
        schemaVersion: env.schemaVersion,
        clientCreatedAtIso: r.client_created_at_iso,
      };
    });
  }

  public async markOperationsSending(opIds: readonly string[]): Promise<void> {
    if (opIds.length === 0) return;
    return this.enqueueWrite((db) => {
      const nowIso = new Date().toISOString();
      const stmt = db.prepare(
        `UPDATE local_pending_ops SET state = 'sending', updated_at_iso = ? WHERE op_id = ?`,
      );
      const tx = db.transaction(() => {
        for (const id of opIds) {
          stmt.run(nowIso, id);
        }
      });
      tx();
    });
  }

  public async applyPushResults(results: readonly SyncPushOperationResult[]): Promise<void> {
    return this.enqueueWrite((db, session) => {
      const nowIso = new Date().toISOString();
      const tx = db.transaction(() => {
        for (const res of results) {
          const existing = db
            .prepare<{ envelope_enc: string }>(
              'SELECT envelope_enc FROM local_pending_ops WHERE op_id = ?',
            )
            .get(res.opId);
          if (existing) {
            const env = JSON.parse(
              db.decryptField(`local_pending_ops:${res.opId}`, existing.envelope_enc),
            ) as StoredPendingOpEnvelope;
            const updated: StoredPendingOpEnvelope = {
              ...env,
              authoritativeRevision: res.authoritativeRevision,
              conflict: res.conflict,
              rejectionCode: res.rejectionCode,
              rejectionMessage: res.rejectionMessage,
            };
            const sealed = db.encryptField(`local_pending_ops:${res.opId}`, JSON.stringify(updated));
            db.prepare(
              `UPDATE local_pending_ops
                  SET state = ?, updated_at_iso = ?, envelope_enc = ?
                WHERE op_id = ?`,
            ).run(res.outcome, nowIso, sealed, res.opId);
          }

          if (res.outcome === 'server_accepted' && res.authoritativeRevision !== null) {
            db.prepare(
              `UPDATE local_projects
                  SET row_revision = ?, sync_status = 'server_accepted', updated_at_iso = ?
                WHERE id = ? AND org_id = ?`,
            ).run(res.authoritativeRevision, nowIso, res.recordId, session.orgId);
          } else if (res.outcome === 'conflict') {
            db.prepare(
              `UPDATE local_projects SET sync_status = 'conflict', updated_at_iso = ? WHERE id = ? AND org_id = ?`,
            ).run(nowIso, res.recordId, session.orgId);
          } else if (res.outcome === 'held_revoked' || res.outcome === 'held_restricted') {
            db.prepare(
              `UPDATE local_projects SET sync_status = 'held', updated_at_iso = ? WHERE id = ? AND org_id = ?`,
            ).run(nowIso, res.recordId, session.orgId);
          }
        }
      });
      tx();
    });
  }

  public async applyPullDeltas(entries: readonly SyncDeltaEntry[]): Promise<void> {
    return this.enqueueWrite((db, session) => {
      const nowIso = new Date().toISOString();
      const tx = db.transaction(() => {
        for (const entry of entries) {
          if (entry.changeKind === 'redaction_directive' || entry.changeKind === 'tombstone') {
            if (entry.recordKind === 'project') {
              db.prepare('DELETE FROM local_projects WHERE id = ? AND org_id = ?').run(
                entry.recordId,
                session.orgId,
              );
            }
            continue;
          }
          if (entry.recordKind === 'project' && entry.payload) {
            const p = entry.payload as {
              name: string;
              sectionId?: string | null;
              subsectionId?: string | null;
              lifecycle?: string;
            };
            const projectSealed = db.encryptField(
              `local_projects:${entry.recordId}`,
              JSON.stringify({
                name: p.name,
                sectionId: p.sectionId ?? null,
                subsectionId: p.subsectionId ?? null,
              }),
            );
            db.prepare(
              `INSERT INTO local_projects (
                 id, org_id, lifecycle, row_revision, sync_status, updated_at_iso, payload_enc
               ) VALUES (?, ?, ?, ?, 'server_accepted', ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 lifecycle = excluded.lifecycle,
                 row_revision = excluded.row_revision,
                 sync_status = 'server_accepted',
                 updated_at_iso = excluded.updated_at_iso,
                 payload_enc = excluded.payload_enc`,
            ).run(
              entry.recordId,
              session.orgId,
              p.lifecycle ?? 'active',
              entry.rowRevision,
              nowIso,
              projectSealed,
            );
          }
        }
      });
      tx();
    });
  }

  public async applyBootstrapState(bootstrap: SyncBootstrapResponse): Promise<void> {
    return this.enqueueWrite((db, session) => {
      if (bootstrap.orgId !== session.orgId) {
        throw new DomainError(
          'FORBIDDEN',
          'Refusing bootstrap snapshot for mismatched Organisation.',
          403,
        );
      }
      const nowIso = new Date().toISOString();
      const tx = db.transaction(() => {
        const pendingProjectIds = new Set(
          db
            .prepare<{ record_id: string }>(
              `SELECT DISTINCT record_id
                 FROM local_pending_ops
                WHERE state IN ('pending_local', 'sending', 'retryable_failure', 'held_revoked', 'held_restricted')`,
            )
            .all()
            .map((r) => r.record_id),
        );

        const authorizedIds = new Set<string>();
        for (const proj of bootstrap.projects) {
          const p = proj as {
            id: string;
            name: string;
            sectionId?: string | null;
            subsectionId?: string | null;
            lifecycle?: string;
            rowRevision?: number;
          };
          authorizedIds.add(p.id);
          if (pendingProjectIds.has(p.id)) {
            // Preserve unsynchronized local projection while server snapshot is newer only for non-pending rows
            continue;
          }
          const sealed = db.encryptField(
            `local_projects:${p.id}`,
            JSON.stringify({
              name: p.name,
              sectionId: p.sectionId ?? null,
              subsectionId: p.subsectionId ?? null,
            }),
          );
          db.prepare(
            `INSERT INTO local_projects (
               id, org_id, lifecycle, row_revision, sync_status, updated_at_iso, payload_enc
             ) VALUES (?, ?, ?, ?, 'server_accepted', ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               lifecycle = excluded.lifecycle,
               row_revision = excluded.row_revision,
               sync_status = 'server_accepted',
               updated_at_iso = excluded.updated_at_iso,
               payload_enc = excluded.payload_enc`,
          ).run(p.id, session.orgId, p.lifecycle ?? 'active', p.rowRevision ?? 1, nowIso, sealed);
        }

        // Remove server-accepted projects no longer present in authorized bootstrap
        const localRows = db
          .prepare<{ id: string; sync_status: string }>(
            'SELECT id, sync_status FROM local_projects WHERE org_id = ?',
          )
          .all(session.orgId);
        for (const r of localRows) {
          if (!authorizedIds.has(r.id) && r.sync_status === 'server_accepted') {
            db.prepare('DELETE FROM local_projects WHERE id = ? AND org_id = ?').run(
              r.id,
              session.orgId,
            );
          }
        }
      });
      tx();
    });
  }

  public getQuarantinedEntries(): readonly {
    quarantineId: string;
    recordId: string;
    reason: string;
    payloadJson: string;
  }[] {
    return this.getQuarantinedRecoveryReport().map((entry) => ({
      quarantineId: entry.quarantineId,
      recordId: entry.recordId,
      reason: entry.reason,
      payloadJson: JSON.stringify(entry.change),
    }));
  }

  /**
   * Classified REC-01 recovery report:
   * - `account_private` drafts remain owner-recoverable without org re-authorization.
   * - `org_shared` changes remain locked (never bypassed locally) until server re-grants rights.
   */
  public getQuarantinedRecoveryReport(): readonly {
    readonly quarantineId: string;
    readonly recordId: string;
    readonly opId: string | null;
    readonly recordKind: string;
    readonly streamScope: 'org_shared' | 'account_private';
    readonly ownerOnlyRecoverable: boolean;
    readonly reason: string;
    readonly recoveredAtIso: string | null;
    readonly change: unknown;
  }[] {
    if (!this.db || !this.activeSession) {
      return [];
    }
    const db = this.db;
    return db
      .prepare<{
        quarantine_id: string;
        record_id: string;
        envelope_enc: string;
      }>(
        `SELECT quarantine_id, record_id, envelope_enc
           FROM local_quarantine
          WHERE account_id = ?
          ORDER BY quarantined_at_iso ASC`,
      )
      .all(this.activeSession.accountId)
      .map((r) => {
        const dec = JSON.parse(
          db.decryptField(`local_quarantine:${r.quarantine_id}`, r.envelope_enc),
        ) as {
          recordKind?: string;
          streamScope?: 'org_shared' | 'account_private';
          opId?: string;
          reason: string;
          recoveredAtIso?: string | null;
          change: unknown;
        };
        const streamScope = dec.streamScope ?? 'org_shared';
        return {
          quarantineId: r.quarantine_id,
          recordId: r.record_id,
          opId: dec.opId ?? null,
          recordKind: dec.recordKind ?? 'project',
          streamScope,
          ownerOnlyRecoverable: streamScope === 'account_private',
          reason: dec.reason,
          recoveredAtIso: dec.recoveredAtIso ?? null,
          change: dec.change,
        };
      });
  }

  /**
   * Recovers an account-private quarantined draft for its rightful owner.
   * Throws FORBIDDEN for `org_shared` quarantined edits so local revocation locks cannot be bypassed.
   */
  public async recoverPersonalQuarantinedEntry(quarantineId: string): Promise<{
    readonly quarantineId: string;
    readonly recordId: string;
    readonly recordKind: string;
    readonly recoveredPayload: unknown;
  }> {
    return this.enqueueWrite((db, session) => {
      const row = db
        .prepare<{ quarantine_id: string; account_id: string; record_id: string; envelope_enc: string }>(
          `SELECT quarantine_id, account_id, record_id, envelope_enc
             FROM local_quarantine
            WHERE quarantine_id = ? AND account_id = ?`,
        )
        .get(quarantineId, session.accountId);

      if (!row) {
        throw new DomainError(
          'NOT_FOUND_OR_HIDDEN',
          'Quarantined entry not found for active account.',
          404,
        );
      }

      const dec = JSON.parse(
        db.decryptField(`local_quarantine:${row.quarantine_id}`, row.envelope_enc),
      ) as {
        recordKind?: string;
        streamScope?: 'org_shared' | 'account_private';
        orgId?: string;
        opId?: string;
        reason: string;
        recoveredAtIso?: string | null;
        change: unknown;
      };

      if (dec.streamScope !== 'account_private') {
        throw new DomainError(
          'FORBIDDEN',
          'Shared Organisation quarantined edits cannot be self-recovered without server authorization.',
          403,
        );
      }

      const recoveredAtIso = new Date().toISOString();
      const updated = { ...dec, recoveredAtIso };
      const sealed = db.encryptField(`local_quarantine:${row.quarantine_id}`, JSON.stringify(updated));
      db.prepare('UPDATE local_quarantine SET envelope_enc = ? WHERE quarantine_id = ?').run(
        sealed,
        row.quarantine_id,
      );

      return {
        quarantineId: row.quarantine_id,
        recordId: row.record_id,
        recordKind: dec.recordKind ?? 'personal_board_draft',
        recoveredPayload: dec.change,
      };
    });
  }

  public getLocalSyncStatus(): LocalSyncStatus {
    if (!this.db || !this.activeSession) {
      return {
        pendingOperations: 0,
        conflictedOperations: 0,
        heldOperations: 0,
        lastSyncAttemptIso: null,
        stateSummary: 'idle',
      };
    }
    const rows = this.db
      .prepare<{ state: SyncOperationState; cnt: number }>(
        `SELECT state, count(*) AS cnt FROM local_pending_ops GROUP BY state`,
      )
      .all();

    let pendingOperations = 0;
    let conflictedOperations = 0;
    let heldOperations = 0;
    for (const r of rows) {
      if (r.state === 'pending_local' || r.state === 'sending' || r.state === 'retryable_failure') {
        pendingOperations += Number(r.cnt);
      } else if (r.state === 'conflict') {
        conflictedOperations += Number(r.cnt);
      } else if (r.state === 'held_restricted' || r.state === 'held_revoked') {
        heldOperations += Number(r.cnt);
      }
    }

    const latest = this.db
      .prepare<{ updated_at_iso: string }>(
        `SELECT updated_at_iso FROM local_pending_ops ORDER BY updated_at_iso DESC LIMIT 1`,
      )
      .get();

    return {
      pendingOperations,
      conflictedOperations,
      heldOperations,
      lastSyncAttemptIso: latest?.updated_at_iso ?? null,
      stateSummary:
        conflictedOperations > 0
          ? 'conflict'
          : heldOperations > 0
            ? 'held_revoked'
            : pendingOperations > 0
              ? 'pending_local'
              : 'idle',
    };
  }

  public async recordSourceMapping(params: {
    readonly connectionId: string;
    readonly physicalSourceIdentityId: string;
    readonly providerKind: StorageProviderKind;
    readonly sectionKind: string;
    readonly localPath: string;
    readonly volumeFingerprint: string;
  }): Promise<void> {
    return this.enqueueWrite((db) => {
      const nowIso = new Date().toISOString();
      const sealed = db.encryptField(
        `local_source_mappings:${params.connectionId}`,
        JSON.stringify({
          providerKind: params.providerKind,
          sectionKind: params.sectionKind,
          localPath: params.localPath,
          volumeFingerprint: params.volumeFingerprint,
          availability: 'connected',
        }),
      );
      db.prepare(
        `INSERT INTO local_source_mappings (
           connection_id, physical_source_identity_id, last_verified_at_iso, envelope_enc
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(connection_id) DO UPDATE SET
           last_verified_at_iso = excluded.last_verified_at_iso,
           envelope_enc = excluded.envelope_enc`,
      ).run(params.connectionId, params.physicalSourceIdentityId, nowIso, sealed);
    });
  }

  public async savePeopleCacheEntry(
    cacheKey: string,
    orgId: string,
    payload: unknown,
  ): Promise<void> {
    return this.enqueueWrite((db, session) => {
      if (session.orgId !== orgId) {
        return;
      }
      const sealed = db.encryptField(
        `local_people_cache:${orgId}:${cacheKey}`,
        JSON.stringify(payload),
      );
      db.prepare(
        `INSERT INTO local_people_cache (cache_key, org_id, updated_at_iso, payload_enc)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           org_id = excluded.org_id,
           updated_at_iso = excluded.updated_at_iso,
           payload_enc = excluded.payload_enc`,
      ).run(cacheKey, orgId, new Date().toISOString(), sealed);
    });
  }

  public async loadPeopleCacheEntry<T>(cacheKey: string, orgId: string): Promise<T | null> {
    if (!this.db || !this.activeSession || this.activeSession.orgId !== orgId) {
      return null;
    }
    const lease = await this.evaluateCurrentLease();
    if (lease.locked) {
      this.lockAccountStore('offline_lease_locked');
      return null;
    }
    const row = this.db
      .prepare<{ payload_enc: string }>(
        `SELECT payload_enc FROM local_people_cache WHERE cache_key = ? AND org_id = ? LIMIT 1`,
      )
      .get(cacheKey, orgId);
    if (!row) {
      return null;
    }
    try {
      const json = this.db.decryptField(`local_people_cache:${orgId}:${cacheKey}`, row.payload_enc);
      return JSON.parse(json) as T;
    } catch {
      return null;
    }
  }

  /** Helper exposing current DB file path for encryption verification tests only. */
  public getAccountDatabasePath(accountId: string): string {
    return path.join(this.baseUserDataDir, 'accounts', accountId, 'cwos-local.db');
  }

  /** Helper verifying whether raw key material is cleared from coordinator memory. */
  public hasKeyMaterialInMemory(): boolean {
    return this.activeKeyHex !== null;
  }
}
