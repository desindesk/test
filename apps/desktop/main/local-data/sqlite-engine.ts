import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import Database from 'libsql';
import { DomainError } from '@cwos/domain';

interface LibsqlEncryptedDatabase {
  pragma(source: string): unknown;
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  transaction<R>(fn: () => R): () => R;
  close(): void;
}

type LibsqlEncryptedCtor = new (
  path: string,
  opts?: {
    readonly encryptionCipher?: 'aes256cbc';
    readonly encryptionKey?: string;
  },
) => LibsqlEncryptedDatabase;

export interface SqliteStatementLike<T = unknown> {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): T | undefined;
  all(...params: unknown[]): T[];
}

export interface SqliteDbHandle {
  exec(sql: string): void;
  prepare<T = unknown>(sql: string): SqliteStatementLike<T>;
  transaction<R>(fn: () => R): () => R;
  encryptField(aad: string, plaintext: string): string;
  decryptField(aad: string, envelope: string): string;
  close(): void;
}

/**
 * Evaluates and asserts that a SQLite storage path is strictly device-local,
 * rejecting SMB/UNC network shares (Prompt §10, Tech §40.2).
 */
export function assertDeviceLocalSqlitePath(dbPath: string): void {
  const normalized = dbPath.trim();
  if (
    normalized.startsWith('\\\\') ||
    normalized.startsWith('//') ||
    normalized.toLowerCase().startsWith('smb://')
  ) {
    throw new DomainError(
      'DOMAIN_RULE_VIOLATION',
      'Local SQLite persistence must NEVER reside on NAS or SMB shared storage.',
      422,
    );
  }
}

export function encryptAeadEnvelope(keyHex: string, aad: string, plaintext: string): string {
  const key = Buffer.from(keyHex, 'hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptAeadEnvelope(keyHex: string, aad: string, envelope: string): string {
  const parts = envelope.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Malformed encrypted envelope');
  }
  const [, ivB64, tagB64, dataB64] = parts as [string, string, string, string];
  const key = Buffer.from(keyHex, 'hex');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

const SENTINEL_VALUE = 'cwos-local-db-key-sentinel-v1';

function stripLibsqlMetadata<T>(row: T): T {
  if (row && typeof row === 'object' && '_metadata' in row) {
    const clone = { ...(row as Record<string, unknown>) };
    delete clone._metadata;
    return clone as T;
  }
  return row;
}

/**
 * Opens device-local encrypted SQLite using prebuilt N-API `libsql` with:
 * 1. Page-level + WAL-level AES-256-CBC encryption (`encryptionCipher: 'aes256cbc'`),
 *    encrypting schema, table names, B-tree indexes, and WAL frames on disk.
 * 2. Application-layer AES-256-GCM authenticated envelopes with AAD binding
 *    (`accountId:table:recordId`) using the OS-`safeStorage`-wrapped 256-bit DEK.
 */
export function openEncryptedSqliteDatabase(
  dbPath: string,
  keyHex: string,
  accountId = 'default',
): SqliteDbHandle {
  assertDeviceLocalSqlitePath(dbPath);
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) {
    throw new DomainError(
      'ENCRYPTION_BACKEND_UNAVAILABLE',
      'Refusing to open local SQLite without valid 256-bit encryption key.',
      503,
    );
  }

  const EncryptedDatabase = Database as unknown as LibsqlEncryptedCtor;
  const rawDb = new EncryptedDatabase(dbPath, {
    encryptionCipher: 'aes256cbc',
    encryptionKey: keyHex,
  });

  try {
    rawDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
    `);

    // Force immediate page decryption validation before returning handle
    rawDb.exec('SELECT count(*) FROM sqlite_master;');

    rawDb.exec(`
      CREATE TABLE IF NOT EXISTS local_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const sentinelAad = `${accountId}:local_meta:key_sentinel`;
    const existing = rawDb
      .prepare('SELECT value FROM local_meta WHERE key = ?')
      .get('key_sentinel') as { value: string } | undefined;

    if (existing) {
      const verified = decryptAeadEnvelope(keyHex, sentinelAad, existing.value);
      if (verified !== SENTINEL_VALUE) {
        throw new Error('Sentinel verification mismatch');
      }
    } else {
      const sealed = encryptAeadEnvelope(keyHex, sentinelAad, SENTINEL_VALUE);
      rawDb
        .prepare('INSERT INTO local_meta (key, value) VALUES (?, ?)')
        .run('key_sentinel', sealed);
    }

    return {
      exec: (sql: string) => {
        rawDb.exec(sql);
      },
      prepare: <T = unknown>(sql: string): SqliteStatementLike<T> => {
        const stmt = rawDb.prepare(sql);
        return {
          run: (...params: unknown[]) => stmt.run(...params),
          get: (...params: unknown[]) => {
            const row = stmt.get(...params) as T | undefined;
            return row === undefined ? undefined : stripLibsqlMetadata(row);
          },
          all: (...params: unknown[]) => {
            const rows = stmt.all(...params) as T[];
            return rows.map((r) => stripLibsqlMetadata(r));
          },
        };
      },
      transaction: <R>(fn: () => R) => rawDb.transaction(fn),
      encryptField: (aad: string, plaintext: string) =>
        encryptAeadEnvelope(keyHex, `${accountId}:${aad}`, plaintext),
      decryptField: (aad: string, envelope: string) =>
        decryptAeadEnvelope(keyHex, `${accountId}:${aad}`, envelope),
      close: () => {
        try {
          rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Database may already be read-only or shutting down
        }
        rawDb.close();
      },
    };
  } catch (error) {
    try {
      rawDb.close();
    } catch {
      // Ignore close error if open failed
    }
    throw new DomainError(
      'ENCRYPTION_BACKEND_UNAVAILABLE',
      `Failed to unlock encrypted SQLite store: ${error instanceof Error ? error.message : 'key/cipher error'}`,
      503,
    );
  }
}
