import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  capturePhysicalIdentity,
  type PhysicalIdentityEvidence,
} from '../file-identity/identity.js';

export interface ScannedEntry {
  readonly relativePath: string;
  readonly name: string;
  readonly nodeKind: 'file' | 'folder';
  readonly evidence: PhysicalIdentityEvidence;
  readonly isHiddenTempArtefact: boolean;
}

export interface ScanSourceOptions {
  readonly rootPath: string;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly signal?: AbortSignal;
}

export interface ScanSourceResult {
  readonly status: 'completed' | 'cancelled' | 'partial' | 'unavailable';
  readonly entries: readonly ScannedEntry[];
  readonly fileCount: number;
  readonly folderCount: number;
  readonly checkpoint: string;
  readonly truncatedByLimit: boolean;
  readonly errorCode: string | null;
}

const TEMP_PATTERNS = [/^\.~\$?/, /^~\$/, /\.tmp$/i, /^Thumbs\.db$/i, /^\.DS_Store$/i];

export function isObviousTempArtefact(name: string): boolean {
  return TEMP_PATTERNS.some((re) => re.test(name));
}

/**
 * Bounded directory enumeration utility (Tech §40.1, §40.4).
 * Never runs unbounded recursion in the renderer or main UI thread.
 */
export async function scanDirectoryBounded(
  options: ScanSourceOptions,
): Promise<ScanSourceResult> {
  const maxDepth = options.maxDepth ?? 16;
  const maxEntries = options.maxEntries ?? 10_000;
  const entries: ScannedEntry[] = [];
  let fileCount = 0;
  let folderCount = 0;
  let truncatedByLimit = false;

  try {
    const rootStat = await stat(options.rootPath);
    if (!rootStat.isDirectory()) {
      return {
        status: 'unavailable',
        entries: [],
        fileCount: 0,
        folderCount: 0,
        checkpoint: new Date().toISOString(),
        truncatedByLimit: false,
        errorCode: 'ROOT_NOT_DIRECTORY',
      };
    }
  } catch (err) {
    return {
      status: 'unavailable',
      entries: [],
      fileCount: 0,
      folderCount: 0,
      checkpoint: new Date().toISOString(),
      truncatedByLimit: false,
      errorCode: (err as NodeJS.ErrnoException)?.code ?? 'ROOT_UNAVAILABLE',
    };
  }

  const queue: { dirPath: string; relDir: string; depth: number }[] = [
    { dirPath: options.rootPath, relDir: '', depth: 0 },
  ];

  while (queue.length > 0) {
    if (options.signal?.aborted) {
      return {
        status: 'cancelled',
        entries,
        fileCount,
        folderCount,
        checkpoint: new Date().toISOString(),
        truncatedByLimit,
        errorCode: 'SCAN_CANCELLED',
      };
    }

    const current = queue.shift()!;
    if (current.depth > maxDepth) {
      truncatedByLimit = true;
      continue;
    }

    let dirItems;
    try {
      dirItems = await readdir(current.dirPath, { withFileTypes: true });
    } catch {
      // Partial unavailability of a subfolder does not crash the entire scan
      continue;
    }

    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      if (options.signal?.aborted) {
        return {
          status: 'cancelled',
          entries,
          fileCount,
          folderCount,
          checkpoint: new Date().toISOString(),
          truncatedByLimit,
          errorCode: 'SCAN_CANCELLED',
        };
      }

      if (entries.length >= maxEntries) {
        truncatedByLimit = true;
        break;
      }

      if (item.isSymbolicLink()) {
        // Avoid infinite symlink loops across NAS mounts
        continue;
      }

      const fullPath = path.join(current.dirPath, item.name);
      const relPath = current.relDir ? `${current.relDir}/${item.name}` : item.name;

      try {
        const evidence = await capturePhysicalIdentity(fullPath, item.name);
        entries.push({
          relativePath: relPath,
          name: item.name,
          nodeKind: evidence.nodeKind,
          evidence,
          isHiddenTempArtefact: isObviousTempArtefact(item.name),
        });

        if (evidence.nodeKind === 'folder') {
          folderCount++;
          if (current.depth + 1 <= maxDepth) {
            queue.push({ dirPath: fullPath, relDir: relPath, depth: current.depth + 1 });
          }
        } else {
          fileCount++;
        }
      } catch {
        // Individual unreadable item skipped safely without failing whole tree
      }
    }

    if (truncatedByLimit) {
      break;
    }
  }

  return {
    status: truncatedByLimit ? 'partial' : 'completed',
    entries,
    fileCount,
    folderCount,
    checkpoint: new Date().toISOString(),
    truncatedByLimit,
    errorCode: null,
  };
}
