-- Migration 0006: AI consent & PostgreSQL FTS index, Stripe billing state, external calendar RSVP tokens, and scoped export jobs
-- Enforces:
-- - AI-DATA-01: external storage source content consent defaults OFF; revoking purges index_passages
-- - SEARCH-01: PostgreSQL tsvector + GIN index filtered strictly by Policy Engine
-- - BILL-01: Stripe billing_events idempotency & organisation subscription lifecycle tracking
-- - CAL-RSVP-01: external signed RSVP token state with zero internal data exposure
-- - EXP-01: export_jobs ledger for prepare-time & download-time revalidation

CREATE TABLE IF NOT EXISTS source_content_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  source_connection_id uuid NOT NULL,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  cloud_ai_content_consented boolean NOT NULL DEFAULT false,
  granted_by_account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_connection_id)
);

CREATE TRIGGER source_content_consents_touch_updated_at
  BEFORE UPDATE ON source_content_consents
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS index_passages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  source_connection_id uuid,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  owner_account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  stream_scope text NOT NULL CHECK (stream_scope IN ('org_shared', 'account_private')),
  record_kind text NOT NULL,
  record_id uuid NOT NULL,
  title text NOT NULL,
  excerpt text NOT NULL,
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(excerpt, '')), 'B')
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (stream_scope = 'account_private' AND owner_account_id IS NOT NULL)
    OR stream_scope = 'org_shared'
  )
);

CREATE INDEX IF NOT EXISTS index_passages_fts_gin_idx
  ON index_passages USING GIN (search_vector);

CREATE INDEX IF NOT EXISTS index_passages_org_scope_idx
  ON index_passages (org_id, stream_scope, project_id, source_connection_id);

CREATE TABLE IF NOT EXISTS organisation_subscriptions (
  org_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  stripe_customer_id text,
  stripe_subscription_id text,
  status text NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'canceled', 'restricted')),
  seat_band text NOT NULL,
  current_period_end timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER organisation_subscriptions_touch_updated_at
  BEFORE UPDATE ON organisation_subscriptions
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS billing_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL DEFAULT 'stripe',
  external_event_id text NOT NULL UNIQUE,
  org_id uuid REFERENCES organisations(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_rsvp_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  scheduled_item_id uuid NOT NULL,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  attendee_email citext NOT NULL,
  token_hash text NOT NULL UNIQUE,
  rsvp_status text NOT NULL DEFAULT 'pending'
    CHECK (rsvp_status IN ('pending', 'accepted', 'declined', 'tentative')),
  responded_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  requested_by_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('project', 'organisation', 'personal')),
  target_project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  status text NOT NULL CHECK (status IN ('prepared', 'downloaded', 'denied_on_recheck')),
  omissions jsonb NOT NULL DEFAULT '[]'::jsonb,
  manifest jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  downloaded_at timestamptz
);
