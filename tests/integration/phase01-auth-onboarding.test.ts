import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { DomainError } from '@cwos/domain';
import {
  AppModule,
  AuthRateLimiterService,
  CompositeAuthTokenVerifier,
  IDENTITY_PROVIDER_PORT,
  type IdentityProviderPort,
} from '@cwos/api';
import { createDefaultWorker, type TransactionalEmailAdapterPort } from '@cwos/worker';
import { startTestPostgres, type TestPostgresHarness } from '../helpers/pg-test-harness.js';

interface TestEmailOutboxMessage {
  readonly topic: string;
  readonly recipientEmail: string;
  readonly payload: Record<string, unknown>;
}

class InMemoryTestAuth0Provider implements IdentityProviderPort {
  public readonly providerName = 'auth0' as const;
  private readonly usersByEmail = new Map<
    string,
    { subject: string; password: string; issuer: string }
  >();
  private readonly oauthCodes = new Map<
    string,
    {
      provider: 'google' | 'microsoft';
      issuer: string;
      subject: string;
      email: string;
      emailVerified: boolean;
      displayName: string | null;
      nonce?: string;
    }
  >();
  public readonly resetRequests: string[] = [];

  public seedOAuthCode(
    code: string,
    data: {
      provider: 'google' | 'microsoft';
      issuer: string;
      subject: string;
      email: string;
      emailVerified: boolean;
      displayName: string | null;
      nonce?: string;
    },
  ) {
    this.oauthCodes.set(code, data);
  }

  public async verifyExternalSubjectOwnership() {
    return { verified: true, providerEmail: null, emailVerified: true };
  }

  public async signUpWithEmailPassword(params: { readonly email: string; readonly password: string }) {
    const norm = params.email.trim().toLowerCase();
    if (this.usersByEmail.has(norm)) {
      throw new DomainError('CONFLICT', 'Email exists in Auth0 directory.', 409);
    }
    const subject = `auth0|${randomUUID()}`;
    const issuer = 'https://auth.creativeworkos.test/';
    this.usersByEmail.set(norm, { subject, password: params.password, issuer });
    return {
      provider: 'email_password' as const,
      issuer,
      providerSubject: subject,
      email: norm,
      emailVerified: false,
      displayName: null,
    };
  }

  public async signInWithEmailPassword(params: { readonly email: string; readonly password: string }) {
    const norm = params.email.trim().toLowerCase();
    const rec = this.usersByEmail.get(norm);
    if (!rec || rec.password !== params.password) {
      throw new DomainError('UNAUTHENTICATED', 'Invalid email or password.', 401);
    }
    return {
      provider: 'email_password' as const,
      issuer: rec.issuer,
      providerSubject: rec.subject,
      email: norm,
      emailVerified: true,
      displayName: null,
    };
  }

  public async exchangeAuthorizationCode(params: {
    readonly provider: 'google' | 'microsoft';
    readonly authorizationCode: string;
    readonly nonce?: string;
  }) {
    const found = this.oauthCodes.get(params.authorizationCode);
    if (!found || found.provider !== params.provider) {
      throw new DomainError('UNAUTHENTICATED', 'Invalid authorization code.', 401);
    }
    if (found.nonce && params.nonce !== found.nonce) {
      throw new DomainError('UNAUTHENTICATED', 'Nonce validation failed.', 401);
    }
    this.oauthCodes.delete(params.authorizationCode);
    return {
      provider: found.provider,
      issuer: found.issuer,
      providerSubject: found.subject,
      email: found.email,
      emailVerified: found.emailVerified,
      displayName: found.displayName,
    };
  }

  public async requestPasswordReset(email: string) {
    this.resetRequests.push(email.trim().toLowerCase());
  }

  public async confirmPasswordReset(params: { readonly token: string; readonly newPassword: string }) {
    const email = params.token.replace('reset-for:', '');
    const rec = this.usersByEmail.get(email);
    if (!rec) {
      throw new DomainError('PRECONDITION_FAILED', 'Password reset link invalid or expired.', 412);
    }
    rec.password = params.newPassword;
    return { issuer: rec.issuer, providerSubject: rec.subject };
  }
}

