/**
 * Browser IndexedDB offline persistence probe & boundary adapter (MOBILE-01, Tech §14, §36.2).
 * Never claims cloud sync parity or native persistence durability when browser storage
 * is ephemeral, private-mode limited, or evicted.
 */
export interface BrowserStorageHealth {
  readonly indexedDbSupported: boolean;
  readonly quotaBytes: number | null;
  readonly usageBytes: number | null;
  readonly persistedGranted: boolean | null;
  readonly writeVerified: boolean;
  readonly evictionRiskDisclosed: boolean;
  readonly diagnosticMessage: string;
}

const PROBE_DB_NAME = 'cwos_browser_persistence_probe_v1';
const PROBE_STORE = 'probe_records';

export async function runBrowserPersistenceProbe(): Promise<BrowserStorageHealth> {
  if (typeof indexedDB === 'undefined') {
    return {
      indexedDbSupported: false,
      quotaBytes: null,
      usageBytes: null,
      persistedGranted: null,
      writeVerified: false,
      evictionRiskDisclosed: true,
      diagnosticMessage: 'IndexedDB is unavailable; offline local drafts cannot persist in this browser context.',
    };
  }

  let quotaBytes: number | null = null;
  let usageBytes: number | null = null;
  let persistedGranted: boolean | null = null;

  if (typeof navigator !== 'undefined' && navigator.storage) {
    try {
      const est = await navigator.storage.estimate();
      quotaBytes = typeof est.quota === 'number' ? est.quota : null;
      usageBytes = typeof est.usage === 'number' ? est.usage : null;
      if (typeof navigator.storage.persisted === 'function') {
        persistedGranted = await navigator.storage.persisted();
      }
    } catch {
      // Some restricted/private browser contexts reject storage.estimate
    }
  }

  try {
    const writeVerified = await new Promise<boolean>((resolve) => {
      const req = indexedDB.open(PROBE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PROBE_STORE)) {
          db.createObjectStore(PROBE_STORE, { keyPath: 'id' });
        }
      };
      req.onerror = () => resolve(false);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(PROBE_STORE, 'readwrite');
          tx.objectStore(PROBE_STORE).put({ id: 'probe', ts: Date.now() });
          tx.oncomplete = () => {
            db.close();
            resolve(true);
          };
          tx.onerror = () => {
            db.close();
            resolve(false);
          };
        } catch {
          db.close();
          resolve(false);
        }
      };
    });

    return {
      indexedDbSupported: true,
      quotaBytes,
      usageBytes,
      persistedGranted,
      writeVerified,
      evictionRiskDisclosed: persistedGranted !== true,
      diagnosticMessage: writeVerified
        ? persistedGranted
          ? 'IndexedDB transaction verified with persistent browser storage.'
          : 'IndexedDB transaction verified; browser storage remains subject to OS/browser eviction (MOBILE-01).'
        : 'IndexedDB open succeeded but transactional commit failed.',
    };
  } catch {
    return {
      indexedDbSupported: true,
      quotaBytes,
      usageBytes,
      persistedGranted,
      writeVerified: false,
      evictionRiskDisclosed: true,
      diagnosticMessage: 'IndexedDB persistence probe threw an error.',
    };
  }
}
