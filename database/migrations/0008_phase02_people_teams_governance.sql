-- Migration 0008: Phase 02 People, Organisation Teams, Offboarding Invalidation, Notifications & Ownership Governance
-- Enforces:
-- - Authoritative single profile identity on accounts + Org-managed attributes on memberships
-- - Immediate activation_generation invalidation and historical provenance preservation on offboarding/reactivation
-- - Non-duplicate active Organisation Team memberships (`team_memberships_active_uniq`)
-- - Protected ownership governance state machine (`ownership_governance_requests`)
-- - Immediate access invalidation ledger (`access_invalidation_events`)
-- - Consolidated notifications (`notifications`) deduped per (recipient_account_id, trigger_key)

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS avatar_url text,
  ADD COLUMN IF NOT EXISTS profile_revision bigint NOT NULL DEFAULT 1;

ALTER TABLE memberships
  ADD COLUMN IF NOT EXISTS ended_reason text
    CHECK (ended_reason IN ('left', 'removed', 'owner_removed', 'account_deleted') OR ended_reason IS NULL),
  ADD COLUMN IF NOT EXISTS row_revision bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'memberships_touch_updated_at'
  ) THEN
    CREATE TRIGGER memberships_touch_updated_at
      BEFORE UPDATE ON memberships
      FOR EACH ROW
      EXECUTE FUNCTION cwos_touch_updated_at();
  END IF;
END
$$;

ALTER TABLE team_memberships
  ADD COLUMN IF NOT EXISTS removed_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS team_memberships_active_uniq
  ON team_memberships (team_id, membership_id)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS team_memberships_member_active_idx
  ON team_memberships (org_id, membership_id)
  WHERE is_active = true;

CREATE TABLE IF NOT EXISTS ownership_governance_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  request_kind text NOT NULL CHECK (
    request_kind IN ('add_owner', 'transfer_primary_ownership', 'primary_owner_recovery')
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired', 'completed')
  ),
  initiated_by_membership_id uuid NOT NULL,
  target_membership_id uuid,
  target_generation bigint CHECK (target_generation IS NULL OR target_generation > 0),
  verification_evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  responded_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (initiated_by_membership_id, org_id) REFERENCES memberships(id, org_id),
  FOREIGN KEY (target_membership_id, org_id) REFERENCES memberships(id, org_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ownership_pending_transfer_uniq
  ON ownership_governance_requests (org_id)
  WHERE status = 'pending' AND request_kind = 'transfer_primary_ownership';

CREATE UNIQUE INDEX IF NOT EXISTS ownership_pending_add_owner_uniq
  ON ownership_governance_requests (org_id, target_membership_id)
  WHERE status = 'pending' AND request_kind = 'add_owner';

CREATE TABLE IF NOT EXISTS access_invalidation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  membership_id uuid NOT NULL,
  previous_generation bigint NOT NULL CHECK (previous_generation > 0),
  new_generation bigint NOT NULL CHECK (new_generation > 0),
  reason text NOT NULL CHECK (
    reason IN (
      'offboarded',
      'left_organisation',
      'role_changed',
      'team_membership_changed',
      'team_archived',
      'owner_removed',
      'owner_demoted'
    )
  ),
  affected_project_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (membership_id, org_id) REFERENCES memberships(id, org_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS access_invalidation_org_account_idx
  ON access_invalidation_events (org_id, account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organisations(id) ON DELETE CASCADE,
  recipient_account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  recipient_membership_id uuid,
  category text NOT NULL CHECK (
    category IN (
      'membership_offboarding',
      'team_impact',
      'ownership_governance',
      'billing_mandatory',
      'invitation_notice'
    )
  ),
  trigger_key text NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  body text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamptz,
  cleared_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (recipient_account_id, trigger_key)
);

CREATE INDEX IF NOT EXISTS notifications_recipient_unread_idx
  ON notifications (recipient_account_id, created_at DESC)
  WHERE cleared_at IS NULL;
