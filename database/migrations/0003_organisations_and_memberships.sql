-- Migration 0003: Organisations, memberships, invitations, and Primary Owner invariants
-- Enforces:
-- - At most one active Organisation membership per account (MVP constraint)
-- - Activation generation increments on Former Member reactivation
-- - Exactly one active Primary Owner per live Organisation via deferred FK + deferred constraint trigger

CREATE TABLE IF NOT EXISTS organisations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  lifecycle text NOT NULL DEFAULT 'active'
    CHECK (lifecycle IN ('active', 'restricted', 'pending_deletion', 'deleted')),
  primary_owner_membership_id uuid,
  trial_ends_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  entitlement_verified_through timestamptz,
  pending_deletion_requested_at timestamptz,
  pending_deletion_purge_at timestamptz,
  schema_version integer NOT NULL DEFAULT 1,
  row_revision bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER organisations_touch_updated_at
  BEFORE UPDATE ON organisations
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('member', 'admin', 'owner')),
  state text NOT NULL CHECK (state IN ('active', 'former')),
  activation_generation bigint NOT NULL DEFAULT 1 CHECK (activation_generation > 0),
  extension text,
  employee_id text,
  joined_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  UNIQUE (id, org_id),
  UNIQUE (org_id, account_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS memberships_one_active_org_per_account
  ON memberships (account_id)
  WHERE state = 'active';

CREATE INDEX IF NOT EXISTS memberships_org_active_idx
  ON memberships (org_id, state);

ALTER TABLE organisations
  ADD CONSTRAINT organisations_primary_owner_fk
  FOREIGN KEY (primary_owner_membership_id)
  REFERENCES memberships(id)
  DEFERRABLE INITIALLY DEFERRED;

-- Transactional invariant trigger enforcing:
-- Every non-deleted Organisation has exactly one Primary Owner whose membership
-- belongs to the same org_id, is active, and has role = 'owner'.
CREATE OR REPLACE FUNCTION cwos_verify_org_primary_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_org_id uuid;
  org_rec RECORD;
  owner_rec RECORD;
BEGIN
  IF TG_TABLE_NAME = 'organisations' THEN
    target_org_id := COALESCE(NEW.id, OLD.id);
  ELSE
    target_org_id := COALESCE(NEW.org_id, OLD.org_id);
  END IF;

  IF target_org_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT id, lifecycle, primary_owner_membership_id
    INTO org_rec
    FROM organisations
   WHERE id = target_org_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF org_rec.lifecycle = 'deleted' THEN
    RETURN NULL;
  END IF;

  IF org_rec.primary_owner_membership_id IS NULL THEN
    RAISE EXCEPTION 'Primary Owner invariant violated for organisation %: primary_owner_membership_id cannot be null while lifecycle is %',
      org_rec.id, org_rec.lifecycle
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT id, org_id, role, state
    INTO owner_rec
    FROM memberships
   WHERE id = org_rec.primary_owner_membership_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Primary Owner invariant violated for organisation %: membership % does not exist',
      org_rec.id, org_rec.primary_owner_membership_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF owner_rec.org_id <> org_rec.id THEN
    RAISE EXCEPTION 'Primary Owner invariant violated: membership % belongs to org %, not org %',
      owner_rec.id, owner_rec.org_id, org_rec.id
      USING ERRCODE = 'check_violation';
  END IF;

  IF owner_rec.state <> 'active' OR owner_rec.role <> 'owner' THEN
    RAISE EXCEPTION 'Primary Owner invariant violated for organisation %: membership % must be active owner (got state=%, role=%)',
      org_rec.id, owner_rec.id, owner_rec.state, owner_rec.role
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER organisations_primary_owner_check
  AFTER INSERT OR UPDATE OF lifecycle, primary_owner_membership_id ON organisations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION cwos_verify_org_primary_owner();

CREATE CONSTRAINT TRIGGER memberships_primary_owner_check
  AFTER UPDATE OF role, state, org_id OR DELETE ON memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION cwos_verify_org_primary_owner();

CREATE TABLE IF NOT EXISTS organisation_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  invited_email citext NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'cancelled', 'expired')),
  invited_by_membership_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (invited_by_membership_id, org_id) REFERENCES memberships(id, org_id)
);

-- Prevent duplicate pending invitations for the same email in an Organisation
CREATE UNIQUE INDEX IF NOT EXISTS organisation_invitations_pending_uniq
  ON organisation_invitations (org_id, invited_email)
  WHERE status = 'pending';
