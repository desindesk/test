import { Module } from '@nestjs/common';
import type {
  PhysicalOperationKind,
  PhysicalSourceIdentity,
  StorageProviderKind,
} from '@cwos/domain';

/**
 * Platform-neutral File Connection Engine cloud adapter port.
 * Local/NAS execution runs in the Electron Desktop Companion; cloud storage providers
 * (Google Drive, OneDrive, Dropbox) implement this boundary under explicit user/org OAuth consent.
 */
export interface CloudStorageProviderAdapterPort {
  readonly providerKind: Extract<StorageProviderKind, 'google_drive' | 'onedrive' | 'dropbox'>;
  verifyObjectIdentity(params: {
    readonly connectionId: string;
    readonly providerObjectId: string;
  }): Promise<PhysicalSourceIdentity | null>;
  executeSafeOperation(params: {
    readonly connectionId: string;
    readonly operation: PhysicalOperationKind;
    readonly providerObjectId: string;
    readonly destinationFolderId: string | null;
    readonly idempotencyKey: string;
  }): Promise<{ readonly verified: boolean; readonly resultingObjectId: string | null }>;
}

export const CLOUD_STORAGE_ADAPTERS = Symbol('CWOS_CLOUD_STORAGE_ADAPTERS');

@Module({})
export class SourceRegistryFilesModule {}
