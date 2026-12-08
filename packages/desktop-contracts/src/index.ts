import { z } from 'zod';
import {
  CollisionPolicySchema,
  PhysicalOperationKindSchema,
  type SourceAvailabilityState,
  SourceSectionKindSchema,
  type StorageOperationState,
  type StorageProviderKind,
  UuidSchema,
} from '@cwos/domain';
import type { SyncOperationState } from '@cwos/sync-contracts';

/**
 * Strict allowlisted Electron IPC channels (Technical Spec §40.1–40.3).
 * Any channel outside this explicit allowlist MUST fail closed in the main IPC broker.
 */
export const DESKTOP_IPC_CHANNELS = {
  GET_SESSION_CONTEXT: 'cwos:session:get-context',
  GET_LOCAL_SYNC_STATUS: 'cwos:sync:get-status',
  SELECT_SOURCE_INTENT: 'cwos:source:select-intent',
  CONNECT_SOURCE: 'cwos:source:connect',
  GET_SOURCE_STATUS: 'cwos:source:get-status',
  OBSERVE_SOURCE: 'cwos:source:observe',
  OPEN_VERIFIED_SOURCE: 'cwos:source:open-verified',
  PREPARE_FILE_ACTION: 'cwos:file-op:prepare',
  EXECUTE_FILE_ACTION: 'cwos:file-op:execute',
  LIST_LOCAL_PROJECTS: 'cwos:local:list-projects',
  SAVE_LOCAL_PROJECT_DRAFT: 'cwos:local:save-project-draft',
  AUTH_GET_BOOTSTRAP_STATE: 'cwos:auth:get-bootstrap-state',
  AUTH_START_PKCE_LOGIN: 'cwos:auth:start-pkce-login',
  AUTH_COMPLETE_PKCE_CALLBACK: 'cwos:auth:complete-pkce-callback',
  AUTH_SIGN_IN_EMAIL: 'cwos:auth:sign-in-email',
  AUTH_SIGN_UP_EMAIL: 'cwos:auth:sign-up-email',
  AUTH_RESEND_VERIFICATION: 'cwos:auth:resend-verification',
  AUTH_VERIFY_EMAIL: 'cwos:auth:verify-email',
  AUTH_REQUEST_PASSWORD_RESET: 'cwos:auth:request-password-reset',
  AUTH_CONFIRM_PASSWORD_RESET: 'cwos:auth:confirm-password-reset',
  AUTH_CREATE_ORGANISATION: 'cwos:auth:create-organisation',
  AUTH_PREVIEW_INVITATION: 'cwos:auth:preview-invitation',
  AUTH_ACCEPT_INVITATION: 'cwos:auth:accept-invitation',
  AUTH_SIGN_OUT: 'cwos:auth:sign-out',
  PEOPLE_COMMAND: 'cwos:people:command',
} as const;

export type DesktopIpcChannel =
  (typeof DESKTOP_IPC_CHANNELS)[keyof typeof DESKTOP_IPC_CHANNELS];

export const ALLOWED_DESKTOP_IPC_CHANNELS: ReadonlySet<string> = new Set(
  Object.values(DESKTOP_IPC_CHANNELS),
);

/**
 * Main -> Renderer read-only push event channels (never accept renderer invoke calls).
 */
export const DESKTOP_AUTH_EVENTS = {
  STATE_CHANGED: 'cwos:auth:state-changed',
} as const;

export interface DesktopAuthPushEvent {
  readonly bootstrap?: DesktopAuthBootstrapState;
  readonly errorMessage?: string;
}

