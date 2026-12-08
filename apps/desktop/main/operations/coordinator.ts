import { randomUUID } from 'node:crypto';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { DomainError, type ProjectAccessLevel } from '@cwos/domain';
import type {
  ExecuteFileActionInput,
  FileActionResult,
  PrepareFileActionInput,
  PreparedFileAction,
} from '@cwos/desktop-contracts';
import {
  executeCreatePhysicalFolder,
  executePhysicalDelete,
  executeSafeCopy,
  executeSafeMove,
} from '../../utility/file-operations/executor.js';
import type { MainSourceRegistry } from '../source-registry/registry.js';

interface PreparedActionRecord {
  readonly preparedActionId: string;
  readonly confirmationId: string;
  readonly accountId: string;
  readonly contextId: string;
  readonly input: PrepareFileActionInput;
  readonly sourcePath: string;
  readonly destinationDir: string | null;
  readonly expiresAtMs: number;
}

/**
 * Main-process physical file operation orchestrator (Tech §40.2–40.3):
 * Binds user confirmation to resolved verified source/destination identities,
 * enforces CW OS Project access + OS storage authority before execution.
 */
export class FileOperationCoordinator {
  private readonly preparedActions = new Map<string, PreparedActionRecord>();

  constructor(private readonly registry: MainSourceRegistry) {}

  public async prepare(params: {
    readonly accountId: string;
    readonly projectAccessLevel: ProjectAccessLevel;
    readonly isOrgRestricted: boolean;
    readonly input: PrepareFileActionInput;
  }): Promise<PreparedFileAction> {
    if (params.isOrgRestricted) {
      throw new DomainError(
        'ORG_RESTRICTED',
        'Storage-changing operations are disabled while the Organisation is Restricted.',
        403,
      );
    }

    if (params.input.operation === 'delete_from_storage') {
      if (params.projectAccessLevel !== 'full') {
        throw new DomainError(
          'FORBIDDEN',
          'Delete from Storage requires Project Full Access.',
          403,
        );
      }
    } else if (params.projectAccessLevel === 'view') {
      throw new DomainError('FORBIDDEN', 'Project View access is read-only.', 403);
    }

    const sourceConn = this.registry.getBySourceIdentity(
      params.input.sourceIdentityId,
      params.accountId,
    );

    const destDir = params.input.destinationContainerId
      ? this.registry.getBySourceIdentity(params.input.destinationContainerId, params.accountId)
          .resolvedPath
      : path.dirname(sourceConn.resolvedPath);

    try {
      await access(sourceConn.resolvedPath, constants.R_OK);
    } catch {
      throw new DomainError(
        'STORAGE_AUTHORITY_REQUIRED',
        'OS/provider read permission is unavailable for the physical source.',
        403,
      );
    }

    const preparedActionId = randomUUID();
    const confirmationId = randomUUID();
    this.preparedActions.set(preparedActionId, {
      preparedActionId,
      confirmationId,
      accountId: params.accountId,
      contextId: sourceConn.contextId,
      input: params.input,
      sourcePath: sourceConn.resolvedPath,
      destinationDir: destDir,
      expiresAtMs: Date.now() + 5 * 60 * 1000,
    });

    const requiresExplicitConfirmation =
      params.input.operation === 'delete_from_storage' || params.input.collisionPolicy === 'replace';

    return {
      preparedActionId,
      confirmationId,
      operation: params.input.operation,
      requiresExplicitConfirmation,
      collisionDetected: false,
      impactSummary: `Execute ${params.input.operation} on verified source ${sourceConn.evidence.canonicalName}.`,
    };
  }

  public async execute(params: {
    readonly accountId: string;
    readonly resolveProjectAccess: (contextId: string) => Promise<ProjectAccessLevel>;
    readonly input: ExecuteFileActionInput;
    readonly moveToTrashFn?: (targetPath: string) => Promise<void>;
  }): Promise<FileActionResult> {
    const record = this.preparedActions.get(params.input.preparedActionId);
    if (!record || record.expiresAtMs < Date.now()) {
      this.preparedActions.delete(params.input.preparedActionId);
      throw new DomainError(
        'PRECONDITION_FAILED',
        'Prepared file action expired or does not exist.',
        412,
      );
    }
    if (record.accountId !== params.accountId) {
      throw new DomainError('FORBIDDEN', 'Prepared action belongs to a different account.', 403);
    }
    if (record.confirmationId !== params.input.confirmationId) {
      throw new DomainError('PRECONDITION_FAILED', 'Invalid confirmation token.', 412);
    }

    const currentProjectAccess = await params.resolveProjectAccess(record.contextId);
    if (
      (record.input.operation === 'delete_from_storage' && currentProjectAccess !== 'full') ||
      currentProjectAccess === 'view'
    ) {
      this.preparedActions.delete(params.input.preparedActionId);
      throw new DomainError(
        'FORBIDDEN',
        'Current Project permissions no longer authorise this file operation.',
        403,
      );
    }

    // Consume single-use confirmation so stale/repeated calls never re-execute destructive ops
    this.preparedActions.delete(params.input.preparedActionId);

    if (record.input.operation === 'create_folder') {
      const res = await executeCreatePhysicalFolder(
        record.sourcePath,
        record.input.newName ?? 'New Folder',
      );
      return {
        operationId: record.preparedActionId,
        state: res.state,
        verifiedOutcome: res.verifiedOutcome,
        message: res.message,
      };
    }

    if (record.input.operation === 'copy') {
      const res = await executeSafeCopy({
        sourcePath: record.sourcePath,
        destinationDir: record.destinationDir!,
        collisionPolicy: record.input.collisionPolicy,
        replaceConfirmed: record.input.collisionPolicy === 'replace',
      });
      return {
        operationId: record.preparedActionId,
        state: res.state,
        verifiedOutcome: res.verifiedOutcome,
        message: res.message,
      };
    }

    if (record.input.operation === 'move') {
      const res = await executeSafeMove({
        sourcePath: record.sourcePath,
        destinationDir: record.destinationDir!,
        collisionPolicy: record.input.collisionPolicy,
        replaceConfirmed: record.input.collisionPolicy === 'replace',
        sourceDeleteAuthorised: currentProjectAccess === 'edit' || currentProjectAccess === 'full',
      });
      return {
        operationId: record.preparedActionId,
        state: res.state,
        verifiedOutcome: res.verifiedOutcome,
        message: res.message,
      };
    }

    if (record.input.operation === 'delete_from_storage') {
      const res = await executePhysicalDelete({
        targetPath: record.sourcePath,
        fullAccessAndConfirmed: currentProjectAccess === 'full',
        ...(params.moveToTrashFn ? { moveToTrashFn: params.moveToTrashFn } : {}),
      });
      return {
        operationId: record.preparedActionId,
        state: res.state,
        verifiedOutcome: res.verifiedOutcome,
        message: res.message,
      };
    }

    throw new DomainError('VALIDATION_ERROR', `Unsupported operation ${record.input.operation}`, 400);
  }
}
