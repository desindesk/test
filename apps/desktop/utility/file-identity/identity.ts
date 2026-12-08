import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import type { IdentityConfidence } from '@cwos/domain';

export interface PhysicalIdentityEvidence {
  readonly dev: number;
  readonly ino: number;
  readonly nodeKind: 'file' | 'folder';
  readonly size: number;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
  readonly headerSha256: string | null;
  readonly canonicalName: string;
}

export async function capturePhysicalIdentity(
  targetPath: string,
  canonicalName: string,
): Promise<PhysicalIdentityEvidence> {
  const s = await stat(targetPath);
  const nodeKind = s.isDirectory() ? 'folder' : 'file';
  let headerSha256: string | null = null;

  if (nodeKind === 'file' && s.size > 0) {
    const fh = await open(targetPath, 'r');
    try {
      const readLen = Math.min(4096, s.size);
      const buf = Buffer.alloc(readLen);
      await fh.read(buf, 0, readLen, 0);
      headerSha256 = createHash('sha256').update(buf).digest('hex');
    } finally {
      await fh.close();
    }
  } else if (nodeKind === 'file') {
    headerSha256 = createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  }

  return {
    dev: s.dev,
    ino: s.ino,
    nodeKind,
    size: s.size,
    mtimeMs: s.mtimeMs,
    birthtimeMs: s.birthtimeMs,
    headerSha256,
    canonicalName,
  };
}

/**
 * Evaluates whether a candidate object on disk confidently matches a previously
 * recorded physical source identity (Product §15, Tech §7.2, §40.4).
 *
 * Filename similarity alone is NEVER sufficient for automatic reconnection.
 * On filesystems where `ino > 0` and `dev` match (same volume, matching nodeKind and header hash),
 * rename/move identity is 'verified'. Otherwise returns 'ambiguous' -> triggers Locate File.
 */
export function comparePhysicalIdentity(
  expected: PhysicalIdentityEvidence,
  candidate: PhysicalIdentityEvidence | null,
): { readonly confidence: IdentityConfidence; readonly reason: string } {
  if (!candidate) {
    return { confidence: 'missing', reason: 'TARGET_NOT_FOUND' };
  }
  if (expected.nodeKind !== candidate.nodeKind) {
    return { confidence: 'ambiguous', reason: 'NODE_KIND_MISMATCH' };
  }

  // Strong POSIX/NTFS volume+inode identity match
  const hasStableInode = expected.ino > 0 && candidate.ino > 0;
  if (hasStableInode && expected.dev === candidate.dev && expected.ino === candidate.ino) {
    if (expected.nodeKind === 'folder') {
      return { confidence: 'verified', reason: 'VOLUME_INODE_MATCH' };
    }
    if (
      expected.headerSha256 &&
      candidate.headerSha256 &&
      expected.headerSha256 === candidate.headerSha256
    ) {
      return { confidence: 'verified', reason: 'VOLUME_INODE_AND_HEADER_MATCH' };
    }
    if (expected.size === candidate.size && Math.abs(expected.birthtimeMs - candidate.birthtimeMs) < 5) {
      return { confidence: 'verified', reason: 'VOLUME_INODE_SIZE_BIRTH_MATCH' };
    }
  }

  // Filename alone (even with matching size) is explicitly ambiguous (no "Possible Match" guessing!)
  return {
    confidence: 'ambiguous',
    reason: 'INSUFFICIENT_IDENTITY_EVIDENCE_LOCATE_REQUIRED',
  };
}
