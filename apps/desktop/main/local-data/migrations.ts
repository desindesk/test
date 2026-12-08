import type { SqliteDbHandle } from './sqlite-engine.js';

export interface LocalSqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const LOCAL_SQLITE_MIGRATIONS: readonly LocalSqliteMigration[] = [
  {
    version: 1,
    name: 'initial_local_foundation_aead',
    sql: `
      CREATE TABLE IF NOT EXISTS local_leases (
        lease_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        issued_at_iso TEXT NOT NULL,
        envelope_enc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_projects (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        lifecycle TEXT NOT NULL DEFAULT 'active',
        row_revision INTEGER NOT NULL DEFAULT 0,
        sync_status TEXT NOT NULL DEFAULT 'saved_locally',
        updated_at_iso TEXT NOT NULL,
        payload_enc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_drafts (
        draft_id TEXT PRIMARY KEY,
        record_kind TEXT NOT NULL,
        record_id TEXT NOT NULL,
        draft_revision INTEGER NOT NULL,
        updated_at_iso TEXT NOT NULL,
        payload_enc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_pending_ops (
        op_id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'pending_local',
          'sending',
          'server_accepted',
          'conflict',
          'held_restricted',
          'held_revoked',
          'auth_expired',
          'retryable_failure',
          'permanent_validation_failure'
        )),
        client_created_at_iso TEXT NOT NULL,
        updated_at_iso TEXT NOT NULL,
        envelope_enc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_quarantine (
        quarantine_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        record_id TEXT NOT NULL,
        quarantined_at_iso TEXT NOT NULL,
        envelope_enc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_sync_cursors (
        stream_scope TEXT PRIMARY KEY,
        cursor_value TEXT NOT NULL,
        updated_at_iso TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_source_mappings (
        connection_id TEXT PRIMARY KEY,
        physical_source_identity_id TEXT NOT NULL,
        last_verified_at_iso TEXT,
        envelope_enc TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'phase02_local_people_cache',
    sql: `
      CREATE TABLE IF NOT EXISTS local_people_cache (
        cache_key TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        updated_at_iso TEXT NOT NULL,
        payload_enc TEXT NOT NULL
      );
    `,
  },
];

export function runLocalSqliteMigrations(db: SqliteDbHandle): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at_iso TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    db
      .prepare<{ version: number }>('SELECT version FROM local_schema_migrations')
      .all()
      .map((r) => r.version),
  );

  let latestVersion = 0;
  for (const migration of LOCAL_SQLITE_MIGRATIONS) {
    latestVersion = Math.max(latestVersion, migration.version);
    if (applied.has(migration.version)) {
      continue;
    }
    const tx = db.transaction(() => {
      db.exec(migration.sql);
      db.prepare(
        'INSERT INTO local_schema_migrations (version, name, applied_at_iso) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, new Date().toISOString());
    });
    tx();
  }
  return latestVersion;
}
