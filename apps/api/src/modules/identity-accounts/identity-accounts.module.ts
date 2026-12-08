import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Optional,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  type AuthProviderKind,
  DomainError,
  extractProjectIdFromDeepLink,
  resolvePostAuthDestination,
  sanitizeProtectedDeepLink,
} from '@cwos/domain';
import {
  type AuthenticatedSessionSummaryDto,
  ChangeCanonicalEmailRequestSchema,
  type ChangeCanonicalEmailRequest,
  ConfirmPasswordResetRequestSchema,
  type ConfirmPasswordResetRequest,
  ExchangeProviderAuthRequestSchema,
  type ExchangeProviderAuthRequest,
  ForgotPasswordRequestSchema,
  type ForgotPasswordRequest,
  LinkAuthMethodRequestSchema,
  type LinkAuthMethodRequest,
  ResendVerificationRequestSchema,
  type ResendVerificationRequest,
  ResolveRoutingRequestSchema,
  type ResolveRoutingRequest,
  RevokeSessionRequestSchema,
  type RevokeSessionRequest,
  SignInEmailRequestSchema,
  type SignInEmailRequest,
  SignUpEmailRequestSchema,
  type SignUpEmailRequest,
  VerifyEmailTokenRequestSchema,
  type VerifyEmailTokenRequest,
} from '@cwos/api-contracts';
import { PostgresDatabase } from '@cwos/database';
import {
  AuthCtx,
  type AuthenticatedRequestContext,
  SessionAuthGuard,
  TOKEN_VERIFIER,
  type TokenVerifierPort,
} from '../../common/auth-context.js';
import { signCwosSessionToken } from '../../common/auth-common.module.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';
import {
  Auth0IdentityAdapter,
  type AuthenticatedProviderIdentity,
  IDENTITY_PROVIDER_PORT,
  type IdentityProviderPort,
} from './auth0-identity.adapter.js';
import { AuthRateLimiterService } from './rate-limiter.service.js';

export type {
  AuthenticatedProviderIdentity,
  IdentityProviderPort,
  IdentityProviderVerificationInput,
} from './auth0-identity.adapter.js';
export { Auth0IdentityAdapter, Auth0IdentityAdapter as UnconfiguredAuth0Adapter, IDENTITY_PROVIDER_PORT };

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function deriveClientKey(req: Request, email?: string): string {
  const ip = req.ip || 'unknown';
  return email ? `${ip}:${normalizeEmail(email)}` : ip;
}

