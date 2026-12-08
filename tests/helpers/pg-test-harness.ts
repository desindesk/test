import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PostgresDatabase, runMigrations } from '@cwos/database';

export interface TestPostgresHarness {
  readonly databaseUrl: string;
  readonly db: PostgresDatabase;
  cleanup(): Promise<void>;
}

function findPostgresBinDir(): string | null {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const hasPgBins = (dir: string): boolean =>
    existsSync(path.join(dir, `initdb${ext}`)) && existsSync(path.join(dir, `postgres${ext}`));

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
    '/opt/homebrew/opt/postgresql@15/bin',
    '/opt/homebrew/opt/postgresql@14/bin',
    '/opt/homebrew/bin',
    '/usr/local/opt/postgresql@18/bin',
    '/usr/local/opt/postgresql@17/bin',
    '/usr/local/opt/postgresql@16/bin',
    '/usr/local/opt/postgresql@15/bin',
    '/usr/local/opt/postgresql@14/bin',
    '/usr/local/bin',
    '/Applications/Postgres.app/Contents/Versions/latest/bin',
    '/usr/lib/postgresql/18/bin',
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/15/bin',
    '/usr/lib/postgresql/14/bin',
  ].filter((d): d is string => Boolean(d));

  for (const dir of candidates) {
    if (hasPgBins(dir)) {
      return dir;
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['initdb'], {
    encoding: 'utf8',
  });
  if (probe.status === 0 && probe.stdout.trim()) {
    return path.dirname(probe.stdout.trim().split(/\r?\n/)[0]!);
  }
  return null;
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr !== 'string') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Could not allocate free port')));
      }
    });
  });
}

async function waitForPortReady(port: number, timeoutMs = 15000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const ready = await new Promise<boolean>((resolve) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
    });
    if (ready) {
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for test PostgreSQL on port ${port}`);
}

/**
 * Provides an isolated real PostgreSQL 18 instance for integration tests.
 * Uses process.env.DATABASE_URL when provided (e.g. CI service container),
 * or initializes an ephemeral local cluster via initdb + postgres.exe without touching host port 5432.
 */
export async function startTestPostgres(): Promise<TestPostgresHarness> {
  if (process.env.DATABASE_URL) {
    const db = new PostgresDatabase(process.env.DATABASE_URL);
    await runMigrations(db);
    return {
      databaseUrl: process.env.DATABASE_URL,
      db,
      cleanup: async () => {
        await db.close();
      },
    };
  }

  const binDir = findPostgresBinDir();
  if (!binDir) {
    throw new Error(
      'PostgreSQL binaries (initdb/postgres) not found and DATABASE_URL not set; cannot run PostgreSQL integration tests.',
    );
  }

  const ext = process.platform === 'win32' ? '.exe' : '';
  const initdb = path.join(binDir, `initdb${ext}`);
  const postgresBin = path.join(binDir, `postgres${ext}`);
  const pgCtl = path.join(binDir, `pg_ctl${ext}`);
  const createdb = path.join(binDir, `createdb${ext}`);

  const dataDir = path.join(os.tmpdir(), `cwos-pg-test-${process.pid}-${Date.now()}`);
  mkdirSync(dataDir, { recursive: true });
  const port = await findFreePort();

  execFileSync(
    initdb,
    ['-D', dataDir, '-U', 'cwos_test', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
    { stdio: 'ignore' },
  );

  // Spawn postgres directly with stdio: 'ignore' so pipe handles never block on Windows
  const pgArgs = ['-D', dataDir, '-h', '127.0.0.1', '-p', String(port)];
  if (process.platform !== 'win32') {
    pgArgs.push('-k', dataDir);
  }
  const pgProc = spawn(postgresBin, pgArgs, {
    stdio: 'ignore',
    detached: false,
  });

  await waitForPortReady(port, 15000);

  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      execFileSync(createdb, ['-h', '127.0.0.1', '-p', String(port), '-U', 'cwos_test', 'cwos_test'], {
        stdio: 'ignore',
      });
      break;
    } catch (err) {
      if (attempt === 14) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  const databaseUrl = `postgres://cwos_test@127.0.0.1:${port}/cwos_test`;
  const db = new PostgresDatabase(databaseUrl, 10);
  await runMigrations(db);

  return {
    databaseUrl,
    db,
    cleanup: async () => {
      await db.close();
      try {
        execFileSync(pgCtl, ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
      } catch {
        pgProc.kill();
      }
      // Give Windows a brief moment to release file locks before temp cleanup
      await new Promise((r) => setTimeout(r, 300));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