export const DesktopPeopleCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list_members'), orgId: UuidSchema, search: z.string().max(160).optional() }),
  z.object({ action: z.literal('get_member'), orgId: UuidSchema, membershipId: UuidSchema }),
  z.object({
    action: z.literal('update_member_profile'),
    orgId: UuidSchema,
    membershipId: UuidSchema,
    patch: z.object({
      expectedProfileRevision: z.number().int().positive().optional(),
      displayName: z.string().trim().max(160).optional(),
      designation: z.string().trim().max(160).nullable().optional(),
      phone: z.string().trim().max(64).nullable().optional(),
      avatarUrl: z.string().trim().max(512).nullable().optional(),
      extension: z.string().trim().max(64).nullable().optional(),
      employeeId: z.string().trim().max(128).nullable().optional(),
    }),
  }),
  z.object({ action: z.literal('list_manage_members'), orgId: UuidSchema, search: z.string().max(160).optional() }),
  z.object({ action: z.literal('list_invitations'), orgId: UuidSchema }),
  z.object({ action: z.literal('get_seat_summary'), orgId: UuidSchema }),
  z.object({ action: z.literal('list_former_members'), orgId: UuidSchema, search: z.string().max(160).optional() }),
  z.object({ action: z.literal('invite_member'), orgId: UuidSchema, email: z.string().trim().email() }),
  z.object({ action: z.literal('resend_invitation'), orgId: UuidSchema, invitationId: UuidSchema }),
  z.object({ action: z.literal('cancel_invitation'), orgId: UuidSchema, invitationId: UuidSchema }),
  z.object({
    action: z.literal('change_member_role'),
    orgId: UuidSchema,
    membershipId: UuidSchema,
    targetRole: z.enum(['member', 'admin']),
  }),
  z.object({ action: z.literal('preview_offboard'), orgId: UuidSchema, membershipId: UuidSchema }),
  z.object({ action: z.literal('offboard_member'), orgId: UuidSchema, membershipId: UuidSchema }),
  z.object({ action: z.literal('leave_organisation'), orgId: UuidSchema }),
  z.object({
    action: z.literal('list_teams'),
    orgId: UuidSchema,
    archived: z.boolean().optional(),
    search: z.string().max(160).optional(),
  }),
  z.object({ action: z.literal('create_team'), orgId: UuidSchema, name: z.string().trim().min(1).max(160) }),
  z.object({ action: z.literal('get_team'), orgId: UuidSchema, teamId: UuidSchema }),
  z.object({
    action: z.literal('list_eligible_team_members'),
    orgId: UuidSchema,
    teamId: UuidSchema,
    search: z.string().max(160).optional(),
  }),
  z.object({
    action: z.literal('rename_team'),
    orgId: UuidSchema,
    teamId: UuidSchema,
    name: z.string().trim().min(1).max(160),
    expectedRevision: z.number().int().positive().optional(),
  }),
  z.object({
    action: z.literal('preview_team_impact'),
    orgId: UuidSchema,
    teamId: UuidSchema,
    operation: z.enum(['add_members', 'remove_member']),
    membershipIds: z.array(UuidSchema).min(1).max(200),
  }),
  z.object({
    action: z.literal('add_team_members'),
    orgId: UuidSchema,
    teamId: UuidSchema,
    membershipIds: z.array(UuidSchema).min(1).max(200),
  }),
  z.object({
    action: z.literal('remove_team_member'),
    orgId: UuidSchema,
    teamId: UuidSchema,
    membershipId: UuidSchema,
    retainOnProjectIds: z.array(UuidSchema).default([]),
  }),
  z.object({ action: z.literal('preview_archive_team'), orgId: UuidSchema, teamId: UuidSchema }),
  z.object({ action: z.literal('archive_team'), orgId: UuidSchema, teamId: UuidSchema }),
  z.object({ action: z.literal('restore_team'), orgId: UuidSchema, teamId: UuidSchema }),
  z.object({ action: z.literal('list_notifications'), orgId: UuidSchema }),
  z.object({ action: z.literal('mark_notifications_read'), orgId: UuidSchema }),
]);
export type DesktopPeopleCommandInput = z.infer<typeof DesktopPeopleCommandSchema>;

export const SelectSourceIntentInputSchema = z.object({
  mode: z.enum(['folder', 'files']),
  sectionKind: SourceSectionKindSchema,
});
export type SelectSourceIntentInput = z.infer<typeof SelectSourceIntentInputSchema>;

export interface SelectedSourceCapability {
  readonly selectionId: string;
  readonly displayLabel: string;
  readonly nodeKind: 'file' | 'folder';
  readonly providerKind: 'local_fs' | 'nas_smb';
  readonly expiresAtIso: string;
}

export const ConnectSourceInputSchema = z.object({
  selectionId: UuidSchema,
  contextId: UuidSchema,
  sectionKind: SourceSectionKindSchema,
});
export type ConnectSourceInput = z.infer<typeof ConnectSourceInputSchema>;

export interface ConnectSourceResult {
  readonly connectionId: string;
  readonly physicalSourceIdentityId: string;
  readonly providerKind: StorageProviderKind;
  readonly availability: SourceAvailabilityState;
}

export const GetSourceStatusInputSchema = z.object({
  connectionId: UuidSchema,
});
export type GetSourceStatusInput = z.infer<typeof GetSourceStatusInputSchema>;

export interface SourceStatusResult {
  readonly connectionId: string;
  readonly availability: SourceAvailabilityState;
  readonly lastVerifiedAtIso: string | null;
  readonly entryCount: number | null;
  readonly stale: boolean;
}

export const ObserveSourceInputSchema = z.object({
  connectionId: UuidSchema,
  checkpoint: z.string().max(512).optional(),
});
export type ObserveSourceInput = z.infer<typeof ObserveSourceInputSchema>;

export interface ScanJobStatus {
  readonly scanJobId: string;
  readonly connectionId: string;
  readonly status: 'completed' | 'cancelled' | 'partial' | 'unavailable';
  readonly discoveredFiles: number;
  readonly discoveredFolders: number;
  readonly checkpoint: string;
  readonly errorCode: string | null;
}