@Injectable()
export class IdentityAccountsService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
    @Inject(IDENTITY_PROVIDER_PORT) private readonly identityProvider: IdentityProviderPort,
  ) {}

  /**
   * Builds authoritative AuthenticatedSessionSummaryDto from PostgreSQL state.
   */
  public async getAuthenticatedSessionSummary(params: {
    readonly accountId: string;
    readonly sessionId: string;
    readonly recentlyReauthenticated: boolean;
  }): Promise<AuthenticatedSessionSummaryDto> {
    const accRes = await this.db.query<{
      id: string;
      canonical_email: string;
      email_verified_at: Date | null;
      display_name: string;
    }>(
      `SELECT id, canonical_email, email_verified_at, display_name
         FROM accounts WHERE id = $1`,
      [params.accountId],
    );
    const acc = accRes.rows[0];
    if (!acc) {
      throw new DomainError('UNAUTHENTICATED', 'Account not found.', 401);
    }

    const memRes = await this.db.query<{
      org_id: string;
      org_display_name: string;
      membership_id: string;
      role: 'member' | 'admin' | 'owner';
      activation_generation: string;
      primary_owner_membership_id: string;
      org_lifecycle: 'active' | 'restricted' | 'pending_deletion' | 'deleted';
      trial_ends_at: Date;
      entitlement_verified_through: Date | null;
    }>(
      `SELECT m.org_id,
              o.display_name AS org_display_name,
              m.id AS membership_id,
              m.role,
              m.activation_generation::text,
              o.primary_owner_membership_id,
              o.lifecycle AS org_lifecycle,
              o.trial_ends_at,
              o.entitlement_verified_through
         FROM memberships m
         JOIN organisations o ON o.id = m.org_id
        WHERE m.account_id = $1 AND m.state = 'active'
        LIMIT 1`,
      [params.accountId],
    );
    const mem = memRes.rows[0];

    return {
      sessionId: params.sessionId,
      accountId: acc.id,
      canonicalEmail: acc.canonical_email,
      emailVerified: acc.email_verified_at !== null,
      displayName: acc.display_name || acc.canonical_email,
      recentlyReauthenticated: params.recentlyReauthenticated,
      activeMembership: mem
        ? {
            orgId: mem.org_id,
            orgDisplayName: mem.org_display_name,
            membershipId: mem.membership_id,
            role: mem.role,
            activationGeneration: Number(mem.activation_generation),
            isPrimaryOwner: mem.primary_owner_membership_id === mem.membership_id,
            orgLifecycle: mem.org_lifecycle,
            trialEndsAtIso: mem.trial_ends_at.toISOString(),
            entitlementVerifiedThroughIso: mem.entitlement_verified_through?.toISOString() ?? null,
          }
        : null,
    };
  }

  /**
   * Email + password sign-up (Product §3A.1, UX §41.1):
   * - Enforces Auth0 signup/password policy via IdentityProviderPort.
   * - Prevents account enumeration and duplicate account creation when email already exists.
   * - Requires verification before Organisation creation or joining.
   */
  public async signUpWithEmail(input: SignUpEmailRequest): Promise<{
    readonly verificationRequired: true;
    readonly email: string;
    readonly message: string;
    readonly sessionToken: string | null;
    readonly sessionId: string | null;
  }> {
    const normalizedEmail = normalizeEmail(input.email);

    // Pre-check collision privately without revealing account existence
    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM accounts WHERE canonical_email = $1 LIMIT 1`,
      [normalizedEmail],
    );
    if (existing.rows[0]) {
      return {
        verificationRequired: true,
        email: normalizedEmail,
        message: 'If this email is eligible for registration, verification instructions have been sent.',
        sessionToken: null,
        sessionId: null,
      };
    }

    let providerIdentity: AuthenticatedProviderIdentity;
    try {
      providerIdentity = await this.identityProvider.signUpWithEmailPassword({
        email: normalizedEmail,
        password: input.password,
      });
    } catch (err) {
      if (err instanceof DomainError && err.code === 'CONFLICT') {
        return {
          verificationRequired: true,
          email: normalizedEmail,
          message:
            'If this email is eligible for registration, verification instructions have been sent.',
          sessionToken: null,
          sessionId: null,
        };
      }
      throw err;
    }

    return this.db.withTransaction(async (client) => {
      const collisionCheck = await client.query<{ id: string }>(
        `SELECT id FROM accounts WHERE canonical_email = $1 FOR UPDATE`,
        [normalizedEmail],
      );
      if (collisionCheck.rows[0]) {
        return {
          verificationRequired: true as const,
          email: normalizedEmail,
          message:
            'If this email is eligible for registration, verification instructions have been sent.',
          sessionToken: null,
          sessionId: null,
        };
      }

      const accountId = randomUUID();
      await client.query(
        `INSERT INTO accounts (
           id, canonical_email, email_verified_at, display_name,
           tos_accepted_at, privacy_acknowledged_at, marketing_opt_in, account_status
         ) VALUES ($1, $2, $3, $4, now(), now(), $5, 'active')`,
        [
          accountId,
          normalizedEmail,
          providerIdentity.emailVerified ? new Date() : null,
          providerIdentity.displayName ?? '',
          input.marketingOptIn,
        ],
      );

      await client.query(
        `INSERT INTO auth_identities (account_id, provider_kind, issuer, provider_subject)
         VALUES ($1, 'email_password', $2, $3)`,
        [accountId, providerIdentity.issuer, providerIdentity.providerSubject],
      );

      if (!providerIdentity.emailVerified) {
        const rawVerifyToken = randomBytes(32).toString('base64url');
        await client.query(
          `INSERT INTO email_verification_tokens (
             account_id, target_email, token_hash, purpose, expires_at
           ) VALUES ($1, $2, $3, 'signup_verify', now() + interval '24 hours')`,
          [accountId, normalizedEmail, sha256Hex(rawVerifyToken)],
        );
        await this.auditJobs.enqueueOutboxInTx(client, {
          orgId: null,
          topic: 'auth.verify_email',
          idempotencyKey: `verify-signup:${accountId}:${Date.now()}`,
          payload: {
            accountId,
            targetEmail: normalizedEmail,
            purpose: 'signup_verify',
            verificationTokenForDelivery: rawVerifyToken,
          },
        });
      }

      const sessionId = randomUUID();
      await client.query(
        `INSERT INTO auth_sessions (
           id, account_id, expires_at, reauthenticated_at, auth_method_used
         ) VALUES ($1, $2, now() + interval '7 days', now(), 'email_password')`,
        [sessionId, accountId],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: null,
        actorAccountId: accountId,
        actorMembershipId: null,
        eventType: 'account.created',
        targetKind: 'account',
        targetId: accountId,
        metadata: { provider: 'email_password', marketingOptIn: input.marketingOptIn },
      });

      const sessionToken = signCwosSessionToken({
        accountId,
        sessionId,
        deviceId: null,
      });

      return {
        verificationRequired: true as const,
        email: normalizedEmail,
        message: 'Check your email to verify your address before creating or joining an Organisation.',
        sessionToken,
        sessionId,
      };
    });
  }

  /**
   * Email + password sign-in (Product §3A.1).
   * Always returns neutral authentication failures without disclosing account existence.
   */
  public async signInWithEmail(input: SignInEmailRequest): Promise<{
    readonly sessionToken: string;
    readonly summary: AuthenticatedSessionSummaryDto;
  }> {
    const normalizedEmail = normalizeEmail(input.email);
    const identity = await this.identityProvider.signInWithEmailPassword({
      email: normalizedEmail,
      password: input.password,
    });
    return this.establishSessionForProviderIdentity({
      identity,
      deviceId: input.deviceId ?? null,
      requireExistingOrSignup: false,
      tosAccepted: false,
      privacyAcknowledged: false,
      marketingOptIn: false,
    });
  }

  /**
   * Exchanges Google / Microsoft PKCE authorization code via IdentityProviderPort
   * and enforces strict no-auto-merge, no-silent-email-linking collision protection.
   */
  public async exchangeProviderAuth(input: ExchangeProviderAuthRequest): Promise<{
    readonly sessionToken: string;
    readonly summary: AuthenticatedSessionSummaryDto;
  }> {
    if (input.provider === 'email_password') {
      throw new DomainError('VALIDATION_ERROR', 'Use email sign-in route for email/password.', 400);
    }

    const identity = await this.identityProvider.exchangeAuthorizationCode({
      provider: input.provider,
      authorizationCode: input.authorizationCode,
      redirectUri: input.redirectUri,
      codeVerifier: input.codeVerifier,
      nonce: input.nonce,
    });

    return this.establishSessionForProviderIdentity({
      identity,
      deviceId: input.deviceId ?? null,
      requireExistingOrSignup: input.mode === 'sign_up',
      tosAccepted: Boolean(input.tosAccepted),
      privacyAcknowledged: Boolean(input.privacyAcknowledged),
      marketingOptIn: Boolean(input.marketingOptIn),
    });
  }

  private async establishSessionForProviderIdentity(params: {
    readonly identity: AuthenticatedProviderIdentity;
    readonly deviceId: string | null;
    readonly requireExistingOrSignup: boolean;
    readonly tosAccepted: boolean;
    readonly privacyAcknowledged: boolean;
    readonly marketingOptIn: boolean;
  }): Promise<{
    readonly sessionToken: string;
    readonly summary: AuthenticatedSessionSummaryDto;
  }> {
    const txRes = await this.db.withTransaction(async (client) => {
      const existingIdentity = await client.query<{ account_id: string }>(
        `SELECT account_id FROM auth_identities WHERE issuer = $1 AND provider_subject = $2 FOR UPDATE`,
        [params.identity.issuer, params.identity.providerSubject],
      );

      let accountId: string;
      if (existingIdentity.rows[0]) {
        accountId = existingIdentity.rows[0].account_id;
        const accRes = await client.query<{
          account_status: string;
          email_verified_at: Date | null;
          canonical_email: string;
        }>(
          `SELECT account_status, email_verified_at, canonical_email
             FROM accounts WHERE id = $1 FOR UPDATE`,
          [accountId],
        );
        const acc = accRes.rows[0];
        if (!acc || acc.account_status !== 'active') {
          throw new DomainError('UNAUTHENTICATED', 'Account is deleted or unavailable.', 401);
        }
        // Only mark verified if canonical email matches verified provider email
        if (
          !acc.email_verified_at &&
          params.identity.emailVerified &&
          normalizeEmail(acc.canonical_email) === normalizeEmail(params.identity.email)
        ) {
          await client.query(`UPDATE accounts SET email_verified_at = now() WHERE id = $1`, [
            accountId,
          ]);
        }
      } else {
        // Provider subject has not been linked to an internal account yet.
        // CRITICAL COLLISION GUARD (§11): never auto-link or merge merely because emails match!
        const emailOwner = await client.query<{ id: string }>(
          `SELECT id FROM accounts WHERE canonical_email = $1 FOR UPDATE`,
          [normalizeEmail(params.identity.email)],
        );
        if (emailOwner.rows[0]) {
          throw new DomainError(
            'CONFLICT',
            'Sign in with your already trusted sign-in method first. Additional sign-in methods can be linked deliberately in Account & Security.',
            409,
            { collisionRequiresTrustedSignIn: true },
          );
        }

        if (params.requireExistingOrSignup && (!params.tosAccepted || !params.privacyAcknowledged)) {
          throw new DomainError(
            'PRECONDITION_FAILED',
            'Please accept the Terms of Service and acknowledge the Privacy Policy to create an account.',
            412,
            { requiresLegalAcceptance: true },
          );
        }

        accountId = randomUUID();
        const email = normalizeEmail(params.identity.email);
        await client.query(
          `INSERT INTO accounts (
             id, canonical_email, email_verified_at, display_name,
             tos_accepted_at, privacy_acknowledged_at, marketing_opt_in, account_status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active')`,
          [
            accountId,
            email,
            params.identity.emailVerified ? new Date() : null,
            params.identity.displayName ?? '',
            params.tosAccepted ? new Date() : new Date(),
            params.privacyAcknowledged ? new Date() : new Date(),
            params.marketingOptIn,
          ],
        );

        await client.query(
          `INSERT INTO auth_identities (account_id, provider_kind, issuer, provider_subject)
           VALUES ($1, $2, $3, $4)`,
          [
            accountId,
            params.identity.provider,
            params.identity.issuer,
            params.identity.providerSubject,
          ],
        );

        if (!params.identity.emailVerified) {
          const rawVerifyToken = randomBytes(32).toString('base64url');
          await client.query(
            `INSERT INTO email_verification_tokens (
               account_id, target_email, token_hash, purpose, expires_at
             ) VALUES ($1, $2, $3, 'signup_verify', now() + interval '24 hours')`,
            [accountId, email, sha256Hex(rawVerifyToken)],
          );
          await this.auditJobs.enqueueOutboxInTx(client, {
            orgId: null,
            topic: 'auth.verify_email',
            idempotencyKey: `verify-provider:${accountId}:${Date.now()}`,
            payload: {
              accountId,
              targetEmail: email,
              purpose: 'signup_verify',
              verificationTokenForDelivery: rawVerifyToken,
            },
          });
        }

        await this.auditJobs.recordAuditInTx(client, {
          orgId: null,
          actorAccountId: accountId,
          actorMembershipId: null,
          eventType: 'account.created',
          targetKind: 'account',
          targetId: accountId,
          metadata: { provider: params.identity.provider },
        });
      }

      const sessionId = randomUUID();
      await client.query(
        `INSERT INTO auth_sessions (
           id, account_id, device_id, expires_at, reauthenticated_at, auth_method_used
         ) VALUES ($1, $2, $3, now() + interval '7 days', now(), $4)`,
        [sessionId, accountId, params.deviceId, params.identity.provider],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: null,
        actorAccountId: accountId,
        actorMembershipId: null,
        eventType: 'account.signed_in',
        targetKind: 'auth_session',
        targetId: sessionId,
        metadata: { provider: params.identity.provider },
      });

      return { accountId, sessionId };
    });

    const summary = await this.getAuthenticatedSessionSummary({
      accountId: txRes.accountId,
      sessionId: txRes.sessionId,
      recentlyReauthenticated: true,
    });
    const sessionToken = signCwosSessionToken({
      accountId: txRes.accountId,
      sessionId: txRes.sessionId,
      deviceId: params.deviceId,
    });

    return { sessionToken, summary };
  }

  public async resendVerificationEmail(params: {
    readonly authenticatedAccountId: string | null;
    readonly input: ResendVerificationRequest;
  }): Promise<{ readonly sent: true; readonly message: string }> {
    await this.db.withTransaction(async (client) => {
      const targetQuery = params.authenticatedAccountId
        ? await client.query<{
            id: string;
            canonical_email: string;
            email_verified_at: Date | null;
          }>(
            `SELECT id, canonical_email, email_verified_at FROM accounts WHERE id = $1 FOR UPDATE`,
            [params.authenticatedAccountId],
          )
        : params.input.email
          ? await client.query<{
              id: string;
              canonical_email: string;
              email_verified_at: Date | null;
            }>(
              `SELECT id, canonical_email, email_verified_at FROM accounts WHERE canonical_email = $1 FOR UPDATE`,
              [normalizeEmail(params.input.email)],
            )
          : { rows: [] };

      const acc = targetQuery.rows[0];
      if (!acc || acc.email_verified_at !== null) {
        return;
      }

      await client.query(
        `UPDATE email_verification_tokens
            SET consumed_at = now()
          WHERE account_id = $1 AND purpose = 'signup_verify' AND consumed_at IS NULL`,
        [acc.id],
      );

      const rawToken = randomBytes(32).toString('base64url');
      await client.query(
        `INSERT INTO email_verification_tokens (
           account_id, target_email, token_hash, purpose, expires_at
         ) VALUES ($1, $2, $3, 'signup_verify', now() + interval '24 hours')`,
        [acc.id, acc.canonical_email, sha256Hex(rawToken)],
      );

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId: null,
        topic: 'auth.verify_email',
        idempotencyKey: `verify-resend:${acc.id}:${Date.now()}:${randomUUID().slice(0, 8)}`,
        payload: {
          accountId: acc.id,
          targetEmail: acc.canonical_email,
          purpose: 'signup_verify',
          verificationTokenForDelivery: rawToken,
        },
      });
    });

    return {
      sent: true,
      message: 'If your email still requires verification, a fresh verification link has been sent.',
    };
  }

  public async confirmEmailVerification(
    input: VerifyEmailTokenRequest,
  ): Promise<{ readonly verified: true; readonly accountId: string }> {
    const tokenHash = sha256Hex(input.token);
    return this.db.withTransaction(async (client) => {
      const tokRes = await client.query<{
        id: string;
        account_id: string;
        target_email: string;
        expires_at: Date;
        consumed_at: Date | null;
      }>(
        `SELECT id, account_id, target_email, expires_at, consumed_at
           FROM email_verification_tokens
          WHERE token_hash = $1 AND purpose = 'signup_verify'
          FOR UPDATE`,
        [tokenHash],
      );

      const tok = tokRes.rows[0];
      if (!tok || tok.consumed_at !== null) {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Verification link is invalid or has already been used.',
          412,
          { canResend: true },
        );
      }

      if (tok.expires_at.getTime() <= Date.now()) {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Verification link has expired. Request a fresh verification email.',
          412,
          { expired: true, canResend: true },
        );
      }

      const conflictRes = await client.query<{ id: string }>(
        `SELECT id FROM accounts WHERE canonical_email = $1 AND id <> $2 LIMIT 1`,
        [tok.target_email, tok.account_id],
      );
      if (conflictRes.rows[0]) {
        throw new DomainError('CONFLICT', 'Email address is already claimed by another account.', 409);
      }

      await client.query(`UPDATE email_verification_tokens SET consumed_at = now() WHERE id = $1`, [
        tok.id,
      ]);
      await client.query(
        `UPDATE accounts SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`,
        [tok.account_id],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: null,
        actorAccountId: tok.account_id,
        actorMembershipId: null,
        eventType: 'account.email_verified',
        targetKind: 'account',
        targetId: tok.account_id,
      });

      return { verified: true as const, accountId: tok.account_id };
    });
  }

  public async requestPasswordReset(
    input: ForgotPasswordRequest,
  ): Promise<{ readonly acknowledged: true; readonly message: string }> {
    const normalizedEmail = normalizeEmail(input.email);
    const eligibleRes = await this.db.query<{ id: string }>(
      `SELECT a.id
         FROM accounts a
         JOIN auth_identities ai ON ai.account_id = a.id
        WHERE a.canonical_email = $1
          AND a.account_status = 'active'
          AND ai.provider_kind = 'email_password'
        LIMIT 1`,
      [normalizedEmail],
    );

    if (eligibleRes.rows[0]) {
      await this.identityProvider.requestPasswordReset(normalizedEmail);
    }

    return {
      acknowledged: true,
      message:
        'If an eligible email and password account exists for that address, password recovery instructions have been sent.',
    };
  }

  public async confirmPasswordReset(
    input: ConfirmPasswordResetRequest,
  ): Promise<{ readonly reset: true; readonly message: string }> {
    const subjectRef = await this.identityProvider.confirmPasswordReset({
      token: input.token,
      newPassword: input.newPassword,
    });

    if (subjectRef) {
      await this.db.withTransaction(async (client) => {
        const identityRes = await client.query<{ account_id: string }>(
          `SELECT account_id FROM auth_identities WHERE issuer = $1 AND provider_subject = $2`,
          [subjectRef.issuer, subjectRef.providerSubject],
        );
        const accId = identityRes.rows[0]?.account_id;
        if (accId) {
          await client.query(
            `UPDATE auth_sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL`,
            [accId],
          );
          await this.auditJobs.recordAuditInTx(client, {
            orgId: null,
            actorAccountId: accId,
            actorMembershipId: null,
            eventType: 'account.password_reset',
            targetKind: 'account',
            targetId: accId,
          });
        }
      });
    }

    return {
      reset: true,
      message: 'Password updated cleanly. Your account identity and permissions remain unchanged.',
    };
  }

  /**
   * Deliberate sign-in method linking (Product §3A.1, Tech §4.1, §33.2):
   * - Requires an already authenticated account + fresh reauthentication + explicit confirmation.
   * - Matching email alone NEVER triggers automatic linking or account merging.
   */
  public async linkSignInMethod(params: {
    readonly accountId: string;
    readonly orgId: string | null;
    readonly membershipId: string | null;
    readonly recentlyReauthenticated: boolean;
    readonly input: LinkAuthMethodRequest;
  }): Promise<{ readonly linked: true; readonly provider: AuthProviderKind }> {
    if (!params.recentlyReauthenticated) {
      throw new DomainError(
        'REAUTH_REQUIRED',
        'Fresh reauthentication is required before linking a sign-in method.',
        401,
      );
    }

    return this.db.withTransaction(async (client) => {
      const existing = await client.query<{ account_id: string }>(
        `SELECT account_id
           FROM auth_identities
          WHERE issuer = $1 AND provider_subject = $2`,
        [params.input.issuer, params.input.providerSubject],
      );

      const match = existing.rows[0];
      if (match) {
        if (match.account_id === params.accountId) {
          return { linked: true as const, provider: params.input.provider };
        }
        throw new DomainError(
          'CONFLICT',
          'This sign-in credential cannot be linked to the current account.',
          409,
        );
      }

      await client.query(
        `INSERT INTO auth_identities (account_id, provider_kind, issuer, provider_subject)
         VALUES ($1, $2, $3, $4)`,
        [
          params.accountId,
          params.input.provider,
          params.input.issuer,
          params.input.providerSubject,
        ],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: params.orgId,
        actorAccountId: params.accountId,
        actorMembershipId: params.membershipId,
        eventType: 'account.auth_method_linked',
        targetKind: 'account',
        targetId: params.accountId,
        metadata: { provider: params.input.provider, issuer: params.input.issuer },
      });

      return { linked: true as const, provider: params.input.provider };
    });
  }

  /**
   * Requests canonical Email change (Product §3A.1, Phase 01 §12):
   * - Online + account-holder authority + fresh reauthentication + uniqueness check.
   * - Never updates canonical_email until verification token is confirmed.
   */
  public async requestCanonicalEmailChange(params: {
    readonly accountId: string;
    readonly orgId: string | null;
    readonly membershipId: string | null;
    readonly recentlyReauthenticated: boolean;
    readonly input: ChangeCanonicalEmailRequest;
  }): Promise<{ readonly verificationPending: true; readonly targetEmail: string }> {
    if (!params.recentlyReauthenticated) {
      throw new DomainError(
        'REAUTH_REQUIRED',
        'Fresh reauthentication is required before changing account email.',
        401,
      );
    }

    const nextEmail = normalizeEmail(params.input.newCanonicalEmail);

    return this.db.withTransaction(async (client) => {
      const currentRes = await client.query<{ canonical_email: string }>(
        `SELECT canonical_email FROM accounts WHERE id = $1 FOR UPDATE`,
        [params.accountId],
      );
      const currentEmail = currentRes.rows[0]?.canonical_email;
      if (!currentEmail) {
        throw new DomainError('UNAUTHENTICATED', 'Account not found.', 401);
      }
      if (normalizeEmail(currentEmail) === nextEmail) {
        throw new DomainError('VALIDATION_ERROR', 'New email matches current canonical email.', 400);
      }

      const taken = await client.query<{ id: string }>(
        `SELECT id FROM accounts WHERE canonical_email = $1 AND id <> $2`,
        [nextEmail, params.accountId],
      );
      if (taken.rows[0]) {
        throw new DomainError(
          'CONFLICT',
          'That email address cannot be assigned to this account.',
          409,
        );
      }

      await client.query(
        `UPDATE email_verification_tokens
            SET consumed_at = now()
          WHERE account_id = $1 AND purpose = 'email_change' AND consumed_at IS NULL`,
        [params.accountId],
      );

      const rawToken = randomBytes(32).toString('base64url');
      await client.query(
        `INSERT INTO email_verification_tokens (
           account_id, target_email, token_hash, purpose, expires_at
         ) VALUES ($1, $2, $3, 'email_change', now() + interval '24 hours')`,
        [params.accountId, nextEmail, sha256Hex(rawToken)],
      );

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId: params.orgId,
        topic: 'auth.verify_email',
        idempotencyKey: `email-change-verify:${params.accountId}:${Date.now()}`,
        payload: {
          accountId: params.accountId,
          targetEmail: nextEmail,
          purpose: 'email_change',
          verificationTokenForDelivery: rawToken,
        },
      });

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId: params.orgId,
        topic: 'auth.email_change_requested',
        idempotencyKey: `email-change-notice:${params.accountId}:${Date.now()}`,
        payload: {
          accountId: params.accountId,
          previousEmail: currentEmail,
        },
      });

      return { verificationPending: true as const, targetEmail: nextEmail };
    });
  }

  public async confirmCanonicalEmailChange(params: {
    readonly accountId: string;
    readonly orgId: string | null;
    readonly membershipId: string | null;
    readonly input: VerifyEmailTokenRequest;
  }): Promise<{ readonly updated: true; readonly canonicalEmail: string }> {
    const tokenHash = sha256Hex(params.input.token);

    return this.db.withTransaction(async (client) => {
      const tokRes = await client.query<{
        id: string;
        account_id: string;
        target_email: string;
        expires_at: Date;
        consumed_at: Date | null;
      }>(
        `SELECT id, account_id, target_email, expires_at, consumed_at
           FROM email_verification_tokens
          WHERE token_hash = $1 AND purpose = 'email_change'
          FOR UPDATE`,
        [tokenHash],
      );

      const tok = tokRes.rows[0];
      if (!tok || tok.account_id !== params.accountId || tok.consumed_at !== null) {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Email change confirmation link is invalid or already used.',
          412,
        );
      }

      if (tok.expires_at.getTime() <= Date.now()) {
        throw new DomainError('PRECONDITION_FAILED', 'Email change link has expired.', 412, {
          expired: true,
        });
      }

      const accRes = await client.query<{ canonical_email: string }>(
        `SELECT canonical_email FROM accounts WHERE id = $1 FOR UPDATE`,
        [params.accountId],
      );
      const previousEmail = accRes.rows[0]?.canonical_email ?? '';

      const taken = await client.query<{ id: string }>(
        `SELECT id FROM accounts WHERE canonical_email = $1 AND id <> $2`,
        [tok.target_email, params.accountId],
      );
      if (taken.rows[0]) {
        throw new DomainError('CONFLICT', 'Email address is no longer available.', 409);
      }

      await client.query(`UPDATE email_verification_tokens SET consumed_at = now() WHERE id = $1`, [
        tok.id,
      ]);

      await client.query(
        `UPDATE accounts SET canonical_email = $1, email_verified_at = now() WHERE id = $2`,
        [tok.target_email, params.accountId],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: params.orgId,
        actorAccountId: params.accountId,
        actorMembershipId: params.membershipId,
        eventType: 'account.email_changed',
        targetKind: 'account',
        targetId: params.accountId,
        metadata: { previousEmail, canonicalEmail: tok.target_email },
      });

      await this.auditJobs.enqueueOutboxInTx(client, {
        orgId: params.orgId,
        topic: 'auth.email_changed_previous_notice',
        idempotencyKey: `email-changed-prev:${params.accountId}:${Date.now()}`,
        payload: {
          accountId: params.accountId,
          previousEmail,
          newEmail: tok.target_email,
        },
      });

      return { updated: true as const, canonicalEmail: tok.target_email };
    });
  }

  public async revokeSession(params: {
    readonly accountId: string;
    readonly targetSessionId: string;
  }): Promise<{ readonly revoked: true }> {
    await this.db.withTransaction(async (client) => {
      await client.query(
        `UPDATE auth_sessions
            SET revoked_at = now()
          WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL`,
        [params.targetSessionId, params.accountId],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: null,
        actorAccountId: params.accountId,
        actorMembershipId: null,
        eventType: 'auth.session_revoked',
        targetKind: 'auth_session',
        targetId: params.targetSessionId,
      });
    });

    return { revoked: true };
  }

  public async resolveAuthorizedRouting(params: {
    readonly accountId: string;
    readonly input: ResolveRoutingRequest;
  }) {
    const accRes = await this.db.query<{
      canonical_email: string;
      email_verified_at: Date | null;
      account_status: string;
    }>(`SELECT canonical_email, email_verified_at, account_status FROM accounts WHERE id = $1`, [
      params.accountId,
    ]);
    const acc = accRes.rows[0];
    if (!acc || acc.account_status !== 'active') {
      return resolvePostAuthDestination({
        authenticated: false,
        emailVerified: false,
        activeMembership: null,
        hasPendingInvitationTarget: false,
        sanitizedDeepLink: null,
        deepLinkAuthorized: null,
      });
    }

    const emailVerified = acc.email_verified_at !== null;
    const sanitizedDeepLink = sanitizeProtectedDeepLink(params.input.deepLink);

    return this.db.withTransaction(async (client) => {
      const loaded = await this.authz.loadActorAndOrgInTx(client, params.accountId);
      const pendingRes =
        emailVerified && !loaded
          ? await client.query<{ id: string }>(
              `SELECT id
                 FROM organisation_invitations
                WHERE invited_email = $1 AND status = 'pending' AND expires_at > now()
                LIMIT 1`,
              [acc.canonical_email],
            )
          : { rows: [] };

      let deepLinkAuthorized: boolean | null = sanitizedDeepLink ? true : null;
      if (sanitizedDeepLink && loaded && emailVerified) {
        const projectId = extractProjectIdFromDeepLink(sanitizedDeepLink);
        if (projectId) {
          const eff = await this.authz.getEffectiveProjectAccessInTx(
            client,
            loaded.actor,
            loaded.org,
            projectId,
          );
          deepLinkAuthorized = Boolean(eff?.level);
        }
      }

      return resolvePostAuthDestination({
        authenticated: true,
        emailVerified,
        activeMembership: loaded
          ? {
              orgId: loaded.org.orgId,
              membershipId: loaded.actor.membershipId,
              role: loaded.actor.role,
              isPrimaryOwner: loaded.actor.isPrimaryOwner,
              orgLifecycle: loaded.org.lifecycle,
            }
          : null,
        hasPendingInvitationTarget:
          Boolean(params.input.invitationToken) || pendingRes.rows.length > 0,
        sanitizedDeepLink,
        deepLinkAuthorized,
      });
    });
  }
}

