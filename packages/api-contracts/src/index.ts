import { z } from 'zod';
import {
  AuthProviderKindSchema,
  OrganisationLifecycleSchema,
  OrganisationRoleSchema,
  ProjectAccessLevelSchema,
  ProjectLifecycleSchema,
  TeamProjectAccessLevelSchema,
  UuidSchema,
} from '@cwos/domain';

export const API_VERSION_PREFIX = '/v1';

export const ApiErrorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    statusCode: z.number().int(),
    requestId: z.string(),
    details: z.record(z.unknown()).optional(),
  }),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

export const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  service: z.string(),
  version: z.string(),
  databaseConnected: z.boolean(),
  timestampIso: z.string().datetime(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const CreateOrganisationRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(160),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});
export type CreateOrganisationRequest = z.infer<typeof CreateOrganisationRequestSchema>;

export const CreateOrganisationResponseSchema = z.object({
  organisationId: UuidSchema,
  displayName: z.string(),
  lifecycle: OrganisationLifecycleSchema,
  primaryOwnerMembershipId: UuidSchema,
  role: OrganisationRoleSchema,
  activationGeneration: z.number().int().positive(),
  trialEndsAtIso: z.string().datetime(),
  idempotentReplay: z.boolean().optional(),
});
export type CreateOrganisationResponse = z.infer<typeof CreateOrganisationResponseSchema>;

export const LinkAuthMethodRequestSchema = z.object({
  provider: AuthProviderKindSchema,
  providerSubject: z.string().min(1).max(255),
  issuer: z.string().min(1).max(255),
  explicitUserConfirmed: z.literal(true),
});
export type LinkAuthMethodRequest = z.infer<typeof LinkAuthMethodRequestSchema>;

export const CreateProjectRequestSchema = z.object({
  id: UuidSchema.optional(),
  name: z.string().trim().min(1).max(200),
  sectionId: UuidSchema.nullable().optional(),
  subsectionId: UuidSchema.nullable().optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const ProjectSummaryDtoSchema = z.object({
  id: UuidSchema,
  orgId: UuidSchema,
  name: z.string(),
  sectionId: UuidSchema.nullable(),
  subsectionId: UuidSchema.nullable(),
  lifecycle: ProjectLifecycleSchema,
  rowRevision: z.number().int().positive(),
  effectiveAccess: ProjectAccessLevelSchema,
  createdAtIso: z.string().datetime(),
});
export type ProjectSummaryDto = z.infer<typeof ProjectSummaryDtoSchema>;

export const UpsertDirectProjectGrantRequestSchema = z.object({
  level: ProjectAccessLevelSchema,
});
export type UpsertDirectProjectGrantRequest = z.infer<
  typeof UpsertDirectProjectGrantRequestSchema
>;

export const UpsertLinkedTeamProjectGrantRequestSchema = z.object({
  level: TeamProjectAccessLevelSchema,
});
export type UpsertLinkedTeamProjectGrantRequest = z.infer<
  typeof UpsertLinkedTeamProjectGrantRequestSchema
>;

export const IssueOfflineLeaseRequestSchema = z.object({
  deviceId: UuidSchema,
});
export type IssueOfflineLeaseRequest = z.infer<typeof IssueOfflineLeaseRequestSchema>;

export const TransferPrimaryOwnerRequestSchema = z.object({
  targetMembershipId: UuidSchema,
  acceptedByTarget: z.boolean(),
});
export type TransferPrimaryOwnerRequest = z.infer<typeof TransferPrimaryOwnerRequestSchema>;

export const InviteMemberRequestSchema = z.object({
  email: z.string().trim().email(),
});
export type InviteMemberRequest = z.infer<typeof InviteMemberRequestSchema>;

export const SetSourceContentConsentRequestSchema = z.object({
  sourceConnectionId: UuidSchema,
  projectId: UuidSchema.nullable().default(null),
  cloudAiContentConsented: z.boolean(),
});
export type SetSourceContentConsentRequest = z.infer<typeof SetSourceContentConsentRequestSchema>;

export const IndexPassageRequestSchema = z.object({
  sourceConnectionId: UuidSchema.nullable().default(null),
  projectId: UuidSchema.nullable().default(null),
  streamScope: z.enum(['org_shared', 'account_private']).default('org_shared'),
  recordKind: z.string().trim().min(1).max(64),
  recordId: UuidSchema,
  title: z.string().trim().min(1).max(200),
  excerpt: z.string().trim().min(1).max(4000),
});
export type IndexPassageRequest = z.infer<typeof IndexPassageRequestSchema>;

export const IssueExternalRsvpRequestSchema = z.object({
  scheduledItemId: UuidSchema,
  projectId: UuidSchema.nullable().default(null),
  attendeeEmail: z.string().trim().email(),
  expiresInHours: z.number().int().min(1).max(720).default(168),
});
export type IssueExternalRsvpRequest = z.infer<typeof IssueExternalRsvpRequestSchema>;

export const ExternalRsvpRespondRequestSchema = z.object({
  token: z.string().min(16).max(512),
  status: z.enum(['accepted', 'declined', 'tentative']),
});
export type ExternalRsvpRespondRequest = z.infer<typeof ExternalRsvpRespondRequestSchema>;

export const PrepareExportRequestSchema = z.object({
  scope: z.enum(['project', 'organisation', 'personal']),
  projectId: UuidSchema.nullable().default(null),
});
export type PrepareExportRequest = z.infer<typeof PrepareExportRequestSchema>;

// --- Phase 01 Authentication, Identity & Pre-Home Contracts ---

export const SignUpEmailRequestSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(128),
  tosAccepted: z.literal(true),
  privacyAcknowledged: z.literal(true),
  marketingOptIn: z.boolean().default(false),
});
export type SignUpEmailRequest = z.infer<typeof SignUpEmailRequestSchema>;

