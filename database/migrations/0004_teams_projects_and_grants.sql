-- Migration 0004: Organisation Teams, shared Project hierarchy, Projects, and access grants
-- Enforces:
-- - Composite (id, org_id) tenant isolation across all Project/Team relations
-- - Linked Teams may grant View or Edit ONLY (never Full Access)
-- - Direct Project grants track member activation_generation
-- - Project Groups carry zero permission attributes

CREATE TABLE IF NOT EXISTS org_teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  archived_at timestamptz,
  row_revision bigint NOT NULL DEFAULT 1,
  schema_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);

CREATE TRIGGER org_teams_touch_updated_at
  BEFORE UPDATE ON org_teams
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS team_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  team_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  member_generation bigint NOT NULL CHECK (member_generation > 0),
  is_active boolean NOT NULL DEFAULT true,
  added_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, membership_id, member_generation),
  FOREIGN KEY (team_id, org_id) REFERENCES org_teams(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (membership_id, org_id) REFERENCES memberships(id, org_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_sections (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  sort_order integer NOT NULL DEFAULT 0,
  row_revision bigint NOT NULL DEFAULT 1,
  schema_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);

CREATE TABLE IF NOT EXISTS project_subsections (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  section_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  sort_order integer NOT NULL DEFAULT 0,
  row_revision bigint NOT NULL DEFAULT 1,
  schema_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  UNIQUE (id, section_id, org_id),
  FOREIGN KEY (section_id, org_id) REFERENCES project_sections(id, org_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  section_id uuid,
  subsection_id uuid,
  lifecycle text NOT NULL DEFAULT 'active'
    CHECK (lifecycle IN ('active', 'archived', 'trashed')),
  creator_membership_id uuid NOT NULL,
  row_revision bigint NOT NULL DEFAULT 1,
  schema_version integer NOT NULL DEFAULT 1,
  archived_at timestamptz,
  trashed_at timestamptz,
  trash_purge_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  CHECK (subsection_id IS NULL OR section_id IS NOT NULL),
  FOREIGN KEY (creator_membership_id, org_id) REFERENCES memberships(id, org_id),
  FOREIGN KEY (section_id, org_id) REFERENCES project_sections(id, org_id),
  FOREIGN KEY (subsection_id, section_id, org_id) REFERENCES project_subsections(id, section_id, org_id)
);

CREATE INDEX IF NOT EXISTS projects_org_lifecycle_idx
  ON projects (org_id, lifecycle);

CREATE TRIGGER projects_touch_updated_at
  BEFORE UPDATE ON projects
  FOR EACH ROW
  EXECUTE FUNCTION cwos_touch_updated_at();

CREATE TABLE IF NOT EXISTS project_direct_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  member_generation bigint NOT NULL CHECK (member_generation > 0),
  level text NOT NULL CHECK (level IN ('view', 'edit', 'full')),
  is_active boolean NOT NULL DEFAULT true,
  granted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, membership_id, member_generation),
  FOREIGN KEY (project_id, org_id) REFERENCES projects(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (membership_id, org_id) REFERENCES memberships(id, org_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_linked_teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  team_id uuid NOT NULL,
  -- Organisation Teams can grant View or Edit ONLY, never Full Access
  level text NOT NULL CHECK (level IN ('view', 'edit')),
  is_active boolean NOT NULL DEFAULT true,
  linked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, team_id),
  FOREIGN KEY (project_id, org_id) REFERENCES projects(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (team_id, org_id) REFERENCES org_teams(id, org_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_team_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  member_generation bigint NOT NULL CHECK (member_generation > 0),
  is_active boolean NOT NULL DEFAULT true,
  added_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, membership_id, member_generation),
  FOREIGN KEY (project_id, org_id) REFERENCES projects(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (membership_id, org_id) REFERENCES memberships(id, org_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  UNIQUE (id, project_id, org_id),
  FOREIGN KEY (project_id, org_id) REFERENCES projects(id, org_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_group_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  group_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  UNIQUE (group_id, membership_id),
  FOREIGN KEY (group_id, project_id, org_id) REFERENCES project_groups(id, project_id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (membership_id, org_id) REFERENCES memberships(id, org_id) ON DELETE CASCADE
);
