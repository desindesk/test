import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DomainError } from '@cwos/domain';

/**
 * OS-backed key protection contract (Prompt §10, Tech §40.2):
 * - Electron safeStorage wraps the per-account 256-bit Data Encryption Key (DEK);
 *   safeStorage alone is NOT database encryption.
 * - If OS credential protection is unavailable, MUST fail closed (never downgrade to plaintext).
 */
export interface AccountKeyProvider {
  getOrCreateAccountDbKeyHex(accountId: string): Promise<string>;
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export class ElectronSafeStorageKeyProvider implements AccountKeyProvider {
  constructor(
    private readonly baseDir: string,
    private readonly safeStorage: SafeStorageLike,
  ) {}

  public async getOrCreateAccountDbKeyHex(accountId: string): Promise<string> {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new DomainError(
        'ENCRYPTION_BACKEND_UNAVAILABLE',
        'OS credential protection (safeStorage) is unavailable; refusing unencrypted local database downgrade.',
        503,
      );
    }

    const accountDir = path.join(this.baseDir, 'accounts', accountId);
    const wrappedKeyPath = path.join(accountDir, 'dek.sealed');
    await mkdir(accountDir, { recursive: true });

    try {
      const sealed = await readFile(wrappedKeyPath);
      const hex = this.safeStorage.decryptString(sealed);
      if (!/^[0-9a-f]{64}$/i.test(hex)) {
        throw new Error('Unwrapped DEK failed format validation.');
      }
      return hex;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new DomainError(
          'ENCRYPTION_BACKEND_UNAVAILABLE',
          'Failed to unwrap protected local encryption key.',
          503,
        );
      }
      const newDekHex = randomBytes(32).toString('hex');
      const encrypted = this.safeStorage.encryptString(newDekHex);
      await writeFile(wrappedKeyPath, encrypted, { mode: 0o600 });
      return newDekHex;
    }
  }
}

/**
 * Strictly test-only key provider for automated Vitest native suites where Electron GUI
 * safeStorage is absent. Throws unconditionally if invoked outside NODE_ENV=test.
 */
export class TestOnlyInMemoryKeyProvider implements AccountKeyProvider {
  private readonly keys = new Map<string, string>();

  constructor(private readonly failClosedUnavailable = false) {
    if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
      throw new Error('TestOnlyInMemoryKeyProvider cannot be constructed outside test suites.');
    }
  }

  public async getOrCreateAccountDbKeyHex(accountId: string): Promise<string> {
    if (this.failClosedUnavailable) {
      throw new DomainError(
        'ENCRYPTION_BACKEND_UNAVAILABLE',
        'Simulated OS key backend unavailable; refusing unencrypted local database.',
        503,
      );
    }
    let key = this.keys.get(accountId);
    if (!key) {
      key = randomBytes(32).toString('hex');
      this.keys.set(accountId, key);
    }
    return key;
  }
}