export const OpenVerifiedSourceInputSchema = z.object({
  sourceIdentityId: UuidSchema,
  contextId: UuidSchema,
});
export type OpenVerifiedSourceInput = z.infer<typeof OpenVerifiedSourceInputSchema>;

export interface OpenVerifiedSourceResult {
  readonly opened: boolean;
  readonly reason: string;
}

export const PrepareFileActionInputSchema = z.object({
  sourceIdentityId: UuidSchema,
  destinationContainerId: UuidSchema.nullable(),
  operation: PhysicalOperationKindSchema,
  newName: z.string().min(1).max(255).optional(),
  collisionPolicy: CollisionPolicySchema.default('keep_both'),
});
export type PrepareFileActionInput = z.infer<typeof PrepareFileActionInputSchema>;

export interface PreparedFileAction {
  readonly preparedActionId: string;
  readonly confirmationId: string;
  readonly operation: z.infer<typeof PhysicalOperationKindSchema>;
  readonly requiresExplicitConfirmation: boolean;
  readonly collisionDetected: boolean;
  readonly impactSummary: string;
}

export const ExecuteFileActionInputSchema = z.object({
  preparedActionId: UuidSchema,
  confirmationId: UuidSchema,
});
export type ExecuteFileActionInput = z.infer<typeof ExecuteFileActionInputSchema>;

export interface FileActionResult {
  readonly operationId: string;
  readonly state: StorageOperationState;
  readonly verifiedOutcome: boolean;
  readonly message: string;
}

export interface DesktopSessionContext {
  readonly authenticated: boolean;
  readonly accountId: string | null;
  readonly activeOrgId: string | null;
  readonly orgDisplayName: string | null;
  readonly isOffline: boolean;
  readonly offlineLeaseStatus:
    | 'valid'
    | 'lease_expired'
    | 'entitlement_expired'
    | 'revoked'
    | 'org_restricted'
    | 'none';
  readonly localStoreLocked: boolean;
}

export interface LocalSyncStatus {
  readonly pendingOperations: number;
  readonly conflictedOperations: number;
  readonly heldOperations: number;
  readonly lastSyncAttemptIso: string | null;
  readonly stateSummary: SyncOperationState | 'idle';
}

export interface LocalProjectRecordView {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly lifecycle: 'active' | 'archived' | 'trashed';
  readonly rowRevision: number;
  readonly syncStatus: 'saved_locally' | 'pending_sync' | 'server_accepted' | 'conflict' | 'held';
  readonly updatedAtIso: string;
}

export const SaveLocalProjectDraftInputSchema = z.object({
  projectId: UuidSchema.optional(),
  name: z.string().trim().min(1).max(200),
});
export type SaveLocalProjectDraftInput = z.infer<typeof SaveLocalProjectDraftInputSchema>;

export const StartDesktopPkceInputSchema = z.object({
  provider: z.enum(['google', 'microsoft']),
  mode: z.enum(['sign_in', 'sign_up', 'reauth']).default('sign_in'),
  deepLink: z.string().max(512).nullable().optional(),
  invitationToken: z.string().max(512).nullable().optional(),
});
export type StartDesktopPkceInput = z.infer<typeof StartDesktopPkceInputSchema>;

export const CompleteDesktopPkceInputSchema = z.object({
  callbackUrl: z.string().url().max(4096),
});
export type CompleteDesktopPkceInput = z.infer<typeof CompleteDesktopPkceInputSchema>;

export const DesktopEmailSignInInputSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(128),
});
export type DesktopEmailSignInInput = z.infer<typeof DesktopEmailSignInInputSchema>;

export const DesktopEmailSignUpInputSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(128),
  tosAccepted: z.literal(true),
  privacyAcknowledged: z.literal(true),
  marketingOptIn: z.boolean().default(false),
});
export type DesktopEmailSignUpInput = z.infer<typeof DesktopEmailSignUpInputSchema>;

export const DesktopTokenInputSchema = z.object({
  token: z.string().min(1).max(512),
});
export type DesktopTokenInput = z.infer<typeof DesktopTokenInputSchema>;

export const DesktopResetPasswordConfirmSchema = z.object({
  token: z.string().min(16).max(512),
  newPassword: z.string().min(8).max(128),
});
export type DesktopResetPasswordConfirmInput = z.infer<typeof DesktopResetPasswordConfirmSchema>;

export const DesktopCreateOrganisationInputSchema = z.object({
  displayName: z.string().trim().min(1).max(160),
  idempotencyKey: z.string().trim().min(8).max(128),
});
export type DesktopCreateOrganisationInput = z.infer<typeof DesktopCreateOrganisationInputSchema>;

