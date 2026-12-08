import { watch, type FSWatcher } from 'node:fs';
import { comparePhysicalIdentity } from '../file-identity/identity.js';
import { scanDirectoryBounded, type ScannedEntry } from '../scanning/scanner.js';

export interface ReconciliationReport {
  readonly added: readonly ScannedEntry[];
  readonly verifiedMovedOrRenamed: readonly {
    readonly previousRelativePath: string;
    readonly currentEntry: ScannedEntry;
  }[];
  readonly ambiguousMissing: readonly ScannedEntry[];
  readonly rootUnavailable: boolean;
  readonly checkpoint: string;
}

/**
 * Reconciles previous known source snapshot against a fresh bounded scan.
 * Never mistakes a temporarily unavailable share root for physical deletion (Tech §40.4).
 */
export async function reconcileDirectoryState(
  rootPath: string,
  previousEntries: readonly ScannedEntry[],
): Promise<ReconciliationReport> {
  const scan = await scanDirectoryBounded({ rootPath });
  if (scan.status === 'unavailable') {
    return {
      added: [],
      verifiedMovedOrRenamed: [],
      ambiguousMissing: [],
      rootUnavailable: true,
      checkpoint: scan.checkpoint,
    };
  }

  const currentByRelPath = new Map(scan.entries.map((e) => [e.relativePath, e]));
  const matchedCurrentPaths = new Set<string>();
  const verifiedMovedOrRenamed: {
    previousRelativePath: string;
    currentEntry: ScannedEntry;
  }[] = [];
  const ambiguousMissing: ScannedEntry[] = [];

  for (const prev of previousEntries) {
    const samePlace = currentByRelPath.get(prev.relativePath);
    if (samePlace) {
      const cmp = comparePhysicalIdentity(prev.evidence, samePlace.evidence);
      if (cmp.confidence === 'verified') {
        matchedCurrentPaths.add(samePlace.relativePath);
        continue;
      }
    }

    // Search remaining unmatched entries by verified volume+inode+header identity (not filename!)
    let foundVerifiedMove = false;
    for (const candidate of scan.entries) {
      if (matchedCurrentPaths.has(candidate.relativePath)) {
        continue;
      }
      const cmp = comparePhysicalIdentity(prev.evidence, candidate.evidence);
      if (cmp.confidence === 'verified') {
        matchedCurrentPaths.add(candidate.relativePath);
        verifiedMovedOrRenamed.push({
          previousRelativePath: prev.relativePath,
          currentEntry: candidate,
        });
        foundVerifiedMove = true;
        break;
      }
    }

    if (!foundVerifiedMove) {
      ambiguousMissing.push(prev);
    }
  }

  const added = scan.entries.filter((e) => !matchedCurrentPaths.has(e.relativePath));

  return {
    added,
    verifiedMovedOrRenamed,
    ambiguousMissing,
    rootUnavailable: false,
    checkpoint: scan.checkpoint,
  };
}

export class BoundedSourceWatcher {
  private watcher: FSWatcher | null = null;
  private readonly pendingEvents: { eventType: string; filename: string | null; atMs: number }[] =
    [];

  constructor(
    private readonly rootPath: string,
    private readonly maxQueueSize = 1000,
  ) {}

  public start(onActivity: () => void): void {
    if (this.watcher) return;
    this.watcher = watch(this.rootPath, { recursive: true }, (eventType, filename) => {
      if (this.pendingEvents.length < this.maxQueueSize) {
        this.pendingEvents.push({
          eventType,
          filename: filename ? String(filename) : null,
          atMs: Date.now(),
        });
      }
      onActivity();
    });
  }

  public drainEvents() {
    return this.pendingEvents.splice(0, this.pendingEvents.length);
  }

  public stop(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }
}
