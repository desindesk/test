import { randomUUID } from 'node:crypto';
import { access, constants, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  DomainError,
  type SourceAvailabilityState,
  type SourceSectionKind,
  type StorageProviderKind,
} from '@cwos/domain';
import { capturePhysicalIdentity, type PhysicalIdentityEvidence } from '../../utility/file-identity/identity.js';

export interface SelectionCapabilityRecord {
  readonly selectionId: string;
  readonly accountId: string;
  readonly orgId: string;
  readonly sectionKind: SourceSectionKind;
  readonly resolvedPath: string;
  readonly displayLabel: string;
  readonly nodeKind: 'file' | 'folder';
  readonly providerKind: Extract<StorageProviderKind, 'local_fs' | 'nas_smb'>;
  readonly expiresAtMs: number;
}

export interface RegisteredLocalConnection {
  readonly connectionId: string;
  readonly accountId: string;
  readonly orgId: string;
  readonly contextId: string;
  readonly sectionKind: SourceSectionKind;
  readonly physicalSourceIdentityId: string;
  readonly providerKind: Extract<StorageProviderKind, 'local_fs' | 'nas_smb'>;
  readonly resolvedPath: string;
  readonly evidence: PhysicalIdentityEvidence;
  readonly availability: SourceAvailabilityState;
  readonly lastVerifiedAtIso: string;
}

/**
 * Main-process capability registry binding OS file/folder selections to opaque IDs.
 * Renderer NEVER passes raw paths to IPC handlers (Tech §40.3).
 */
export class MainSourceRegistry {
  private readonly selectionCapabilities = new Map<string, SelectionCapabilityRecord>();
  private readonly connections = new Map<string, RegisteredLocalConnection>();
  private readonly sourceIdentityMap = new Map<string, RegisteredLocalConnection>();

  public static detectProviderKind(resolvedPath: string): 'local_fs' | 'nas_smb' {
    const trimmed = resolvedPath.trim();
    if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
      return 'nas_smb';
    }
    return 'local_fs';
  }

  public async registerSelectionCapability(params: {
    readonly accountId: string;
    readonly orgId: string;
    readonly sectionKind: SourceSectionKind;
    readonly resolvedPath: string;
  }): Promise<SelectionCapabilityRecord> {
    const normalized = path.resolve(params.resolvedPath);
    const s = await stat(normalized);
    const selectionId = randomUUID();
    const record: SelectionCapabilityRecord = {
      selectionId,
      accountId: params.accountId,
      orgId: params.orgId,
      sectionKind: params.sectionKind,
      resolvedPath: normalized,
      displayLabel: path.basename(normalized) || normalized,
      nodeKind: s.isDirectory() ? 'folder' : 'file',
      providerKind: MainSourceRegistry.detectProviderKind(normalized),
      expiresAtMs: Date.now() + 10 * 60 * 1000,
    };
    this.selectionCapabilities.set(selectionId, record);
    return record;
  }

  public async connectSelection(params: {
    readonly selectionId: string;
    readonly accountId: string;
    readonly orgId: string;
    readonly contextId: string;
    readonly sectionKind: SourceSectionKind;
  }): Promise<RegisteredLocalConnection> {
    const cap = this.selectionCapabilities.get(params.selectionId);
    if (!cap || cap.expiresAtMs < Date.now()) {
      this.selectionCapabilities.delete(params.selectionId);
      throw new DomainError('PRECONDITION_FAILED', 'Source selection capability expired or invalid.', 412);
    }
    if (cap.accountId !== params.accountId || cap.orgId !== params.orgId) {
      throw new DomainError('FORBIDDEN', 'Selection capability does not belong to active account.', 403);
    }
    if (cap.sectionKind !== params.sectionKind) {
      throw new DomainError('VALIDATION_ERROR', 'Selection section mismatch.', 400);
    }

    this.selectionCapabilities.delete(params.selectionId);
    const evidence = await capturePhysicalIdentity(cap.resolvedPath, cap.displayLabel);
    const connectionId = randomUUID();
    const physicalSourceIdentityId = randomUUID();
    const conn: RegisteredLocalConnection = {
      connectionId,
      accountId: params.accountId,
      orgId: params.orgId,
      contextId: params.contextId,
      sectionKind: params.sectionKind,
      physicalSourceIdentityId,
      providerKind: cap.providerKind,
      resolvedPath: cap.resolvedPath,
      evidence,
      availability: 'connected',
      lastVerifiedAtIso: new Date().toISOString(),
    };

    this.connections.set(connectionId, conn);
    this.sourceIdentityMap.set(physicalSourceIdentityId, conn);
    return conn;
  }

  public getConnectionForAccount(connectionId: string, accountId: string): RegisteredLocalConnection {
    const conn = this.connections.get(connectionId);
    if (!conn || conn.accountId !== accountId) {
      throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Source connection not found.', 404);
    }
    return conn;
  }

  public getBySourceIdentity(
    sourceIdentityId: string,
    accountId: string,
  ): RegisteredLocalConnection {
    const conn = this.sourceIdentityMap.get(sourceIdentityId);
    if (!conn || conn.accountId !== accountId) {
      throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Verified source identity not found.', 404);
    }
    return conn;
  }

  public async verifyCurrentAvailability(
    connectionId: string,
    accountId: string,
  ): Promise<SourceAvailabilityState> {
    const conn = this.getConnectionForAccount(connectionId, accountId);
    try {
      await access(conn.resolvedPath, constants.R_OK);
      return 'connected';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') {
        return 'permission_revoked';
      }
      if (code === 'ENOENT') {
        return conn.providerKind === 'nas_smb' ? 'temporarily_unavailable' : 'confirmed_deleted';
      }
      return 'temporarily_unavailable';
    }
  }

  public clearForAccount(accountId: string): void {
    for (const [k, v] of this.selectionCapabilities.entries()) {
      if (v.accountId === accountId) this.selectionCapabilities.delete(k);
    }
    for (const [k, v] of this.connections.entries()) {
      if (v.accountId === accountId) this.connections.delete(k);
    }
    for (const [k, v] of this.sourceIdentityMap.entries()) {
      if (v.accountId === accountId) this.sourceIdentityMap.delete(k);
    }
  }
}