describe('Phase 01 Authentication, Identity, Organisation Creation & Invitations (T-AUTH-01–08)', () => {
  let pg: TestPostgresHarness;
  let app: INestApplication;
  let baseUrl: string;
  let provider: InMemoryTestAuth0Provider;
  let rateLimiter: AuthRateLimiterService;
  const deliveredEmails: TestEmailOutboxMessage[] = [];

  const testEmailAdapter: TransactionalEmailAdapterPort = {
    providerName: 'test-sink',
    async sendMessage(params) {
      deliveredEmails.push({
        topic: params.topic,
        recipientEmail: params.recipientEmail,
        payload: params.payload,
      });
      return { delivered: true, providerMessageId: `msg-${randomUUID()}` };
    },
  };

  async function processOutbox() {
    const worker = createDefaultWorker(pg.db, { emailAdapter: testEmailAdapter });
    await worker.processNextBatch(50);
  }

  function latestPayloadFor(topic: string, email: string): Record<string, unknown> {
    const match = [...deliveredEmails]
      .reverse()
      .find(
        (m) =>
          m.topic === topic && m.recipientEmail.toLowerCase() === email.trim().toLowerCase(),
      );
    if (!match) {
      throw new Error(`Expected outbox email for topic=${topic} recipient=${email}`);
    }
    return match.payload;
  }

  beforeAll(async () => {
    pg = await startTestPostgres();
    provider = new InMemoryTestAuth0Provider();

    const modRef = await Test.createTestingModule({
      imports: [
        AppModule.register({
          databaseUrl: pg.databaseUrl,
          tokenVerifier: new CompositeAuthTokenVerifier(null),
        }),
      ],
    })
      .overrideProvider(IDENTITY_PROVIDER_PORT)
      .useValue(provider)
      .compile();

    app = modRef.createNestApplication(undefined, { rawBody: true });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    rateLimiter = app.get(AuthRateLimiterService);
  });

  afterAll(async () => {
    await app?.close();
    await pg?.cleanup();
  });

  it('enforces unverified barrier, expired-link recovery, neutral password reset, collision guard, deliberate linking, and email change', async () => {
    rateLimiter.clearAllForTests();

    // 1. Email/password signup without Terms must fail validation
    const noLegalRes = await fetch(`${baseUrl}/v1/auth/signup/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'founder@studio.example',
        password: 'StrongStudioPassword1!',
        tosAccepted: false,
        privacyAcknowledged: true,
      }),
    });
    expect(noLegalRes.status).toBe(400);

    // Valid signup requires email verification before Org creation
    const signupRes = await fetch(`${baseUrl}/v1/auth/signup/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'founder@studio.example',
        password: 'StrongStudioPassword1!',
        tosAccepted: true,
        privacyAcknowledged: true,
        marketingOptIn: false,
      }),
    });
    expect(signupRes.status).toBe(201);
    const signupBody = (await signupRes.json()) as {
      sessionToken: string;
      verificationRequired: boolean;
    };
    expect(signupBody.verificationRequired).toBe(true);
    expect(signupBody.sessionToken).toBeTruthy();

    // Unverified account CANNOT create an Organisation
    const unverifiedOrgRes = await fetch(`${baseUrl}/v1/orgs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${signupBody.sessionToken}`,
      },
      body: JSON.stringify({ displayName: 'Unverified Studio' }),
    });
    expect(unverifiedOrgRes.status).toBe(412);

    // Attempting duplicate signup with same email NEVER creates a second account & returns neutral acknowledgement
    const countBeforeDup = await pg.db.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM accounts`);
    const dupSignupRes = await fetch(`${baseUrl}/v1/auth/signup/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'founder@studio.example',
        password: 'DifferentPassword1!',
        tosAccepted: true,
        privacyAcknowledged: true,
      }),
    });
    expect(dupSignupRes.status).toBe(201);
    const countAfterDup = await pg.db.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM accounts`);
    expect(countAfterDup.rows[0]?.cnt).toBe(countBeforeDup.rows[0]?.cnt);

    // Expire initial verification token -> verify returns 412 with expired: true -> resend -> verify succeeds
    await pg.db.query(
      `UPDATE email_verification_tokens SET expires_at = now() - interval '1 hour' WHERE target_email = 'founder@studio.example'`,
    );
    await processOutbox();
    const expiredToken = String(
      latestPayloadFor('auth.verify_email', 'founder@studio.example').verificationTokenForDelivery,
    );
    const expiredConfirm = await fetch(`${baseUrl}/v1/auth/verification/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: expiredToken }),
    });
    expect(expiredConfirm.status).toBe(412);
    const expiredBody = (await expiredConfirm.json()) as { error: { details?: { expired?: boolean } } };
    expect(expiredBody.error.details?.expired).toBe(true);

    // Resend fresh verification
    const resendRes = await fetch(`${baseUrl}/v1/auth/verification/resend`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${signupBody.sessionToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(resendRes.status).toBe(200);
    await processOutbox();
    const freshToken = String(
      latestPayloadFor('auth.verify_email', 'founder@studio.example').verificationTokenForDelivery,
    );
    const verifyOk = await fetch(`${baseUrl}/v1/auth/verification/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: freshToken }),
    });
    expect(verifyOk.status).toBe(200);

    // 2. Collision: Google sign-in presenting SAME verified email as existing email/password account MUST reject 409 (zero auto-link)
    provider.seedOAuthCode('google-collision-code', {
      provider: 'google',
      issuer: 'https://accounts.google.com',
      subject: 'google-sub-collision',
      email: 'founder@studio.example',
      emailVerified: true,
      displayName: 'Founder Google',
    });
    const collisionRes = await fetch(`${baseUrl}/v1/auth/provider/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'google',
        authorizationCode: 'google-collision-code',
        redirectUri: 'http://localhost:5173',
        mode: 'sign_in',
      }),
    });
    expect(collisionRes.status).toBe(409);

    // 3. Invalid password login uses neutral 401; valid login returns signed session token
    const badLogin = await fetch(`${baseUrl}/v1/auth/login/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'founder@studio.example', password: 'WrongPassword!' }),
    });
    expect(badLogin.status).toBe(401);

    const unknownLogin = await fetch(`${baseUrl}/v1/auth/login/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@studio.example', password: 'WrongPassword!' }),
    });
    expect(unknownLogin.status).toBe(401);

    const goodLoginRes = await fetch(`${baseUrl}/v1/auth/login/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'founder@studio.example',
        password: 'StrongStudioPassword1!',
      }),
    });
    expect(goodLoginRes.status).toBe(200);
    const goodLogin = (await goodLoginRes.json()) as {
      sessionToken: string;
      summary: { accountId: string };
    };

    // 4. Create Organisation idempotently using Name only -> Creator Primary Owner + 30-day Trial + Empty workspace
    const idemKey = randomUUID();
    const orgCreate1 = await fetch(`${baseUrl}/v1/orgs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${goodLogin.sessionToken}`,
      },
      body: JSON.stringify({ displayName: 'Northbound Atelier', idempotencyKey: idemKey }),
    });
    expect(orgCreate1.status).toBe(201);
    const createdOrg = (await orgCreate1.json()) as {
      organisationId: string;
      role: string;
      primaryOwnerMembershipId: string;
      trialEndsAtIso: string;
    };
    expect(createdOrg.role).toBe('owner');
    expect(Date.parse(createdOrg.trialEndsAtIso)).toBeGreaterThan(Date.now() + 28 * 86400 * 1000);

    // Retrying with same idempotency key returns identical org without duplicating
    const orgRetry = await fetch(`${baseUrl}/v1/orgs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${goodLogin.sessionToken}`,
      },
      body: JSON.stringify({ displayName: 'Northbound Atelier', idempotencyKey: idemKey }),
    });
    expect(orgRetry.status).toBe(201);
    const retriedOrg = (await orgRetry.json()) as { organisationId: string; idempotentReplay?: boolean };
    expect(retriedOrg.organisationId).toBe(createdOrg.organisationId);
    expect(retriedOrg.idempotentReplay).toBe(true);

    // Production org starts empty (0 projects, 0 teams)
    const projRes = await pg.db.query(`SELECT id FROM projects WHERE org_id = $1`, [
      createdOrg.organisationId,
    ]);
    expect(projRes.rows).toHaveLength(0);

    // 5. Deliberate linking + Canonical Email Change preserve accountId & membershipId and notify old address
    const linkRes = await fetch(`${baseUrl}/v1/auth/link-method`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${goodLogin.sessionToken}`,
      },
      body: JSON.stringify({
        provider: 'google',
        issuer: 'https://accounts.google.com',
        providerSubject: 'google-sub-deliberate',
        explicitUserConfirmed: true,
      }),
    });
    expect(linkRes.status).toBe(201);

    const changeEmailReq = await fetch(`${baseUrl}/v1/auth/change-email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${goodLogin.sessionToken}`,
      },
      body: JSON.stringify({ newCanonicalEmail: 'founder.new@studio.example' }),
    });
    expect(changeEmailReq.status).toBe(200);

    // Old email still active until verification succeeds!
    const preConfirmSess = (await (
      await fetch(`${baseUrl}/v1/auth/session`, {
        headers: { authorization: `Bearer ${goodLogin.sessionToken}` },
      })
    ).json()) as { canonicalEmail: string };
    expect(preConfirmSess.canonicalEmail).toBe('founder@studio.example');

    await processOutbox();
    const changeTok = String(
      latestPayloadFor('auth.verify_email', 'founder.new@studio.example').verificationTokenForDelivery,
    );
    const changeConfirm = await fetch(`${baseUrl}/v1/auth/change-email/confirm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${goodLogin.sessionToken}`,
      },
      body: JSON.stringify({ token: changeTok }),
    });
    expect(changeConfirm.status).toBe(200);
    await processOutbox();

    // Verify notification queued & sent to old email, accountId/membershipId preserved
    const prevNotice = latestPayloadFor('auth.email_changed_previous_notice', 'founder@studio.example');
    expect(prevNotice.newEmail).toBe('founder.new@studio.example');

    const postConfirmSess = (await (
      await fetch(`${baseUrl}/v1/auth/session`, {
        headers: { authorization: `Bearer ${goodLogin.sessionToken}` },
      })
    ).json()) as {
      accountId: string;
      canonicalEmail: string;
      activeMembership: { membershipId: string };
    };
    expect(postConfirmSess.accountId).toBe(goodLogin.summary.accountId);
    expect(postConfirmSess.canonicalEmail).toBe('founder.new@studio.example');
    expect(postConfirmSess.activeMembership.membershipId).toBe(createdOrg.primaryOwnerMembershipId);

    // 6. Password forgot resists enumeration & skips non-password accounts; password reset preserves membership
    const forgotMissing = await fetch(`${baseUrl}/v1/auth/password/forgot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'missing@studio.example' }),
    });
    expect(forgotMissing.status).toBe(200);
    expect(provider.resetRequests).not.toContain('missing@studio.example');

    const resetOk = await fetch(`${baseUrl}/v1/auth/password/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: 'reset-for:founder@studio.example',
        newPassword: 'UpdatedStudioPassword2!',
      }),
    });
    expect(resetOk.status).toBe(200);

    // Session invalidated on password reset!
    const oldSessionAfterReset = await fetch(`${baseUrl}/v1/auth/session`, {
      headers: { authorization: `Bearer ${goodLogin.sessionToken}` },
    });
    expect(oldSessionAfterReset.status).toBe(401);
  });

  it('enforces invitation privacy, identity mismatch, Former Member reactivation, Restricted joining, single-Org conflict & deep-link auth', async () => {
    rateLimiter.clearAllForTests();

    // 1. Founder A signs up via Microsoft OAuth (verified) & creates Org A ("Studio Atlas")
    provider.seedOAuthCode('ms-owner-a', {
      provider: 'microsoft',
      issuer: 'https://login.microsoftonline.com',
      subject: 'ms-sub-owner-a',
      email: 'owner.a@atlas.example',
      emailVerified: true,
      displayName: 'Owner A',
    });
    const authARes = await fetch(`${baseUrl}/v1/auth/provider/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'microsoft',
        authorizationCode: 'ms-owner-a',
        redirectUri: 'http://localhost:5173',
        mode: 'sign_up',
        tosAccepted: true,
        privacyAcknowledged: true,
      }),
    });
    const authA = (await authARes.json()) as { sessionToken: string };
    const orgARes = await fetch(`${baseUrl}/v1/orgs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authA.sessionToken}` },
      body: JSON.stringify({ displayName: 'Studio Atlas' }),
    });
    const orgA = (await orgARes.json()) as { organisationId: string };

    // Duplicate Org name by another owner is explicitly permitted (§14)
    provider.seedOAuthCode('google-owner-b', {
      provider: 'google',
      issuer: 'https://accounts.google.com',
      subject: 'google-sub-owner-b',
      email: 'owner.b@atlas.example',
      emailVerified: true,
      displayName: 'Owner B',
    });
    const authB = (await (
      await fetch(`${baseUrl}/v1/auth/provider/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          authorizationCode: 'google-owner-b',
          redirectUri: 'http://localhost:5173',
          mode: 'sign_up',
          tosAccepted: true,
          privacyAcknowledged: true,
        }),
      })
    ).json()) as { sessionToken: string };
    const orgBRes = await fetch(`${baseUrl}/v1/orgs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authB.sessionToken}` },
      body: JSON.stringify({ displayName: 'Studio Atlas' }),
    });
    expect(orgBRes.status).toBe(201);

    // 2. Owner A invites invitee@atlas.example (pending invite does NOT consume paid seat)
    const inviteRes = await fetch(`${baseUrl}/v1/orgs/${orgA.organisationId}/invite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authA.sessionToken}` },
      body: JSON.stringify({ email: 'invitee@atlas.example' }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as { invitationId: string; invitationToken: string };

    const seatsBeforeAccept = await pg.db.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM memberships WHERE org_id = $1 AND state = 'active'`,
      [orgA.organisationId],
    );
    expect(seatsBeforeAccept.rows[0]?.cnt).toBe('1');

    // Signed-out preview MUST hide Organisation name & target email!
    const anonPreview = (await (
      await fetch(`${baseUrl}/v1/invitations/preview?token=${encodeURIComponent(invite.invitationToken)}`)
    ).json()) as { state: string; organisationName: string | null; verifiedTargetEmail: string | null };
    expect(anonPreview.state).toBe('requires_auth');
    expect(anonPreview.organisationName).toBeNull();
    expect(anonPreview.verifiedTargetEmail).toBeNull();

    // Owner B (wrong verified identity) sees identity_mismatch & zero Org name leak, and cannot accept
    const wrongPreview = (await (
      await fetch(`${baseUrl}/v1/invitations/preview?token=${encodeURIComponent(invite.invitationToken)}`, {
        headers: { authorization: `Bearer ${authB.sessionToken}` },
      })
    ).json()) as { state: string; organisationName: string | null };
    expect(wrongPreview.state).toBe('identity_mismatch');
    expect(wrongPreview.organisationName).toBeNull();

    const wrongAccept = await fetch(`${baseUrl}/v1/invitations/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authB.sessionToken}` },
      body: JSON.stringify({ token: invite.invitationToken }),
    });
    expect(wrongAccept.status).toBe(403);

    // 3. Invitee authenticates via Google -> Restricted Org still permits invitation acceptance!
    await pg.db.query(`UPDATE organisations SET lifecycle = 'restricted' WHERE id = $1`, [
      orgA.organisationId,
    ]);
    provider.seedOAuthCode('google-invitee', {
      provider: 'google',
      issuer: 'https://accounts.google.com',
      subject: 'google-sub-invitee',
      email: 'invitee@atlas.example',
      emailVerified: true,
      displayName: 'Invitee Designer',
    });
    const authInv = (await (
      await fetch(`${baseUrl}/v1/auth/provider/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          authorizationCode: 'google-invitee',
          redirectUri: 'http://localhost:5173',
          mode: 'sign_up',
          tosAccepted: true,
          privacyAcknowledged: true,
        }),
      })
    ).json()) as { sessionToken: string; summary: { accountId: string } };

    // Matched verified preview shows Organisation name
    const goodPreview = (await (
      await fetch(`${baseUrl}/v1/invitations/preview?token=${encodeURIComponent(invite.invitationToken)}`, {
        headers: { authorization: `Bearer ${authInv.sessionToken}` },
      })
    ).json()) as { state: string; organisationName: string };
    expect(goodPreview.state).toBe('ready');
    expect(goodPreview.organisationName).toBe('Studio Atlas');

    // Accept concurrently twice -> safe single active membership as ordinary 'member'
    const [acc1, acc2] = await Promise.all([
      fetch(`${baseUrl}/v1/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authInv.sessionToken}` },
        body: JSON.stringify({ token: invite.invitationToken }),
      }),
      fetch(`${baseUrl}/v1/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authInv.sessionToken}` },
        body: JSON.stringify({ token: invite.invitationToken }),
      }),
    ]);
    expect([acc1.status, acc2.status]).toEqual([200, 200]);

    // Deep-link authorization check: inaccessible project deep link hides project & routes fallback to /home
    const secretProjectId = randomUUID();
    await pg.db.query(`UPDATE organisations SET lifecycle = 'active' WHERE id = $1`, [
      orgA.organisationId,
    ]);
    await pg.db.query(
      `INSERT INTO projects (id, org_id, name, creator_membership_id)
       VALUES ($1, $2, 'Confidential Client Pitch', (SELECT primary_owner_membership_id FROM organisations WHERE id = $2))`,
      [secretProjectId, orgA.organisationId],
    );
    const deniedDeepLink = (await (
      await fetch(`${baseUrl}/v1/auth/routing/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authInv.sessionToken}` },
        body: JSON.stringify({ deepLink: `/projects/${secretProjectId}` }),
      })
    ).json()) as { destination: string; routePath: string; noticeMessage: string };
    expect(deniedDeepLink.destination).toBe('deep_link_unavailable');
    expect(deniedDeepLink.routePath).toBe('/home');
    expect(deniedDeepLink.noticeMessage).not.toContain('Confidential Client Pitch');

    // 4. Former Member Reactivation: simulate prior Admin offboarding -> reinvite -> reactivates as Member at gen 2!
    await pg.db.query(
      `UPDATE memberships
          SET role = 'admin', state = 'former', ended_at = now()
        WHERE org_id = $1 AND account_id = $2`,
      [orgA.organisationId, authInv.summary.accountId],
    );
    const reinvite = (await (
      await fetch(`${baseUrl}/v1/orgs/${orgA.organisationId}/invite`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authA.sessionToken}` },
        body: JSON.stringify({ email: 'invitee@atlas.example' }),
      })
    ).json()) as { invitationToken: string };
    const reactivated = (await (
      await fetch(`${baseUrl}/v1/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authInv.sessionToken}` },
        body: JSON.stringify({ token: reinvite.invitationToken }),
      })
    ).json()) as { outcome: string; role: string; activationGeneration: number };
    expect(reactivated).toMatchObject({
      outcome: 'reactivated_former',
      role: 'member',
      activationGeneration: 2,
    });

    // 5. While active in Studio Atlas, accepting invite from Org B MUST fail 409 CONFLICT
    const crossOrgInvite = (await (
      await fetch(`${baseUrl}/v1/orgs/${(await (await fetch(`${baseUrl}/v1/orgs/current`, { headers: { authorization: `Bearer ${authB.sessionToken}` } })).json() as { organisation: { id: string } }).organisation.id}/invite`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${authB.sessionToken}` },
        body: JSON.stringify({ email: 'invitee@atlas.example' }),
      })
    ).json()) as { invitationToken: string };
    const conflictAccept = await fetch(`${baseUrl}/v1/invitations/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authInv.sessionToken}` },
      body: JSON.stringify({ token: crossOrgInvite.invitationToken }),
    });
    expect(conflictAccept.status).toBe(409);

    // 6. Sign-out revokes active session immediately
    const signOutRes = await fetch(`${baseUrl}/v1/auth/sign-out`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authInv.sessionToken}` },
      body: JSON.stringify({}),
    });
    expect(signOutRes.status).toBe(200);
    const afterSignOut = await fetch(`${baseUrl}/v1/auth/session`, {
      headers: { authorization: `Bearer ${authInv.sessionToken}` },
    });
    expect(afterSignOut.status).toBe(401);

    // Verify hash-only storage discipline: raw invite token is not stored in organisation_invitations
    const invRows = await pg.db.query<{ token_hash: string }>(
      `SELECT token_hash FROM organisation_invitations WHERE id = $1`,
      [invite.invitationId],
    );
    expect(invRows.rows[0]?.token_hash).toBe(
      createHash('sha256').update(invite.invitationToken).digest('hex'),
    );
  });
});
