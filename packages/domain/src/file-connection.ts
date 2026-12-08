import { z } from 'zod';
import { WorkSpaceProgressSchema } from './identity.js';

/**
 * Platform-neutral File Connection Engine contracts (Product §§10–15; Tech §§7, 24, 37).
 * Separates:
 * 1. Verified Physical Source Identity
 * 2. Independent Section Source Inclusion
 * 3. Section-specific Contextual Metadata
 */

export const StorageProviderKindSchema = z.enum([
  'local_fs',
  'nas_smb',
  'google_drive',
  'onedrive',
  'dropbox',
]);
export type StorageProviderKind = z.infer<typeof StorageProviderKindSchema>;

export const SourceSectionKindSchema = z.enum([
  'work_space',
  'project_documents',
  'project_library',
  'org_library',
  'note_attachment',
  'scheduled_item_attachment',
]);
export type SourceSectionKind = z.infer<typeof SourceSectionKindSchema>;

export const SourceAvailabilityStateSchema = z.enum([
  'connected',
  'temporarily_unavailable',
  'offline',
  'expired_reauth_required',
  'permission_revoked',
  'intentionally_disconnected',
  'confirmed_deleted',
  'identity_ambiguous',
  'unindexed_or_unsupported',
]);
export type SourceAvailabilityState = z.infer<typeof SourceAvailabilityStateSchema>;

export const IdentityConfidenceSchema = z.enum(['verified', 'ambiguous', 'missing']);
export type IdentityConfidence = z.infer<typeof IdentityConfidenceSchema>;

/** Layer 1: Verified physical source identity (no CW OS binary hosting). */
export interface PhysicalSourceIdentity {
  readonly physicalSourceIdentityId: string;
  readonly providerKind: StorageProviderKind;
  /** Provider object ID or OS volume/inode-index key; never filename alone. */
  readonly providerObjectId: string;
  readonly nodeKind: 'file' | 'folder';
  readonly canonicalDisplayName: string;
  readonly byteSize: number | null;
  readonly modifiedAtIso: string | null;
  readonly identityConfidence: IdentityConfidence;
}

/** Layer 2: Independent inclusion inside a specific CW OS section. */
export interface SourceInclusion {
  readonly sourceInclusionId: string;
  readonly orgId: string;
  readonly projectId: string | null;
  readonly sectionKind: SourceSectionKind;
  readonly physicalSourceIdentityId: string;
  readonly inclusionMode: 'root_folder' | 'individual_item';
  readonly isHiddenInSection: boolean;
  readonly availability: SourceAvailabilityState;
}

/**
 * Layer 3: Section-specific metadata strictly isolated by Product rules:
 * - work_space: Description, Stage, Progress, Reference Number, inferred Application.
 * - project_library / org_library: file-only Description (folders have none).
 * - project_documents: filename-only browser with NO user-maintained metadata.
 */
export const SectionFileContextSchema = z.discriminatedUnion('sectionKind', [
  z.object({
    sectionKind: z.literal('work_space'),
    sourceInclusionId: z.string().uuid(),
    description: z.string().max(2000).nullable(),
    stage: z.string().max(120).nullable(),
    progress: WorkSpaceProgressSchema.nullable(),
    referenceNumber: z.string().max(120).nullable(),
    inferredApplication: z.string().max(120).nullable(),
  }),
  z.object({
    sectionKind: z.literal('project_library'),
    sourceInclusionId: z.string().uuid(),
    nodeKind: z.literal('file'),
    description: z.string().max(2000).nullable(),
  }),
  z.object({
    sectionKind: z.literal('org_library'),
    sourceInclusionId: z.string().uuid(),
    nodeKind: z.literal('file'),
    description: z.string().max(2000).nullable(),
  }),
  z.object({
    sectionKind: z.literal('project_documents'),
    sourceInclusionId: z.string().uuid(),
    // Intentionally zero user-maintained fields (Product §13, UX §32).
  }),
]);
export type SectionFileContext = z.infer<typeof SectionFileContextSchema>;

/** Per-device NAS mapping (FILE-NAS-01: never stores or relays another user's NAS credentials). */
export interface DeviceSourceMapping {
  readonly mappingId: string;
  readonly sourceConnectionId: string;
  readonly deviceId: string;
  readonly actorAccountId: string;
  readonly localMountOrPath: string;
  readonly volumeFingerprint: string;
  readonly lastVerifiedAtIso: string;
  readonly accessibleOnDevice: boolean;
}

export const PhysicalOperationKindSchema = z.enum([
  'create_folder',
  'rename',
  'move',
  'copy',
  'delete_from_storage',
]);
export type PhysicalOperationKind = z.infer<typeof PhysicalOperationKindSchema>;

export const CollisionPolicySchema = z.enum(['keep_both', 'skip', 'replace']);
export type CollisionPolicy = z.infer<typeof CollisionPolicySchema>;

export const StorageOperationStateSchema = z.enum([
  'proposed',
  'precondition_checked',
  'approved',
  'executing',
  'verifying',
  'confirmed',
  'partial_requires_review',
  'failed_precondition',
  'cancelled',
]);
export type StorageOperationState = z.infer<typeof StorageOperationStateSchema>;

/**
 * Enforces Product §§11-12 transfer restrictions:
 * - No direct Project Library -> Organisation Library copy/move.
 * - No direct Project Library -> another Project Library copy/move.
 * - Organisation Library masters cannot be physically moved/mutated via Project reuse.
 */
export function validateLibraryTransferDirection(params: {
  readonly operation: PhysicalOperationKind;
  readonly sourceSection: SourceSectionKind;
  readonly sourceProjectId: string | null;
  readonly destinationSection: SourceSectionKind;
  readonly destinationProjectId: string | null;
}): { readonly allowed: boolean; readonly reason: string } {
  if (params.sourceSection === 'org_library' && params.operation === 'move') {
    return {
      allowed: false,
      reason: 'ORG_LIBRARY_MASTER_CANNOT_BE_MOVED_TO_PROJECT_COPY_FIRST',
    };
  }
  if (
    params.sourceSection === 'project_library' &&
    params.destinationSection === 'org_library'
  ) {
    return {
      allowed: false,
      reason: 'PROJECT_LIBRARY_TO_ORG_LIBRARY_TRANSFER_FORBIDDEN',
    };
  }
  if (
    params.sourceSection === 'project_library' &&
    params.destinationSection === 'project_library' &&
    params.sourceProjectId !== params.destinationProjectId
  ) {
    return {
      allowed: false,
      reason: 'CROSS_PROJECT_LIBRARY_TRANSFER_FORBIDDEN',
    };
  }
  return { allowed: true, reason: 'ALLOWED' };
}
