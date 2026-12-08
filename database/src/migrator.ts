import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PostgresDatabase } from './db.js';

export interface MigrationRecord {
  readonly version: string;
  readonly filename: string;
  readonly checksum: string;
  readonly appliedAtIso: string;
}

export function getDefaultMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Resolves cleanly from both database/src and database/dist/src
  const candidateA = path.resolve(here, '../migrations');
  const candidateB = path.resolve(here, '../../migrations');
  return here.includes(`${path.sep}dist${path.sep}`) ? candidateB : candidateA;
}

export async function runMigrations(
  db: PostgresDatabase,
  migrationsDir = getDefaultMigrationsDir(),
): Promise<{ readonly applied: readonly string[]; readonly alreadyApplied: readonly string[] }> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      filename text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const files = (await readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const existing = await db.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations ORDER BY version ASC',
  );
  const existingMap = new Map(existing.rows.map((r) => [r.version, r.checksum]));

  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  for (const filename of files) {
    const version = filename.replace(/\.sql$/, '');
    const fullPath = path.join(migrationsDir, filename);
    const sql = await readFile(fullPath, 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');

    const recordedChecksum = existingMap.get(version);
    if (recordedChecksum) {
      if (recordedChecksum !== checksum) {
        throw new Error(
          `Migration checksum mismatch for ${filename}: recorded=${recordedChecksum}, disk=${checksum}. Never mutate an applied migration.`,
        );
      }
      alreadyApplied.push(filename);
      continue;
    }

    await db.withTransaction(async (client) => {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)',
        [version, filename, checksum],
      );
    });
    applied.push(filename);
  }

  return { applied, alreadyApplied };
}

export async function getMigrationStatus(
  db: PostgresDatabase,
  migrationsDir = getDefaultMigrationsDir(),
): Promise<readonly { filename: string; applied: boolean }[]> {
  const files = (await readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const tableExists = await db.query<{ exists: boolean }>(
    `SELECT EXISTS (
      SELECT 1 FROM information_schema.tables WHERE table_name = 'schema_migrations'
    ) AS exists`,
  );

  const appliedSet = new Set<string>();
  if (tableExists.rows[0]?.exists) {
    const res = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
    for (const row of res.rows) {
      appliedSet.add(row.version);
    }
  }

  return files.map((filename) => ({
    filename,
    applied: appliedSet.has(filename.replace(/\.sql$/, '')),
  }));
}
