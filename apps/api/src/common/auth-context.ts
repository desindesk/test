import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';
import type { Request } from 'express';
import { DomainError, type OrganisationPolicyState, type PolicyActor } from '@cwos/domain';
import { PostgresDatabase } from '@cwos/database';

export interface AuthenticatedRequestContext {
  readonly accountId: string;
  readonly sessionId: string;
  readonly deviceId: string | null;
  readonly recentlyReauthenticated: boolean;
  readonly actor: PolicyActor | null;
  readonly org: OrganisationPolicyState | null;
}

export interface TokenVerifierPort {
  verifyRequest(req: Request): Promise<{
    readonly accountId: string;
    readonly sessionId: string;
    readonly deviceId: string | null;
  } | null>;
}

export const TOKEN_VERIFIER = Symbol('CWOS_TOKEN_VERIFIER');

/**
 * Default production-safe verifier: rejects requests unless an Auth0 JWT/session verifier
 * is configured and validates a real non-revoked session in PostgreSQL.
 * No mock auth is ever enabled in production.
 */
@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    @Inject(TOKEN_VERIFIER) private readonly tokenVerifier: TokenVerifierPort,
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request & { cwosAuth?: AuthenticatedRequestContext }>();
    const verified = await this.tokenVerifier.verifyRequest(req);
    if (!verified) {
      throw new DomainError('UNAUTHENTICATED', 'Authentication required.', 401);
    }

    const sessionRes = await this.db.query<{
      account_id: string;
      account_status: string;
      reauthenticated_at: Date | null;
      revoked_at: Date | null;
      expires_at: Date;
    }>(
      `SELECT s.account_id, a.account_status, s.reauthenticated_at, s.revoked_at, s.expires_at
         FROM auth_sessions s
         JOIN accounts a ON a.id = s.account_id
        WHERE s.id = $1 AND s.account_id = $2`,
      [verified.sessionId, verified.accountId],
    );

    const session = sessionRes.rows[0];
    if (
      !session ||
      session.revoked_at !== null ||
      session.expires_at.getTime() <= Date.now() ||
      session.account_status !== 'active'
    ) {
      throw new DomainError('UNAUTHENTICATED', 'Session is expired or revoked.', 401);
    }

    const reauthWindowMs = 15 * 60 * 1000;
    const recentlyReauthenticated =
      session.reauthenticated_at !== null &&
      Date.now() - session.reauthenticated_at.getTime() <= reauthWindowMs;

    // Resolve the single active Organisation membership (if any) from authoritative PostgreSQL state
    const memRes = await this.db.query<{
      membership_id: string;
      org_id: string;
      role: 'member' | 'admin' | 'owner';
      state: 'active' | 'former';
      activation_generation: string;
      org_lifecycle: 'active' | 'restricted' | 'pending_deletion' | 'deleted';
      primary_owner_membership_id: string;
    }>(
      `SELECT m.id AS membership_id,
              m.org_id,
              m.role,
              m.state,
              m.activation_generation::text,
              o.lifecycle AS org_lifecycle,
              o.primary_owner_membership_id
         FROM memberships m
         JOIN organisations o ON o.id = m.org_id
        WHERE m.account_id = $1 AND m.state = 'active'
        LIMIT 1`,
      [verified.accountId],
    );

    const mem = memRes.rows[0];
    const actor: PolicyActor | null = mem
      ? {
          accountId: verified.accountId,
          orgId: mem.org_id,
          membershipId: mem.membership_id,
          role: mem.role,
          membershipState: mem.state,
          activationGeneration: Number(mem.activation_generation),
          isPrimaryOwner: mem.primary_owner_membership_id === mem.membership_id,
          recentlyReauthenticated,
        }
      : null;

    const org: OrganisationPolicyState | null = mem
      ? {
          orgId: mem.org_id,
          lifecycle: mem.org_lifecycle,
          primaryOwnerMembershipId: mem.primary_owner_membership_id,
        }
      : null;

    req.cwosAuth = {
      accountId: verified.accountId,
      sessionId: verified.sessionId,
      deviceId: verified.deviceId,
      recentlyReauthenticated,
      actor,
      org,
    };

    return true;
  }
}

export const AuthCtx = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedRequestContext => {
    const req = ctx.switchToHttp().getRequest<Request & { cwosAuth?: AuthenticatedRequestContext }>();
    if (!req.cwosAuth) {
      throw new DomainError('UNAUTHENTICATED', 'Authentication context missing.', 401);
    }
    return req.cwosAuth;
  },
);
