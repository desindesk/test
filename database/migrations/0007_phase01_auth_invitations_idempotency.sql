-- Migration 0007: Phase 01 Authentication, Identity Verification, Org Idempotency & Invitations
-- Enforces:
-- - Legal consent & marketing provenance on accounts without mandatory profile onboarding
-- - Online session auth method tracking
-- - Hashed email-verification / canonical-email-change tokens (zero plaintext token storage)
-- - Idempotent Organisation creation ledger keyed by (account_id, idempotency_key)
-- - Secure invitation token hashing, cancellation/acceptance provenance, and pending discovery index

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS tos_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS privacy_acknowledged_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_opt_in boolean NOT NULL DEFAULT false;

ALTER TABLE auth_sessions
  ADD COLUMN IF NOT EXISTS auth_method_used text
    CHECK (auth_method_used IN ('email_password', 'google', 'microsoft')),
  ADD COLUMN IF NOT EXISTS provider_session_ref text;

CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_email citext NOT NULL,
  token_hash text NOT NULL UNIQUE,
  purpose text NOT NULL CHECK (purpose IN ('signup_verify', 'email_change')),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS email_verification_tokens_active_idx
  ON email_verification_tokens (account_id, purpose)
  WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS org_creation_idempotency (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  response_payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, idempotency_key)
);

ALTER TABLE organisation_invitations
  ADD COLUMN IF NOT EXISTS token_hash text UNIQUE,
  ADD COLUMN IF NOT EXISTS accepted_by_membership_id uuid REFERENCES memberships(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sent_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS organisation_invitations_pending_email_idx
  ON organisation_invitations (invited_email)
  WHERE status = 'pending';
