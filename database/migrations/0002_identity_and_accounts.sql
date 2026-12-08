-- Migration 0002: Identity, canonical verified Email, Auth0/provider mapping, and sessions
-- Enforces:
-- - Stable internal account UUID independent of auth providers
-- - Canonical Email uniqueness (citext)
-- - Unique (issuer, provider_subject) preventing credential collision or silent auto-merge
-- - Online session & fresh reauthentication tracking

CREATE TABLE IF NOT EXISTS accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_email citext NOT NULL UNIQUE,
  email_verified_at timestamptz,
  display_name text NOT NULL DEFAULT '',
  designation text,
  phone text,
  account_status text NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'pending_deletion', 'deleted')),
  schema_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER accounts_touch_updated_at
  BEFORE UPDATE ON accounts
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS auth_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider_kind text NOT NULL CHECK (provider_kind IN ('email_password', 'google', 'microsoft')),
  issuer text NOT NULL,
  provider_subject text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  -- Only explicitly confirmed, freshly reauthenticated account flows may insert here.
  UNIQUE (issuer, provider_subject),
  UNIQUE (account_id, issuer, provider_subject)
);

CREATE INDEX IF NOT EXISTS auth_identities_account_idx
  ON auth_identities (account_id);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id uuid,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  reauthenticated_at timestamptz,
  revoked_at timestamptz,
  user_agent_summary text
);

CREATE INDEX IF NOT EXISTS auth_sessions_active_account_idx
  ON auth_sessions (account_id)
  WHERE revoked_at IS NULL;
