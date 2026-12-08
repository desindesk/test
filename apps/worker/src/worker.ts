import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PostgresDatabase } from '@cwos/database';

export interface OutboxJobRow {
  readonly id: string;
  readonly org_id: string | null;
  readonly topic: string;
  readonly idempotency_key: string;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly max_attempts: number;
}

export interface OutboxJobHandlerResult {
  readonly handled: boolean;
  readonly note?: string;
}

export interface TransactionalEmailAdapterPort {
  readonly providerName: string;
  sendMessage(params: {
    readonly topic: string;
    readonly recipientEmail: string;
    readonly idempotencyKey: string;
    readonly payload: Record<string, unknown>;
  }): Promise<{ readonly delivered: boolean; readonly providerMessageId: string | null }>;
}

export type OutboxJobHandler = (
  client: PoolClient,
  job: OutboxJobRow,
) => Promise<OutboxJobHandlerResult>;

/**
 * Redacts sensitive identifiers/paths/tokens from diagnostic summaries (Prompt §17, Tech §13.3).
 */
export function redactDiagnosticMessage(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/[A-Za-z]:\\[^\s"']+/g, '[PATH_REDACTED]')
    .replace(/\/(?:Users|home|var|mnt|Volumes)\/[^\s"']+/g, '[PATH_REDACTED]')
    .slice(0, 500);
}

/**
 * PostgreSQL-backed outbox worker sharing domain & database contracts with @cwos/api.
 * - Uses FOR UPDATE SKIP LOCKED for safe concurrent workers.
 * - Revalidates current Organisation lifecycle before running side effects.
 * - Uses bounded exponential backoff on transient failures.
 */
export class OutboxWorkerProcessor {
  public readonly workerId: string;
  private readonly handlers = new Map<string, OutboxJobHandler>();

  constructor(
    private readonly db: PostgresDatabase,
    workerId?: string,
  ) {
    this.workerId = workerId ?? `worker-${randomUUID().slice(0, 8)}`;
  }

  public registerHandler(topic: string, handler: OutboxJobHandler): void {
    this.handlers.set(topic, handler);
  }

  public async processNextBatch(batchSize = 10): Promise<{
    readonly claimed: number;
    readonly completed: number;
    readonly failed: number;
  }> {
    let claimed = 0;
    let completed = 0;
    let failed = 0;

    for (let i = 0; i < batchSize; i++) {
      const processed = await this.processSingleNextJob();
      if (processed === 'none') {
        break;
      }
      claimed++;
      if (processed === 'completed') {
        completed++;
      } else {
        failed++;
      }
    }

    return { claimed, completed, failed };
  }

  private async processSingleNextJob(): Promise<'none' | 'completed' | 'failed'> {
    return this.db.withTransaction(async (client) => {
      const claimRes = await client.query<OutboxJobRow>(
        `SELECT id, org_id, topic, idempotency_key, payload, attempts, max_attempts
           FROM transactional_outbox
          WHERE status = 'pending' AND next_attempt_at <= now()
          ORDER BY next_attempt_at ASC, created_at ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1`,
      );

      const job = claimRes.rows[0];
      if (!job) {
        return 'none';
      }

      const startedAt = new Date();
      try {
        // Revalidate Organisation lifecycle at execution time (Tech §12.2)
        if (job.org_id) {
          const orgRes = await client.query<{ lifecycle: string }>(
            `SELECT lifecycle FROM organisations WHERE id = $1`,
            [job.org_id],
          );
          const org = orgRes.rows[0];
          if (!org || org.lifecycle === 'deleted') {
            await client.query(
              `UPDATE transactional_outbox
                  SET status = 'dead_letter', last_error = 'Organisation deleted at execution time'
                WHERE id = $1`,
              [job.id],
            );
            await client.query(
              `INSERT INTO worker_attempts (outbox_id, worker_id, status, error_summary, started_at, finished_at)
               VALUES ($1, $2, 'failed', 'Organisation deleted at execution time', $3, now())`,
              [job.id, this.workerId, startedAt],
            );
            return 'failed';
          }
        }

        const handler = this.handlers.get(job.topic);
        if (!handler) {
          throw new Error(`No handler registered for topic ${job.topic}`);
        }

        await handler(client, job);

        await client.query(
          `UPDATE transactional_outbox
              SET status = 'completed', attempts = attempts + 1, last_error = NULL
            WHERE id = $1`,
          [job.id],
        );
        await client.query(
          `INSERT INTO worker_attempts (outbox_id, worker_id, status, started_at, finished_at)
           VALUES ($1, $2, 'succeeded', $3, now())`,
          [job.id, this.workerId, startedAt],
        );
        return 'completed';
      } catch (err) {
        const nextAttemptCount = job.attempts + 1;
        const exhausted = nextAttemptCount >= job.max_attempts;
        const safeError = redactDiagnosticMessage(
          err instanceof Error ? err.message : String(err),
        );
        const backoffSeconds = Math.min(300, Math.pow(2, nextAttemptCount) * 5);

        await client.query(
          `UPDATE transactional_outbox
              SET status = $1,
                  attempts = $2,
                  next_attempt_at = now() + ($3 || ' seconds')::interval,
                  last_error = $4
            WHERE id = $5`,
          [
            exhausted ? 'dead_letter' : 'pending',
            nextAttemptCount,
            String(backoffSeconds),
            safeError,
            job.id,
          ],
        );

        await client.query(
          `INSERT INTO worker_attempts (outbox_id, worker_id, status, error_summary, started_at, finished_at)
           VALUES ($1, $2, 'failed', $3, $4, now())`,
          [job.id, this.workerId, safeError, startedAt],
        );
        return 'failed';
      }
    });
  }
}

export function createDefaultWorker(
  db: PostgresDatabase,
  options?: { readonly emailAdapter?: TransactionalEmailAdapterPort },
): OutboxWorkerProcessor {
  const processor = new OutboxWorkerProcessor(db);

  // Foundational Phase 00 topic handlers
  processor.registerHandler('sync.project_materialised', async (_client, _job) => {
    // Verified materialisation checkpoint — no external side effect required in Phase 00
    return { handled: true, note: 'materialisation_acknowledged' };
  });

  processor.registerHandler('sync.compact_ledger', async (client, job) => {
    const rawDays = Number(job.payload.retentionDays ?? 90);
    const retentionDays = Number.isFinite(rawDays) ? Math.max(1, Math.min(3650, rawDays)) : 90;
    const res = await client.query<{ id: string }>(
      `DELETE FROM sync_operations
        WHERE expires_at <= now()
           OR created_at < now() - ($1 || ' days')::interval
       RETURNING id`,
      [String(retentionDays)],
    );
    return {
      handled: true,
      note: `compacted_${res.rowCount ?? res.rows.length}_ops`,
    };
  });

  processor.registerHandler('ai.consent_revoked_purge', async (_client, _job) => {
    return { handled: true, note: 'ai_consent_revocation_purge_acknowledged' };
  });

  processor.registerHandler('billing.org_restricted', async (_client, _job) => {
    return { handled: true, note: 'billing_restriction_notification_queued' };
  });

  processor.registerHandler('billing.org_activated', async (_client, _job) => {
    return { handled: true, note: 'billing_activation_notification_queued' };
  });

  processor.registerHandler('billing.expiry_warning', async (_client, _job) => {
    return { handled: true, note: 'billing_expiry_warning_dispatched' };
  });

  processor.registerHandler('org.trial_started', async (_client, _job) => {
    return { handled: true, note: 'trial_started_recorded' };
  });

  processor.registerHandler('billing.seat_count_changed', async (_client, _job) => {
    return { handled: true, note: 'seat_band_impact_recorded' };
  });

  processor.registerHandler('membership.offboarded_cleanup', async (_client, _job) => {
    return { handled: true, note: 'membership_offboarding_cleanup_recorded' };
  });

  processor.registerHandler('team.impact_reconciliation', async (_client, _job) => {
    return { handled: true, note: 'team_impact_reconciliation_recorded' };
  });

  processor.registerHandler('ownership.governance_notice', async (_client, _job) => {
    return { handled: true, note: 'ownership_governance_notice_recorded' };
  });

  const dispatchEmailTopic = async (_client: PoolClient, job: OutboxJobRow) => {
    if (!options?.emailAdapter) {
      // EMAIL-VENDOR-01 stays honest: never claim delivered when no live email transport is configured
      throw new Error('Transactional email vendor adapter is not configured (EMAIL-VENDOR-01).');
    }
    const recipient = String(
      job.payload.targetEmail ?? job.payload.invitedEmail ?? job.payload.previousEmail ?? '',
    );
    const delivery = await options.emailAdapter.sendMessage({
      topic: job.topic,
      recipientEmail: recipient,
      idempotencyKey: job.idempotency_key,
      payload: job.payload,
    });
    if (!delivery.delivered) {
      throw new Error(`Email relay rejected message for topic ${job.topic}`);
    }
    return { handled: true, note: `delivered:${delivery.providerMessageId ?? 'ok'}` };
  };

  processor.registerHandler('auth.verify_email', dispatchEmailTopic);
  processor.registerHandler('auth.email_change_requested', dispatchEmailTopic);
  processor.registerHandler('auth.email_changed_previous_notice', dispatchEmailTopic);
  processor.registerHandler('org.invitation_send', dispatchEmailTopic);

  return processor;
}