@Controller('v1/auth')
export class IdentityAccountsController {
  constructor(
    private readonly identityService: IdentityAccountsService,
    private readonly rateLimiter: AuthRateLimiterService,
    @Optional() @Inject(TOKEN_VERIFIER) private readonly tokenVerifier?: TokenVerifierPort,
  ) {}

  @Post('signup/email')
  public async signUpEmail(
    @Req() req: Request,
    @Body(new ZodValidationPipe(SignUpEmailRequestSchema)) body: SignUpEmailRequest,
  ) {
    this.rateLimiter.checkOrThrow({
      key: `signup:${deriveClientKey(req, body.email)}`,
      maxRequests: 10,
      windowMs: 60_000,
    });
    return this.identityService.signUpWithEmail(body);
  }

  @Post('login/email')
  @HttpCode(200)
  public async signInEmail(
    @Req() req: Request,
    @Body(new ZodValidationPipe(SignInEmailRequestSchema)) body: SignInEmailRequest,
  ) {
    this.rateLimiter.checkOrThrow({
      key: `login:${deriveClientKey(req, body.email)}`,
      maxRequests: 15,
      windowMs: 60_000,
    });
    return this.identityService.signInWithEmail(body);
  }

  @Post('provider/exchange')
  @HttpCode(200)
  public async exchangeProvider(
    @Req() req: Request,
    @Body(new ZodValidationPipe(ExchangeProviderAuthRequestSchema)) body: ExchangeProviderAuthRequest,
  ) {
    this.rateLimiter.checkOrThrow({
      key: `provider:${deriveClientKey(req)}`,
      maxRequests: 20,
      windowMs: 60_000,
    });
    return this.identityService.exchangeProviderAuth(body);
  }

