import { access, constants, copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CollisionPolicy, StorageOperationState } from '@cwos/domain';
import { capturePhysicalIdentity, comparePhysicalIdentity } from '../file-identity/identity.js';

export interface SafeCopyMoveResult {
  readonly state: StorageOperationState;
  readonly destinationPath: string | null;
  readonly verifiedOutcome: boolean;
  readonly collisionOutcome: 'none' | 'kept_both' | 'skipped' | 'replaced';
  readonly message: string;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveKeepBothPath(desiredPath: string): Promise<string> {
  if (!(await pathExists(desiredPath))) {
    return desiredPath;
  }
  const dir = path.dirname(desiredPath);
  const ext = path.extname(desiredPath);
  const base = path.basename(desiredPath, ext);
  for (let i = 1; i <= 1000; i++) {
    const suffix = i === 1 ? ' (Copy)' : ` (Copy ${i})`;
    const candidate = path.join(dir, `${base}${suffix}${ext}`);
    if (!(await pathExists(candidate))) {
      return candidate;
    }
  }
  throw new Error('Unable to find collision-safe Keep Both filename.');
}

export async function executeCreatePhysicalFolder(
  parentDir: string,
  folderName: string,
): Promise<SafeCopyMoveResult> {
  const safeName = path.basename(folderName.trim());
  if (!safeName || safeName === '.' || safeName === '..' || safeName !== folderName.trim()) {
    return {
      state: 'failed_precondition',
      destinationPath: null,
      verifiedOutcome: false,
      collisionOutcome: 'none',
      message: 'Invalid folder name.',
    };
  }
  const target = path.join(parentDir, safeName);
  if (await pathExists(target)) {
    return {
      state: 'failed_precondition',
      destinationPath: null,
      verifiedOutcome: false,
      collisionOutcome: 'none',
      message: 'Folder already exists at destination.',
    };
  }
  await mkdir(target, { recursive: false });
  return {
    state: 'confirmed',
    destinationPath: target,
    verifiedOutcome: true,
    collisionOutcome: 'none',
    message: 'Physical folder created.',
  };
}

/**
 * Safe copy executor honouring Keep Both (default), Skip, and explicit Replace.
 * Verifies destination size and header digest before returning confirmed.
 */
export async function executeSafeCopy(params: {
  readonly sourcePath: string;
  readonly destinationDir: string;
  readonly collisionPolicy: CollisionPolicy;
  readonly replaceConfirmed?: boolean;
}): Promise<SafeCopyMoveResult> {
  const sourceName = path.basename(params.sourcePath);
  const initialDest = path.join(params.destinationDir, sourceName);
  const exists = await pathExists(initialDest);

  let finalDest = initialDest;
  let collisionOutcome: SafeCopyMoveResult['collisionOutcome'] = 'none';

  if (exists) {
    if (params.collisionPolicy === 'skip') {
      return {
        state: 'confirmed',
        destinationPath: initialDest,
        verifiedOutcome: true,
        collisionOutcome: 'skipped',
        message: 'Skipped existing destination file.',
      };
    }
    if (params.collisionPolicy === 'replace') {
      if (!params.replaceConfirmed) {
        return {
          state: 'failed_precondition',
          destinationPath: null,
          verifiedOutcome: false,
          collisionOutcome: 'none',
          message: 'Replace requires explicit destructive confirmation.',
        };
      }
      collisionOutcome = 'replaced';
    } else {
      finalDest = await resolveKeepBothPath(initialDest);
      collisionOutcome = 'kept_both';
    }
  }

  const srcEvidence = await capturePhysicalIdentity(params.sourcePath, sourceName);
  await copyFile(params.sourcePath, finalDest);
  const dstEvidence = await capturePhysicalIdentity(finalDest, path.basename(finalDest));

  if (
    srcEvidence.size !== dstEvidence.size ||
    srcEvidence.headerSha256 !== dstEvidence.headerSha256
  ) {
    return {
      state: 'partial_requires_review',
      destinationPath: finalDest,
      verifiedOutcome: false,
      collisionOutcome,
      message: 'Copied destination file failed integrity verification.',
    };
  }

  return {
    state: 'confirmed',
    destinationPath: finalDest,
    verifiedOutcome: true,
    collisionOutcome,
    message: 'File copied and verified.',
  };
}

/**
 * Safe move executor implementing copy -> verify -> separately authorised delete
 * when crossing volumes/providers (Product §15.2, Tech §24.2, §37.2).
 * Never executes source deletion if destination verification fails or is skipped.
 */
export async function executeSafeMove(params: {
  readonly sourcePath: string;
  readonly destinationDir: string;
  readonly collisionPolicy: CollisionPolicy;
  readonly replaceConfirmed?: boolean;
  readonly sourceDeleteAuthorised: boolean;
  readonly simulateVerificationFailure?: boolean;
}): Promise<SafeCopyMoveResult> {
  const srcStat = await stat(params.sourcePath);
  const dstDirStat = await stat(params.destinationDir);
  const sameDevice = srcStat.dev === dstDirStat.dev;

  const sourceName = path.basename(params.sourcePath);
  const desiredDest = path.join(params.destinationDir, sourceName);
  const exists = await pathExists(desiredDest);

  if (exists && params.collisionPolicy === 'skip') {
    return {
      state: 'confirmed',
      destinationPath: desiredDest,
      verifiedOutcome: true,
      collisionOutcome: 'skipped',
      message: 'Move skipped due to existing destination file.',
    };
  }

  if (exists && params.collisionPolicy === 'replace' && !params.replaceConfirmed) {
    return {
      state: 'failed_precondition',
      destinationPath: null,
      verifiedOutcome: false,
      collisionOutcome: 'none',
      message: 'Replace requires explicit destructive confirmation.',
    };
  }

  if (!params.sourceDeleteAuthorised) {
    return {
      state: 'failed_precondition',
      destinationPath: null,
      verifiedOutcome: false,
      collisionOutcome: 'none',
      message: 'Move requires source deletion authority.',
    };
  }

  if (sameDevice && !params.simulateVerificationFailure) {
    const targetPath =
      exists && params.collisionPolicy === 'keep_both'
        ? await resolveKeepBothPath(desiredDest)
        : desiredDest;
    await rename(params.sourcePath, targetPath);
    return {
      state: 'confirmed',
      destinationPath: targetPath,
      verifiedOutcome: true,
      collisionOutcome:
        exists && params.collisionPolicy === 'keep_both'
          ? 'kept_both'
          : exists && params.collisionPolicy === 'replace'
            ? 'replaced'
            : 'none',
      message: 'Same-device move completed.',
    };
  }

  // Cross-volume / cross-provider path: copy -> verify -> separately authorised source delete
  const copyRes = await executeSafeCopy({
    sourcePath: params.sourcePath,
    destinationDir: params.destinationDir,
    collisionPolicy: params.collisionPolicy,
    ...(params.replaceConfirmed !== undefined
      ? { replaceConfirmed: params.replaceConfirmed }
      : {}),
  });

  if (
    params.simulateVerificationFailure ||
    !copyRes.verifiedOutcome ||
    !copyRes.destinationPath
  ) {
    return {
      state: 'partial_requires_review',
      destinationPath: copyRes.destinationPath,
      verifiedOutcome: false,
      collisionOutcome: copyRes.collisionOutcome,
      message:
        'Destination copy could not be verified; source file was NOT deleted (partial_requires_review).',
    };
  }

  const srcEvidence = await capturePhysicalIdentity(params.sourcePath, sourceName);
  const dstEvidence = await capturePhysicalIdentity(
    copyRes.destinationPath,
    path.basename(copyRes.destinationPath),
  );
  // Compare size/header even across volumes where dev/ino differ
  const contentMatches =
    srcEvidence.size === dstEvidence.size && srcEvidence.headerSha256 === dstEvidence.headerSha256;
  const _identityCmp = comparePhysicalIdentity(srcEvidence, dstEvidence);

  if (!contentMatches) {
    return {
      state: 'partial_requires_review',
      destinationPath: copyRes.destinationPath,
      verifiedOutcome: false,
      collisionOutcome: copyRes.collisionOutcome,
      message: 'Cross-volume verification failed; source retained.',
    };
  }

  await rm(params.sourcePath);
  return {
    state: 'confirmed',
    destinationPath: copyRes.destinationPath,
    verifiedOutcome: true,
    collisionOutcome: copyRes.collisionOutcome,
    message: 'Cross-volume copy verified and source removed.',
  };
}

export async function executePhysicalDelete(params: {
  readonly targetPath: string;
  readonly fullAccessAndConfirmed: boolean;
  readonly moveToTrashFn?: (targetPath: string) => Promise<void>;
}): Promise<SafeCopyMoveResult> {
  if (!params.fullAccessAndConfirmed) {
    return {
      state: 'failed_precondition',
      destinationPath: null,
      verifiedOutcome: false,
      collisionOutcome: 'none',
      message: 'Physical deletion requires Project Full Access and explicit confirmation.',
    };
  }

  if (params.moveToTrashFn) {
    await params.moveToTrashFn(params.targetPath);
  } else {
    await rm(params.targetPath, { recursive: true });
  }

  return {
    state: 'confirmed',
    destinationPath: null,
    verifiedOutcome: true,
    collisionOutcome: 'none',
    message: 'Physical source deleted.',
  };
}
