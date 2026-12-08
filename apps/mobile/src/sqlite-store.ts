import { evaluateOfflineLease, type LeaseEvaluationResult, type OfflineWorkspaceLease } from '@cwos/domain';
import type { SyncOperation, SyncOperationState } from '@cwos/sync-contracts';
import type { MobileNativeSqliteAdapter } from './index.js';

export type SqliteParam = string | number | null;

export interface MobileSqliteDatabasePort {
  execute(sql: string, params?: readonly SqliteParam[]): Promise<void>;
  query<T extends Record<string, unknown>>(sql: string, params?: readonly SqliteParam[]): Promise<readonly T[]>;
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  checkpoint?(): Promise<void>;
  close?(): Promise<void>;
}

export interface MobileSecureKeyStorePort {
  setSecret(key: string, value: string): Promise<void>;
  getSecret(key: string): Promise<string | null>;
  removeSecret(key: string): Promise<void>;
}

export const MOBILE_SQLITE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mobile_local_drafts (
     account_id TEXT NOT NULL,
     record_kind TEXT NOT NULL,
     record_id TEXT NOT NULL,
     payload_json TEXT NOT NULL,
     updated_at_iso TEXT NOT NULL,
     PRIMARY KEY (account_id, record_kind, record_id)
   )`,
  `CREATE TABLE IF NOT EXISTS mobile_pending_sync_ops (
     op_id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     org_id TEXT NOT NULL,
     device_id TEXT NOT NULL,
     record_kind TEXT NOT NULL,
     record_id TEXT NOT NULL,
     op_json TEXT NOT NULL,
     state TEXT NOT NULL,
     created_at_iso TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS mobile_offline_leases (
     account_id TEXT PRIMARY KEY,
     lease_json TEXT NOT NULL,
     updated_at_iso TEXT NOT NULL
   )`,
] as const;

/**
 * Production Capacitor Native SQLite persistence engine (`MOBILE-01`, Tech §§14, 36.2).
 * Uses parameterized SQL transactions so committed offline drafts and idempotent SyncOperations
 * remain durable across iOS/Android background suspension and OS process termination.
 */
export class CapacitorSqliteStore implements MobileNativeSqliteAdapter {
  private activeAccountId: string | null = null;
  private activeKeyReference: string | null = null;

  constructor(private readonly db: MobileSqliteDatabasePort) {}

  public get isUnlocked(): boolean {
    return this.activeAccountId !== null && this.activeKeyReference !== null;
  }

  public get currentAccountId(): string | null {
    return this.activeAccountId;
  }

  public async openAccountEncryptedStore(params: {
    readonly accountId: string;
    readonly keyReference: string;
  }): Promise<void> {
    if (!params.accountId || !params.keyReference) {
      throw new Error('Mobile native SQLite requires both accountId and OS Keychain/Keystore keyReference.');
    }
    for (const ddl of MOBILE_SQLITE_SCHEMA) {
      await this.db.execute(ddl);
    }
    this.activeAccountId = params.accountId;
    this.activeKeyReference = params.keyReference;
  }

  public async lockAccountStore(): Promise<void> {
    if (this.db.checkpoint) {
      await this.db.checkpoint().catch(() => undefined);
    }
    this.activeAccountId = null;
    this.activeKeyReference = null;
  }

  private requireUnlockedAccountId(): string {
    if (!this.activeAccountId || !this.activeKeyReference) {
      throw new Error('Mobile native SQLite store is locked.');
    }
    return this.activeAccountId;
  }

  public async commitLocalDraftAndPendingOp(params: {
    readonly recordKind: SyncOperation['recordKind'];
    readonly recordId: string;
    readonly payloadJson: string;
    readonly pendingOp: SyncOperation;
  }): Promise<{ readonly savedLocally: true }> {
    const accountId = this.requireUnlockedAccountId();
    const nowIso = new Date().toISOString();
    await this.db.withTransaction(async () => {
      await this.db.execute(
        `INSERT INTO mobile_local_drafts (account_id, record_kind, record_id, payload_json, updated_at_iso)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (account_id, record_kind, record_id)
         DO UPDATE SET payload_json = excluded.payload_json, updated_at_iso = excluded.updated_at_iso`,
        [accountId, params.recordKind, params.recordId, params.payloadJson, nowIso],
      );

      await this.db.execute(
        `INSERT INTO mobile_pending_sync_ops (
           op_id, account_id, org_id, device_id, record_kind, record_id, op_json, state, created_at_iso
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8)
         ON CONFLICT (op_id) DO NOTHING`,
        [
          params.pendingOp.opId,
          accountId,
          params.pendingOp.orgId,
          params.pendingOp.deviceId,
          params.pendingOp.recordKind,
          params.pendingOp.recordId,
          JSON.stringify(params.pendingOp),
          nowIso,
        ],
      );
    });
    return { savedLocally: true };
  }

  public async listLocalDrafts(recordKind?: SyncOperation['recordKind']): Promise<
    readonly {
      readonly recordKind: SyncOperation['recordKind'];
      readonly recordId: string;
      readonly payloadJson: string;
      readonly updatedAtIso: string;
    }[]
  > {
    const accountId = this.requireUnlockedAccountId();
    const rows = recordKind
      ? await this.db.query<{
          record_kind: SyncOperation['recordKind'];
          record_id: string;
          payload_json: string;
          updated_at_iso: string;
        }>(
          `SELECT record_kind, record_id, payload_json, updated_at_iso
             FROM mobile_local_drafts
            WHERE account_id = ?1 AND record_kind = ?2
            ORDER BY updated_at_iso DESC`,
          [accountId, recordKind],
        )
      : await this.db.query<{
          record_kind: SyncOperation['recordKind'];
          record_id: string;
          payload_json: string;
          updated_at_iso: string;
        }>(
          `SELECT record_kind, record_id, payload_json, updated_at_iso
             FROM mobile_local_drafts
            WHERE account_id = ?1
            ORDER BY updated_at_iso DESC`,
          [accountId],
        );

    return rows.map((r) => ({
      recordKind: r.record_kind,
      recordId: r.record_id,
      payloadJson: r.payload_json,
      updatedAtIso: r.updated_at_iso,
    }));
  }

  public async listPendingOperations(): Promise<
    readonly (SyncOperation & { readonly state: SyncOperationState })[]
  > {
    const accountId = this.requireUnlockedAccountId();
    const rows = await this.db.query<{ op_json: string; state: SyncOperationState }>(
      `SELECT op_json, state
         FROM mobile_pending_sync_ops
        WHERE account_id = ?1 AND state IN ('pending', 'sending', 'held', 'conflict')
        ORDER BY created_at_iso ASC`,
      [accountId],
    );
    return rows.map((r) => ({
      ...(JSON.parse(r.op_json) as SyncOperation),
      state: r.state,
    }));
  }

  public async storeOfflineLease(lease: OfflineWorkspaceLease): Promise<void> {
    const accountId = this.requireUnlockedAccountId();
    if (lease.accountId !== accountId) {
      throw new Error('Offline lease account mismatch rejected.');
    }
    await this.db.execute(
      `INSERT INTO mobile_offline_leases (account_id, lease_json, updated_at_iso)
       VALUES (?1, ?2, ?3)
       ON CONFLICT (account_id)
       DO UPDATE SET lease_json = excluded.lease_json, updated_at_iso = excluded.updated_at_iso`,
      [accountId, JSON.stringify(lease), new Date().toISOString()],
    );
  }

  public async evaluateCurrentLease(params: {
    readonly activeMembershipId: string | null;
    readonly currentActivationGeneration: number;
    readonly isOrgRestricted: boolean;
    readonly nowMs?: number;
  }): Promise<LeaseEvaluationResult> {
    const accountId = this.requireUnlockedAccountId();
    const nowMs = params.nowMs ?? Date.now();
    const rows = await this.db.query<{ lease_json: string; updated_at_iso: string }>(
      `SELECT lease_json, updated_at_iso FROM mobile_offline_leases WHERE account_id = ?1 LIMIT 1`,
      [accountId],
    );
    const row = rows[0];
    if (!row) {
      const epochIso = new Date(0).toISOString();
      return {
        status: 'lease_expired',
        allowLocalRead: false,
        allowLocalPendingWrite: false,
        mustLockProtectedCache: true,
        mustQuarantinePendingWrites: false,
        effectiveExpiryIso: epochIso,
      };
    }
    const lease = JSON.parse(row.lease_json) as OfflineWorkspaceLease;
    if (params.activeMembershipId && lease.membershipId !== params.activeMembershipId) {
      return {
        status: 'revoked',
        allowLocalRead: false,
        allowLocalPendingWrite: false,
        mustLockProtectedCache: true,
        mustQuarantinePendingWrites: false,
        effectiveExpiryIso: lease.expiresAtIso,
      };
    }
    const lastObservedMs = Date.parse(row.updated_at_iso);
    return evaluateOfflineLease({
      lease,
      nowMs,
      lastObservedDeviceTimeMs: Number.isNaN(lastObservedMs) ? null : lastObservedMs,
      knownRevokedAtEpoch: null,
      currentKnownGeneration: params.currentActivationGeneration,
      orgKnownRestricted: params.isOrgRestricted,
    });
  }

  public async handleOsBackgroundSuspend(): Promise<{ readonly flushedPendingTx: boolean }> {
    if (this.db.checkpoint) {
      await this.db.checkpoint();
    }
    return { flushedPendingTx: true };
  }

  public async wipeAccountSessionData(accountId: string): Promise<void> {
    await this.db.withTransaction(async () => {
      await this.db.execute(`DELETE FROM mobile_offline_leases WHERE account_id = ?1`, [accountId]);
    });
    if (this.activeAccountId === accountId) {
      await this.lockAccountStore();
    }
  }
}