  @Post('verification/resend')
  @HttpCode(200)
  public async resendVerification(
    @Req() req: Request,
    @Body(new ZodValidationPipe(ResendVerificationRequestSchema)) body: ResendVerificationRequest,
  ) {
    this.rateLimiter.checkOrThrow({
      key: `verify-resend:${deriveClientKey(req, body.email)}`,
      maxRequests: 8,
      windowMs: 60_000,
    });
    const verifiedCaller = this.tokenVerifier
      ? await this.tokenVerifier.verifyRequest(req).catch(() => null)
      : null;
    return this.identityService.resendVerificationEmail({
      authenticatedAccountId: verifiedCaller?.accountId ?? null,
      input: body,
    });
  }

  @Post('verification/confirm')
  @HttpCode(200)
  public async confirmVerification(
    @Body(new ZodValidationPipe(VerifyEmailTokenRequestSchema)) body: VerifyEmailTokenRequest,
  ) {
    return this.identityService.confirmEmailVerification(body);
  }

  @Post('password/forgot')
  @HttpCode(200)
  public async forgotPassword(
    @Req() req: Request,
    @Body(new ZodValidationPipe(ForgotPasswordRequestSchema)) body: ForgotPasswordRequest,
  ) {
    this.rateLimiter.checkOrThrow({
      key: `forgot:${deriveClientKey(req, body.email)}`,
      maxRequests: 8,
      windowMs: 60_000,
    });
    return this.identityService.requestPasswordReset(body);
  }

