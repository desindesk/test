import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PostgresDatabase } from './db.js';

export interface BackupRestoreVerificationResult {
  readonly sourceMigrationCount: number;
  readonly restoredMigrationCount: number;
  readonly sourceOrganisationCount: number;
  readonly restoredOrganisationCount: number;
  readonly restoredPrimaryOwnerViolations: number;
}

export function findPostgresCliBinDir(): string | null {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const hasCliBins = (dir: string): boolean =>
    existsSync(path.join(dir, `pg_dump${ext}`)) && existsSync(path.join(dir, `psql${ext}`));

  const candidates = [
    process.env.POSTGRES_BIN_DIR,
    process.env.PGBIN,
    'C:\\Program Files\\PostgreSQL\\18\\bin',
    'C:\\Program Files\\PostgreSQL\\17\\bin',
    'C:\\Program Files\\PostgreSQL\\16\\bin',
    'C:\\Program Files\\PostgreSQL\\15\\bin',
    'C:\\Program Files\\PostgreSQL\\14\\bin',
    '/opt/homebrew/opt/postgresql@18/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/bin',
    '/usr/local/opt/postgresql@18/bin',
    '/usr/local/opt/postgresql@17/bin',
    '/usr/local/opt/postgresql@16/bin',
    '/usr/local/bin',
    '/usr/lib/postgresql/18/bin',
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/16/bin',
  ].filter((d): d is string => Boolean(d));

  for (const dir of candidates) {
    if (hasCliBins(dir)) {
      return dir;
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['pg_dump'], {
    encoding: 'utf8',
  });
  if (probe.status === 0 && probe.stdout.trim()) {
    return path.dirname(probe.stdout.trim().split(/\r?\n/)[0]!);
  }
  return null;
}

/**
 * Executes a real `pg_dump` -> `psql` restore verification drill between source and target PostgreSQL URLs (OPS-01),
 * confirming migrations, tenant counts, and Primary Owner constraint invariants survive backup/restore.
 */
export async function verifyDatabaseBackupAndRestore(params: {
  readonly sourceDatabaseUrl: string;
  readonly targetDatabaseUrl: string;
  readonly binDir?: string;
}): Promise<BackupRestoreVerificationResult> {
  const binDir = params.binDir ?? findPostgresCliBinDir();
  if (!binDir) {
    throw new Error('pg_dump/psql binaries not found for PostgreSQL backup/restore verification.');
  }
  const ext = process.platform === 'win32' ? '.exe' : '';
  const pgDump = path.join(binDir, `pg_dump${ext}`);
  const psql = path.join(binDir, `psql${ext}`);

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'cwos-pg-backup-'));
  const dumpFile = path.join(tempDir, 'backup.sql');

  const sourceDb = new PostgresDatabase(params.sourceDatabaseUrl, 2);
  const targetDb = new PostgresDatabase(params.targetDatabaseUrl, 2);
  try {
    execFileSync(
      pgDump,
      [
        '--no-owner',
        '--no-privileges',
        '--clean',
        '--if-exists',
        '-f',
        dumpFile,
        params.sourceDatabaseUrl,
      ],
      { stdio: 'pipe' },
    );

    execFileSync(
      psql,
      ['-v', 'ON_ERROR_STOP=1', '-d', params.targetDatabaseUrl, '-f', dumpFile],
      { stdio: 'pipe' },
    );

    const srcMig = await sourceDb.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM schema_migrations');
    const dstMig = await targetDb.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM schema_migrations');
    const srcOrg = await sourceDb.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM organisations');
    const dstOrg = await targetDb.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM organisations');

    const violations = await targetDb.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt
         FROM organisations o
         LEFT JOIN memberships m ON m.id = o.primary_owner_membership_id
        WHERE o.lifecycle <> 'deleted'
          AND (m.id IS NULL OR m.org_id <> o.id OR m.role <> 'owner' OR m.state <> 'active')`,
    );

    return {
      sourceMigrationCount: Number(srcMig.rows[0]?.cnt ?? 0),
      restoredMigrationCount: Number(dstMig.rows[0]?.cnt ?? 0),
      sourceOrganisationCount: Number(srcOrg.rows[0]?.cnt ?? 0),
      restoredOrganisationCount: Number(dstOrg.rows[0]?.cnt ?? 0),
      restoredPrimaryOwnerViolations: Number(violations.rows[0]?.cnt ?? 0),
    };
  } finally {
    await sourceDb.close();
    await targetDb.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}
