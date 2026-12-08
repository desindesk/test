import { Global, Injectable, Module } from '@nestjs/common';
import type { PoolClient } from 'pg';

export interface AuditEventInput {
  readonly orgId: string | null;
  readonly actorAccountId: string | null;
  readonly actorMembershipId: string | null;
  readonly eventType: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly metadata?: Record<string, unknown>;
}

export interface OutboxJobInput {
  readonly orgId: string | null;
  readonly topic: string;
  readonly idempotencyKey: string;
  readonly payload: Record<string, unknown>;
}

@Injectable()
export class AuditJobsService {
  /**
   * Appends targeted audit provenance inside the caller's active PostgreSQL transaction.
   * Never creates a noisy global activity feed (Product §24.2).
   */
  public async recordAuditInTx(client: PoolClient, input: AuditEventInput): Promise<void> {
    await client.query(
      `INSERT INTO audit_events (
         org_id, actor_account_id, actor_membership_id, event_type, target_kind, target_id, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        input.orgId,
        input.actorAccountId,
        input.actorMembershipId,
        input.eventType,
        input.targetKind,
        input.targetId,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
  }

  /**
   * Enqueues durable side-effect intent into transactional_outbox inside the same
   * PostgreSQL transaction as the domain mutation (Tech §3.2, §33.3).
   */
  public async enqueueOutboxInTx(client: PoolClient, input: OutboxJobInput): Promise<void> {
    await client.query(
      `INSERT INTO transactional_outbox (org_id, topic, idempotency_key, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [input.orgId, input.topic, input.idempotencyKey, JSON.stringify(input.payload)],
    );
  }
}

@Global()
@Module({
  providers: [AuditJobsService],
  exports: [AuditJobsService],
})
export class AuditJobsModule {}