export const SignInEmailRequestSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(128),
  deviceId: UuidSchema.optional(),
});
export type SignInEmailRequest = z.infer<typeof SignInEmailRequestSchema>;

export const ExchangeProviderAuthRequestSchema = z.object({
  provider: z.enum(['google', 'microsoft', 'email_password']),
  authorizationCode: z.string().min(4).max(2048),
  redirectUri: z.string().url().max(512),
  codeVerifier: z.string().min(32).max(256).optional(),
  nonce: z.string().min(8).max(256).optional(),
  mode: z.enum(['sign_in', 'sign_up', 'reauth']).default('sign_in'),
  tosAccepted: z.boolean().optional(),
  privacyAcknowledged: z.boolean().optional(),
  marketingOptIn: z.boolean().optional(),
  deviceId: UuidSchema.optional(),
});
export type ExchangeProviderAuthRequest = z.infer<typeof ExchangeProviderAuthRequestSchema>;

export const ResendVerificationRequestSchema = z.object({
  email: z.string().trim().email().max(320).optional(),
});
export type ResendVerificationRequest = z.infer<typeof ResendVerificationRequestSchema>;

export const VerifyEmailTokenRequestSchema = z.object({
  token: z.string().min(16).max(512),
});
export type VerifyEmailTokenRequest = z.infer<typeof VerifyEmailTokenRequestSchema>;

export const ForgotPasswordRequestSchema = z.object({
  email: z.string().trim().email().max(320),
});
export type ForgotPasswordRequest = z.infer<typeof ForgotPasswordRequestSchema>;

export const ConfirmPasswordResetRequestSchema = z.object({
  token: z.string().min(16).max(512),
  newPassword: z.string().min(8).max(128),
});
export type ConfirmPasswordResetRequest = z.infer<typeof ConfirmPasswordResetRequestSchema>;

export const ChangeCanonicalEmailRequestSchema = z.object({
  newCanonicalEmail: z.string().trim().email().max(320),
});
export type ChangeCanonicalEmailRequest = z.infer<typeof ChangeCanonicalEmailRequestSchema>;

export const RevokeSessionRequestSchema = z.object({
  sessionId: UuidSchema.optional(),
});
export type RevokeSessionRequest = z.infer<typeof RevokeSessionRequestSchema>;

export const AcceptInvitationRequestSchema = z
  .object({
    invitationId: UuidSchema.optional(),
    token: z.string().min(16).max(512).optional(),
  })
  .refine((v) => Boolean(v.invitationId || v.token), {
    message: 'Either invitationId or token is required.',
  });
export type AcceptInvitationRequest = z.infer<typeof AcceptInvitationRequestSchema>;

export const ResolveRoutingRequestSchema = z.object({
  deepLink: z.string().max(512).nullable().optional(),
  invitationToken: z.string().max(512).nullable().optional(),
});
export type ResolveRoutingRequest = z.infer<typeof ResolveRoutingRequestSchema>;

export interface AuthenticatedSessionSummaryDto {
  readonly sessionId: string;
  readonly accountId: string;
  readonly canonicalEmail: string;
  readonly emailVerified: boolean;
  readonly displayName: string;
  readonly recentlyReauthenticated: boolean;
  readonly activeMembership: {
    readonly orgId: string;
    readonly orgDisplayName: string;
    readonly membershipId: string;
    readonly role: z.infer<typeof OrganisationRoleSchema>;
    readonly activationGeneration: number;
    readonly isPrimaryOwner: boolean;
    readonly orgLifecycle: z.infer<typeof OrganisationLifecycleSchema>;
    readonly trialEndsAtIso: string;
    readonly entitlementVerifiedThroughIso: string | null;
  } | null;
}

export interface PendingInvitationDto {
  readonly invitationId: string;
  readonly orgId: string;
  readonly organisationName: string;
  readonly invitedEmail: string;
  readonly expiresAtIso: string;
  readonly createdAtIso: string;
}

export interface InvitationPreviewResponse {
  readonly state:
    | 'requires_auth'
    | 'requires_verification'
    | 'identity_mismatch'
    | 'already_member'
    | 'active_membership_conflict'
    | 'ready'
    | 'unavailable';
  readonly message: string;
  readonly invitationId: string | null;
  readonly organisationName: string | null;
  readonly verifiedTargetEmail: string | null;
}

export interface InvitationAcceptanceResponse {
  readonly accepted: boolean;
  readonly outcome: 'joined_new' | 'reactivated_former' | 'already_member';
  readonly organisationId: string;
  readonly membershipId: string;
  readonly role: 'member' | 'admin' | 'owner';
  readonly activationGeneration: number;
  readonly orgLifecycle: z.infer<typeof OrganisationLifecycleSchema>;
}

export * from './phase02-people.js';