export const DesktopAcceptInvitationInputSchema = z.object({
  invitationId: UuidSchema.optional(),
  token: z.string().min(16).max(512).optional(),
});
export type DesktopAcceptInvitationInput = z.infer<typeof DesktopAcceptInvitationInputSchema>;

export interface DesktopAuthBootstrapState {
  readonly authenticated: boolean;
  readonly isOffline: boolean;
  readonly localStoreLocked: boolean;
  readonly offlineLeaseStatus: DesktopSessionContext['offlineLeaseStatus'];
  readonly emailVerified: boolean;
  readonly canonicalEmail: string | null;
  readonly displayName: string | null;
  readonly routeDestination:
    | 'pre_home_entry'
    | 'email_verification_required'
    | 'no_active_organisation'
    | 'invitation_accept'
    | 'organisation_home'
    | 'deep_link_target'
    | 'deep_link_unavailable'
    | 'org_pending_deletion_primary_owner'
    | 'org_pending_deletion_unavailable';
  readonly routePath: string;
  readonly readOnlyRestricted: boolean;
  readonly noticeMessage: string | null;
  readonly activeMembership: {
    readonly orgId: string;
    readonly orgDisplayName: string;
    readonly role: 'member' | 'admin' | 'owner';
    readonly isPrimaryOwner: boolean;
    readonly orgLifecycle: 'active' | 'restricted' | 'pending_deletion' | 'deleted';
    readonly trialEndsAtIso: string;
  } | null;
  readonly pendingInvitations: readonly {
    readonly invitationId: string;
    readonly orgId: string;
    readonly organisationName: string;
    readonly invitedEmail: string;
    readonly expiresAtIso: string;
  }[];
  readonly pendingDeepLink: string | null;
  readonly pendingInvitationToken: string | null;
}

/**
 * Narrow typed API surface exposed by preload via contextBridge (`window.creativeWorkDesktop`).
 * Never exposes ipcRenderer, raw filesystem paths, credentials, Node modules, or generic invoke().
 */
export interface CreativeWorkDesktop {
  getSessionContext(): Promise<DesktopSessionContext>;
  getLocalSyncStatus(): Promise<LocalSyncStatus>;
  selectSourceIntent(input: SelectSourceIntentInput): Promise<SelectedSourceCapability | null>;
  connectSource(input: ConnectSourceInput): Promise<ConnectSourceResult>;
  getSourceStatus(input: GetSourceStatusInput): Promise<SourceStatusResult>;
  observeSource(input: ObserveSourceInput): Promise<ScanJobStatus>;
  openVerifiedSource(input: OpenVerifiedSourceInput): Promise<OpenVerifiedSourceResult>;
  prepareFileAction(input: PrepareFileActionInput): Promise<PreparedFileAction>;
  executeFileAction(input: ExecuteFileActionInput): Promise<FileActionResult>;
  listLocalProjects(): Promise<readonly LocalProjectRecordView[]>;
  saveLocalProjectDraft(input: SaveLocalProjectDraftInput): Promise<LocalProjectRecordView>;
  getAuthBootstrapState(): Promise<DesktopAuthBootstrapState>;
  startPkceLogin(input: StartDesktopPkceInput): Promise<{ readonly started: boolean; readonly authorizeUrl?: string; readonly state?: string }>;
  completePkceCallback(input: CompleteDesktopPkceInput): Promise<DesktopAuthBootstrapState>;
  signInWithEmail(input: DesktopEmailSignInInput): Promise<DesktopAuthBootstrapState>;
  signUpWithEmail(input: DesktopEmailSignUpInput): Promise<{ readonly email: string; readonly verificationRequired: boolean; readonly message: string }>;
  resendVerificationEmail(email?: string): Promise<{ readonly sent: boolean; readonly message: string }>;
  verifyEmailToken(input: DesktopTokenInput): Promise<{ readonly verified: boolean; readonly bootstrap: DesktopAuthBootstrapState }>;
  requestPasswordReset(email: string): Promise<{ readonly acknowledged: true; readonly message: string }>;
  confirmPasswordReset(input: DesktopResetPasswordConfirmInput): Promise<{ readonly reset: true; readonly message: string }>;
  createOrganisation(input: DesktopCreateOrganisationInput): Promise<DesktopAuthBootstrapState>;
  previewInvitation(token: string): Promise<{
    readonly state: string;
    readonly message: string;
    readonly invitationId: string | null;
    readonly organisationName: string | null;
    readonly verifiedTargetEmail: string | null;
  }>;
  acceptInvitation(input: DesktopAcceptInvitationInput): Promise<DesktopAuthBootstrapState>;
  signOut(): Promise<DesktopAuthBootstrapState>;
  onAuthStateChanged(listener: (event: DesktopAuthPushEvent) => void): () => void;
  peopleCommand(input: DesktopPeopleCommandInput): Promise<unknown>;
}
