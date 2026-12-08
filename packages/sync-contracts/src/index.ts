import { z } from 'zod';
import { ProjectLifecycleSchema, UuidSchema } from '@cwos/domain';

export const SYNC_PROTOCOL_VERSION = 1;

/**
 * Exact durable local operation states (Technical Spec §35.1, Prompt §11).
 */
export const SyncOperationStateSchema = z.enum([
  'pending_local',
  'sending',
  'server_accepted',
  'conflict',
  'held_restricted',
  'held_revoked',
  'auth_expired',
  'retryable_failure',
  'permanent_validation_failure',
]);
export type SyncOperationState = z.infer<typeof SyncOperationStateSchema>;

export const SyncStreamScopeSchema = z.enum(['org_shared', 'account_private']);
export type SyncStreamScope = z.infer<typeof SyncStreamScopeSchema>;

/**
 * Phase 00 minimal vertical slice supports Project lifecycle/identity mutations
 * and account-private preference/draft test records, extensible for Tasks, Notes, Boards, etc.
 */
export const SyncRecordKindSchema = z.enum([
  'project',
  'project_section',
  'project_subsection',
  'personal_board_draft',
]);
export type SyncRecordKind = z.infer<typeof SyncRecordKindSchema>;

export const ProjectCreateChangeSchema = z.object({
  kind: z.literal('project.create'),
  name: z.string().trim().min(1).max(200),
  sectionId: UuidSchema.nullable().default(null),
  subsectionId: UuidSchema.nullable().default(null),
});

export const ProjectRenameChangeSchema = z.object({
  kind: z.literal('project.rename'),
  name: z.string().trim().min(1).max(200),
});

export const ProjectMoveHierarchyChangeSchema = z.object({
  kind: z.literal('project.move_hierarchy'),
  sectionId: UuidSchema.nullable(),
  subsectionId: UuidSchema.nullable(),
});

export const ProjectSetLifecycleChangeSchema = z.object({
  kind: z.literal('project.set_lifecycle'),
  lifecycle: ProjectLifecycleSchema,
});

export const PersonalBoardDraftSaveChangeSchema = z.object({
  kind: z.literal('personal_board_draft.upsert'),
  title: z.string().max(200),
  description: z.string().max(2000).nullable(),
});

export const SyncChangePayloadSchema = z.discriminatedUnion('kind', [
  ProjectCreateChangeSchema,
  ProjectRenameChangeSchema,
  ProjectMoveHierarchyChangeSchema,
  ProjectSetLifecycleChangeSchema,
  PersonalBoardDraftSaveChangeSchema,
]);
export type SyncChangePayload = z.infer<typeof SyncChangePayloadSchema>;

export const SyncOperationSchema = z.object({
  opId: UuidSchema,
  deviceId: UuidSchema,
  orgId: UuidSchema,
  actorAccountId: UuidSchema,
  membershipId: UuidSchema,
  activationGeneration: z.number().int().positive(),
  streamScope: SyncStreamScopeSchema.default('org_shared'),
  recordKind: SyncRecordKindSchema,
  recordId: UuidSchema,
  /** 0 for record creation; >0 server row_revision for updates. */
  baseRevision: z.number().int().nonnegative(),
  change: SyncChangePayloadSchema,
  dependsOn: z.array(UuidSchema).default([]),
  schemaVersion: z.number().int().positive().default(1),
  clientCreatedAtIso: z.string().datetime(),
});
export type SyncOperation = z.infer<typeof SyncOperationSchema>;

export const SyncPushRequestSchema = z.object({
  protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
  deviceId: UuidSchema,
  leaseId: UuidSchema.nullable().default(null),
  operations: z.array(SyncOperationSchema).min(1).max(100),
});
export type SyncPushRequest = z.infer<typeof SyncPushRequestSchema>;

export const SyncConflictDetailSchema = z.object({
  conflictId: UuidSchema,
  recordKind: SyncRecordKindSchema,
  recordId: UuidSchema,
  serverRevision: z.number().int().positive(),
  expectedBaseRevision: z.number().int().nonnegative(),
  serverSnapshot: z.record(z.unknown()),
  recoverableLocalPayload: z.record(z.unknown()),
  reason: z.string(),
});
export type SyncConflictDetail = z.infer<typeof SyncConflictDetailSchema>;

