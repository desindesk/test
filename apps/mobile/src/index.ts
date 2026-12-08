import type { SyncOperation, SyncOperationState } from '@cwos/sync-contracts';

/**
 * Native Mobile SQLite Persistence Contract (MOBILE-01, Tech §14, §36.2).
 * Installed Capacitor mobile uses device-native SQLite (NOT browser IndexedDB)
 * so drafts survive iOS/Android OS suspension, background kills, and app upgrades.
 */
export interface MobileNativeSqliteAdapter {
  openAccountEncryptedStore(params: {
    readonly accountId: string;
    readonly keyReference: string;
  }): Promise<void>;
  lockAccountStore(): Promise<void>;
  commitLocalDraftAndPendingOp(params: {
    readonly recordKind: SyncOperation['recordKind'];
    readonly recordId: string;
    readonly payloadJson: string;
    readonly pendingOp: SyncOperation;
  }): Promise<{ readonly savedLocally: true }>;
  listPendingOperations(): Promise<readonly (SyncOperation & { readonly state: SyncOperationState })[]>;
  handleOsBackgroundSuspend(): Promise<{ readonly flushedPendingTx: boolean }>;
}

export interface MobilePersistenceValidationCase {
  readonly id: string;
  readonly scenario: string;
  readonly platformTarget: 'ios_capacitor' | 'android_capacitor' | 'mobile_web_indexeddb';
  readonly passCriterion: string;
  readonly status: 'planned_open_gate';
}

export const MOBILE_PERSISTENCE_VALIDATION_PLAN: readonly MobilePersistenceValidationCase[] = [
  {
    id: 'MOB-01',
    scenario: 'App suspended / OS-killed immediately after local Note/Project draft commit',
    platformTarget: 'ios_capacitor',
    passCriterion: 'Committed draft and pending op_id remain intact in native SQLite upon resume and app update.',
    status: 'planned_open_gate',
  },
  {
    id: 'MOB-01-ANDROID',
    scenario: 'Android Doze / background eviction during pending outbox retry',
    platformTarget: 'android_capacitor',
    passCriterion: 'Sending op resumes idempotently with identical op_id when connectivity returns.',
    status: 'planned_open_gate',
  },
  {
    id: 'MOB-02',
    scenario: 'Browser IndexedDB quota pressure or Safari ITP eviction',
    platformTarget: 'mobile_web_indexeddb',
    passCriterion: 'Honest storage-persistence disclosure; never claim cloud sync without server ack.',
    status: 'planned_open_gate',
  },
];

export * from './sqlite-store.js';
export * from './mobile-auth-coordinator.js';
