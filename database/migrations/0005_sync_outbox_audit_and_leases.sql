-- Migration 0005: Offline leases, Sync ledger/journal/conflicts, Outbox, Audit, and account-private slice
-- Enforces:
-- - Idempotent operation ledger keyed by (issuer_account_id, device_id, op_id) + payload_digest
-- - Scope-bound sync journal supporting org_shared & account_private streams, tombstones, and redaction directives
-- - SEC-OFF-01 offline workspace lease tracking
-- - Transactional outbox + worker attempt provenance + targeted audit events

CREATE TABLE IF NOT EXISTS offline_workspace_leases (
  lease_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  membership_id uuid NOT NULL,
  activation_generation bigint NOT NULL CHECK (activation_generation > 0),
  device_id uuid NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  entitlement_verified_through timestamptz,
  authorization_epoch bigint NOT NULL DEFAULT 1,
  signature_key_id text NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (membership_id, org_id) REFERENCES memberships(id, org_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS offline_leases_account_device_idx
  ON offline_workspace_leases (account_id, device_id)
  WHERE revoked_at IS NULL;

-- Minimal account-private draft record used by Phase 00 vertical slice to prove
-- account-private ownership isolation (inaccessible even to Organisation Admins/Owners).
CREATE TABLE IF NOT EXISTS personal_board_drafts (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  owner_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT '',
  description text,
  row_revision bigint NOT NULL DEFAULT 1,
  schema_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS personal_board_drafts_owner_idx
  ON personal_board_drafts (org_id, owner_account_id);

CREATE TRIGGER personal_board_drafts_touch_updated_at
  BEFORE UPDATE ON personal_board_drafts
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS sync_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id uuid NOT NULL,
  op_id uuid NOT NULL,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  payload_digest text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN (
    'server_accepted',
    'conflict',
    'held_restricted',
    'held_revoked',
    'auth_expired',
    'retryable_failure',
    'permanent_validation_failure'
  )),
  authoritative_revision bigint,
  response_payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  UNIQUE (issuer_account_id, device_id, op_id)
);

CREATE TABLE IF NOT EXISTS sync_change_log (
  seq_cursor bigserial PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  owner_account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  stream_scope text NOT NULL CHECK (stream_scope IN ('org_shared', 'account_private')),
  record_kind text NOT NULL,
  record_id uuid NOT NULL,
  project_id uuid,
  change_kind text NOT NULL CHECK (change_kind IN ('upsert', 'tombstone', 'redaction_directive')),
  row_revision bigint NOT NULL DEFAULT 0,
  schema_version integer NOT NULL DEFAULT 1,
  payload jsonb,
  redaction_reason text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (stream_scope = 'account_private' AND owner_account_id IS NOT NULL)
    OR stream_scope = 'org_shared'
  )
);

CREATE INDEX IF NOT EXISTS sync_change_log_org_cursor_idx
  ON sync_change_log (org_id, stream_scope, seq_cursor);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  record_kind text NOT NULL,
  record_id uuid NOT NULL,
  actor_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  op_id uuid NOT NULL,
  server_revision bigint NOT NULL,
  expected_base_revision bigint NOT NULL,
  server_snapshot jsonb NOT NULL,
  recoverable_local_payload jsonb NOT NULL,
  resolution_state text NOT NULL DEFAULT 'open'
    CHECK (resolution_state IN ('open', 'resolved', 'discarded')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS transactional_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organisations(id) ON DELETE CASCADE,
  topic text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'dead_letter')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS transactional_outbox_pending_idx
  ON transactional_outbox (status, next_attempt_at)
  WHERE status IN ('pending', 'processing');

CREATE TRIGGER transactional_outbox_touch_updated_at
  BEFORE UPDATE ON transactional_outbox
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS worker_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_id uuid NOT NULL REFERENCES transactional_outbox(id) ON DELETE CASCADE,
  worker_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded', 'failed')),
  error_summary text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organisations(id) ON DELETE SET NULL,
  actor_account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  actor_membership_id uuid,
  event_type text NOT NULL,
  target_kind text NOT NULL,
  target_id uuid NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_events_org_created_idx
  ON audit_events (org_id, created_at DESC);