export const SyncPushOperationResultSchema = z.object({
  opId: UuidSchema,
  recordKind: SyncRecordKindSchema,
  recordId: UuidSchema,
  outcome: SyncOperationStateSchema,
  authoritativeRevision: z.number().int().nonnegative().nullable(),
  idempotentReplay: z.boolean(),
  conflict: SyncConflictDetailSchema.nullable().default(null),
  rejectionCode: z.string().nullable().default(null),
  rejectionMessage: z.string().nullable().default(null),
});
export type SyncPushOperationResult = z.infer<typeof SyncPushOperationResultSchema>;

export const SyncPushResponseSchema = z.object({
  protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
  serverTimeIso: z.string().datetime(),
  results: z.array(SyncPushOperationResultSchema),
  nextPullHint: z.string().nullable(),
});
export type SyncPushResponse = z.infer<typeof SyncPushResponseSchema>;

export const SyncDeltaKindSchema = z.enum(['upsert', 'tombstone', 'redaction_directive']);
export type SyncDeltaKind = z.infer<typeof SyncDeltaKindSchema>;

export const SyncDeltaEntrySchema = z.object({
  seqCursor: z.string(),
  streamScope: SyncStreamScopeSchema,
  recordKind: SyncRecordKindSchema,
  recordId: UuidSchema,
  projectId: UuidSchema.nullable(),
  changeKind: SyncDeltaKindSchema,
  rowRevision: z.number().int().nonnegative(),
  schemaVersion: z.number().int().positive(),
  /** Null on tombstones and redaction directives so revoked payloads never leak. */
  payload: z.record(z.unknown()).nullable(),
  redactionReason: z.string().nullable(),
  occurredAtIso: z.string().datetime(),
});
export type SyncDeltaEntry = z.infer<typeof SyncDeltaEntrySchema>;

export const SyncPullRequestSchema = z.object({
  streamScope: SyncStreamScopeSchema,
  cursor: z.string().nullable().default(null),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type SyncPullRequest = z.infer<typeof SyncPullRequestSchema>;

export const SyncPullResponseSchema = z.object({
  protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
  streamScope: SyncStreamScopeSchema,
  cursor: z.string(),
  nextCursor: z.string(),
  hasMore: z.boolean(),
  serverTimeIso: z.string().datetime(),
  entries: z.array(SyncDeltaEntrySchema),
});
export type SyncPullResponse = z.infer<typeof SyncPullResponseSchema>;

export const SyncBootstrapResponseSchema = z.object({
  protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
  orgId: UuidSchema,
  membershipId: UuidSchema,
  activationGeneration: z.number().int().positive(),
  orgLifecycle: z.enum(['active', 'restricted', 'pending_deletion', 'deleted']),
  cursor: z.string(),
  serverTimeIso: z.string().datetime(),
  projects: z.array(z.record(z.unknown())),
  personalDrafts: z.array(z.record(z.unknown())).default([]),
});
export type SyncBootstrapResponse = z.infer<typeof SyncBootstrapResponseSchema>;

export const QuarantineItemInputSchema = z.object({
  opId: UuidSchema,
  orgId: UuidSchema,
  streamScope: SyncStreamScopeSchema,
  recordKind: SyncRecordKindSchema,
  recordId: UuidSchema,
});

export const QuarantineEvaluateRequestSchema = z.object({
  items: z.array(QuarantineItemInputSchema).min(1).max(100),
});
export type QuarantineEvaluateRequest = z.infer<typeof QuarantineEvaluateRequestSchema>;

export type QuarantineDisposition =
  | 'resubmittable'
  | 'locked_hold_restricted'
  | 'locked_permission_revoked';

export interface QuarantineEvaluationItem {
  readonly opId: string;
  readonly recordId: string;
  readonly streamScope: 'org_shared' | 'account_private';
  readonly ownerOnlyRecoverable: boolean;
  readonly disposition: QuarantineDisposition;
  readonly reason: string;
}

export interface QuarantineEvaluateResponse {
  readonly evaluatedAtIso: string;
  readonly results: readonly QuarantineEvaluationItem[];
}

/**
 * Deterministic canonical JSON serializer (sorted keys recursively, preserving array order)
 * so client and server produce identical SHA-256 payload digests for idempotent replay detection.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const parts = sortedKeys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
  return `{${parts.join(',')}}`;
}

export async function computeCanonicalPayloadDigest(payload: unknown): Promise<string> {
  const canonical = canonicalJsonStringify(payload);
  const encoded = new TextEncoder().encode(canonical);
  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(hashBuffer);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
