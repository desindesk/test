import {
  SYNC_PROTOCOL_VERSION,
  type SyncBootstrapResponse,
  type SyncPullRequest,
  type SyncPullResponse,
  type SyncPushRequest,
  type SyncPushResponse,
} from '@cwos/sync-contracts';
import type { OfflineWorkspaceLease } from '@cwos/domain';
import type { LocalDataCoordinator } from '../local-data/coordinator.js';

export interface SyncTransport {
  push(request: SyncPushRequest): Promise<SyncPushResponse>;
  pull(request: SyncPullRequest): Promise<SyncPullResponse>;
  bootstrap(): Promise<SyncBootstrapResponse>;
  renewLease(deviceId: string): Promise<OfflineWorkspaceLease>;
}

/**
 * Versioned Sync Client coordinating encrypted local SQLite outbox with central API (Tech §40.2).
 */
export class DesktopSyncClient {
  constructor(
    private readonly localData: LocalDataCoordinator,
    private readonly transport: SyncTransport,
  ) {}

  public async flushPendingOperations(): Promise<SyncPushResponse | null> {
    const session = this.localData.session;
    if (!session) {
      return null;
    }

    const leaseEval = await this.localData.evaluateCurrentLease();
    if (leaseEval.locked) {
      return null;
    }

    const pending = this.localData.getPendingSyncOperations();
    if (pending.length === 0) {
      return null;
    }

    const opIds = pending.map((op) => op.opId);
    await this.localData.markOperationsSending(opIds);

    const response = await this.transport.push({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      deviceId: session.deviceId,
      leaseId: null,
      operations: [...pending],
    });

    await this.localData.applyPushResults(response.results);
    return response;
  }

  public async pullAndApply(cursor: string | null): Promise<SyncPullResponse> {
    const pullRes = await this.transport.pull({
      streamScope: 'org_shared',
      cursor,
      limit: 100,
    });
    await this.localData.applyPullDeltas(pullRes.entries);
    return pullRes;
  }

  /**
   * Pulls incremental deltas and transparently handles `CURSOR_REBOOTSTRAP_REQUIRED` (HTTP 412)
   * by refreshing authoritative snapshot via `bootstrap()` while preserving local unsynced writes.
   */
  public async pullWithRecovery(cursor: string | null): Promise<{
    readonly pullResponse: SyncPullResponse | null;
    readonly rebootstrapSnapshot: SyncBootstrapResponse | null;
  }> {
    try {
      const pullResponse = await this.pullAndApply(cursor);
      return { pullResponse, rebootstrapSnapshot: null };
    } catch (err) {
      const candidate = err as { code?: string; status?: number; message?: string };
      const needsRebootstrap =
        candidate?.code === 'CURSOR_REBOOTSTRAP_REQUIRED' ||
        candidate?.status === 412 ||
        (typeof candidate?.message === 'string' &&
          candidate.message.includes('CURSOR_REBOOTSTRAP_REQUIRED'));

      if (!needsRebootstrap) {
        throw err;
      }

      const bootstrap = await this.transport.bootstrap();
      await this.localData.applyBootstrapState(bootstrap);
      const pullResponse = await this.pullAndApply(bootstrap.cursor);
      return { pullResponse, rebootstrapSnapshot: bootstrap };
    }
  }
}