  @Post('password/reset')
  @HttpCode(200)
  public async confirmResetPassword(
    @Body(new ZodValidationPipe(ConfirmPasswordResetRequestSchema))
    body: ConfirmPasswordResetRequest,
  ) {
    return this.identityService.confirmPasswordReset(body);
  }

  @Get('session')
  @UseGuards(SessionAuthGuard)
  public getSession(@AuthCtx() auth: AuthenticatedRequestContext) {
    return this.identityService.getAuthenticatedSessionSummary({
      accountId: auth.accountId,
      sessionId: auth.sessionId,
      recentlyReauthenticated: auth.recentlyReauthenticated,
    });
  }

  @Post('link-method')
  @UseGuards(SessionAuthGuard)
  public async linkMethod(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(LinkAuthMethodRequestSchema)) body: LinkAuthMethodRequest,
  ) {
    return this.identityService.linkSignInMethod({
      accountId: auth.accountId,
      orgId: auth.actor?.orgId ?? null,
      membershipId: auth.actor?.membershipId ?? null,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      input: body,
    });
  }

  @Post('change-email')
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  public async requestEmailChange(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(ChangeCanonicalEmailRequestSchema))
    body: ChangeCanonicalEmailRequest,
  ) {
    return this.identityService.requestCanonicalEmailChange({
      accountId: auth.accountId,
      orgId: auth.actor?.orgId ?? null,
      membershipId: auth.actor?.membershipId ?? null,
      recentlyReauthenticated: auth.recentlyReauthenticated,
      input: body,
    });
  }

  @Post('change-email/confirm')
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  public async confirmEmailChange(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(VerifyEmailTokenRequestSchema)) body: VerifyEmailTokenRequest,
  ) {
    return this.identityService.confirmCanonicalEmailChange({
      accountId: auth.accountId,
      orgId: auth.actor?.orgId ?? null,
      membershipId: auth.actor?.membershipId ?? null,
      input: body,
    });
  }

  @Post('revoke-session')
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  public async revokeSession(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(RevokeSessionRequestSchema)) body: RevokeSessionRequest,
  ) {
    return this.identityService.revokeSession({
      accountId: auth.accountId,
      targetSessionId: body.sessionId ?? auth.sessionId,
    });
  }

  @Post('sign-out')
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  public async signOut(@AuthCtx() auth: AuthenticatedRequestContext) {
    return this.identityService.revokeSession({
      accountId: auth.accountId,
      targetSessionId: auth.sessionId,
    });
  }

  @Post('routing/resolve')
  @HttpCode(200)
  @UseGuards(SessionAuthGuard)
  public async resolveRouting(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(ResolveRoutingRequestSchema)) body: ResolveRoutingRequest,
  ) {
    return this.identityService.resolveAuthorizedRouting({
      accountId: auth.accountId,
      input: body,
    });
  }
}

@Module({
  controllers: [IdentityAccountsController],
  providers: [
    IdentityAccountsService,
    AuthRateLimiterService,
    Auth0IdentityAdapter,
    { provide: IDENTITY_PROVIDER_PORT, useExisting: Auth0IdentityAdapter },
  ],
  exports: [
    IdentityAccountsService,
    AuthRateLimiterService,
    Auth0IdentityAdapter,
    IDENTITY_PROVIDER_PORT,
  ],
})
export class IdentityAccountsModule {}
