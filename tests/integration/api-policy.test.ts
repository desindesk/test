import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { Request } from 'express';
import { addTestMemberToOrganisation, createTestOrganisation } from '@cwos/database/fixtures';
import { AppModule, type TokenVerifierPort } from '@cwos/api';
import { startTestPostgres, type TestPostgresHarness } from '../helpers/pg-test-harness.js';

class TestHeaderTokenVerifier implements TokenVerifierPort {
  public async verifyRequest(req: Request) {
    const accountId = req.headers['x-test-account-id'];
    const sessionId = req.headers['x-test-session-id'];
    if (typeof accountId !== 'string' || typeof sessionId !== 'string') {
      return null;
    }
    return { accountId, sessionId, deviceId: null };
  }
}

describe('NestJS API Policy Precedence, Cross-Org Isolation & Auth Linking', () => {
  let pg: TestPostgresHarness;
  let app: INestApplication;
  let baseUrl: string;

  async function createVerifiedSession(accountId: string, reauthenticated = false): Promise<string> {
    const sessionId = randomUUID();
    await pg.db.query(
      `INSERT INTO auth_sessions (id, account_id, expires_at, reauthenticated_at)
       VALUES ($1, $2, now() + interval '1 day', $3)`,
      [sessionId, accountId, reauthenticated ? new Date() : null],
    );
    return sessionId;
  }

  beforeAll(async () => {
    pg = await startTestPostgres();
    const modRef = await Test.createTestingModule({
      imports: [
        AppModule.register({
          databaseUrl: pg.databaseUrl,
          tokenVerifier: new TestHeaderTokenVerifier(),
        }),
      ],
    }).compile();
    app = modRef.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await app?.close();
    await pg?.cleanup();
  });

  it('enforces Project grant precedence (direct View overrides linked Team Edit) and cross-Org isolation via HTTP API', async () => {
    const orgA = await createTestOrganisation(pg.db, {
      displayName: 'Org Alpha',
      ownerEmail: 'alpha-owner@studio.example',
      ownerName: 'Alpha Owner',
    });
    const orgB = await createTestOrganisation(pg.db, {
      displayName: 'Org Beta',
      ownerEmail: 'beta-owner@studio.example',
      ownerName: 'Beta Owner',
    });

    let memberAcc = '';
    let memberMem = '';
    await pg.db.withTransaction(async (client) => {
      const m = await addTestMemberToOrganisation(client, {
        orgId: orgA.orgId,
        email: 'alpha-member@studio.example',
        displayName: 'Alpha Member',
        role: 'member',
      });
      memberAcc = m.accountId;
      memberMem = m.membershipId;
    });

    const ownerASession = await createVerifiedSession(orgA.primaryOwnerAccountId, true);
    const ownerBSession = await createVerifiedSession(orgB.primaryOwnerAccountId, true);
    const memberASession = await createVerifiedSession(memberAcc, false);

    // Owner A creates Project in Org A
    const createProjRes = await fetch(`${baseUrl}/v1/projects`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': orgA.primaryOwnerAccountId,
        'x-test-session-id': ownerASession,
      },
      body: JSON.stringify({ name: 'Civic Library' }),
    });
    expect(createProjRes.status).toBe(201);
    const createdProj = (await createProjRes.json()) as { id: string };

    // Link an active Org Team with Edit and add Member to that Team
    const teamId = randomUUID();
    await pg.db.withTransaction(async (client) => {
      await client.query(`INSERT INTO org_teams (id, org_id, name) VALUES ($1, $2, 'Design')`, [
        teamId,
        orgA.orgId,
      ]);
      await client.query(
        `INSERT INTO team_memberships (org_id, team_id, membership_id, member_generation, is_active)
         VALUES ($1, $2, $3, 1, true)`,
        [orgA.orgId, teamId, memberMem],
      );
    });

    const linkTeamRes = await fetch(`${baseUrl}/v1/projects/${createdProj.id}/linked-teams/${teamId}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': orgA.primaryOwnerAccountId,
        'x-test-session-id': ownerASession,
      },
      body: JSON.stringify({ level: 'edit' }),
    });
    expect(linkTeamRes.status).toBe(200);

    // Effective access via linked Team is 'edit'
    const access1Res = await fetch(`${baseUrl}/v1/projects/${createdProj.id}/access`, {
      headers: {
        'x-test-account-id': memberAcc,
        'x-test-session-id': memberASession,
      },
    });
    expect(access1Res.status).toBe(200);
    expect(await access1Res.json()).toEqual({ level: 'edit', source: 'linked_team' });

    // Owner A grants explicit individual 'view' -> overrides higher Team 'edit'
    const directRes = await fetch(
      `${baseUrl}/v1/projects/${createdProj.id}/direct-grants/${memberMem}`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-test-account-id': orgA.primaryOwnerAccountId,
          'x-test-session-id': ownerASession,
        },
        body: JSON.stringify({ level: 'view' }),
      },
    );
    expect(directRes.status).toBe(200);

    const access2Res = await fetch(`${baseUrl}/v1/projects/${createdProj.id}/access`, {
      headers: {
        'x-test-account-id': memberAcc,
        'x-test-session-id': memberASession,
      },
    });
    expect(access2Res.status).toBe(200);
    expect(await access2Res.json()).toEqual({ level: 'view', source: 'direct_grant' });

    // Owner B (Org Beta) cannot read or enumerate Org Alpha's project -> neutral 404
    const crossOrgRes = await fetch(`${baseUrl}/v1/projects/${createdProj.id}/access`, {
      headers: {
        'x-test-account-id': orgB.primaryOwnerAccountId,
        'x-test-session-id': ownerBSession,
      },
    });
    expect(crossOrgRes.status).toBe(404);
  });

  it('requires fresh reauthentication for deliberate credential linking and executes atomic Primary Owner transfer', async () => {
    const org = await createTestOrganisation(pg.db, {
      displayName: 'Governance Org',
      ownerEmail: 'gov-po@studio.example',
      ownerName: 'Gov PO',
    });

    let successorAcc = '';
    let successorMem = '';
    await pg.db.withTransaction(async (client) => {
      const m = await addTestMemberToOrganisation(client, {
        orgId: org.orgId,
        email: 'gov-successor@studio.example',
        displayName: 'Successor',
        role: 'admin',
      });
      successorAcc = m.accountId;
      successorMem = m.membershipId;
    });

    const staleSession = await createVerifiedSession(org.primaryOwnerAccountId, false);
    const freshSession = await createVerifiedSession(org.primaryOwnerAccountId, true);

    // 1. Linking sign-in method without fresh reauth -> 401 REAUTH_REQUIRED
    const staleLinkRes = await fetch(`${baseUrl}/v1/auth/link-method`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': org.primaryOwnerAccountId,
        'x-test-session-id': staleSession,
      },
      body: JSON.stringify({
        provider: 'google',
        issuer: 'https://accounts.google.com',
        providerSubject: 'google-sub-123',
        explicitUserConfirmed: true,
      }),
    });
    expect(staleLinkRes.status).toBe(401);

    // 2. With fresh reauth -> succeeds
    const freshLinkRes = await fetch(`${baseUrl}/v1/auth/link-method`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': org.primaryOwnerAccountId,
        'x-test-session-id': freshSession,
      },
      body: JSON.stringify({
        provider: 'google',
        issuer: 'https://accounts.google.com',
        providerSubject: 'google-sub-123',
        explicitUserConfirmed: true,
      }),
    });
    expect(freshLinkRes.status).toBe(201);

    // 3. Another account trying to claim the same providerSubject -> 409 conflict (no silent hijack)
    const successorFreshSession = await createVerifiedSession(successorAcc, true);
    const hijackRes = await fetch(`${baseUrl}/v1/auth/link-method`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': successorAcc,
        'x-test-session-id': successorFreshSession,
      },
      body: JSON.stringify({
        provider: 'google',
        issuer: 'https://accounts.google.com',
        providerSubject: 'google-sub-123',
        explicitUserConfirmed: true,
      }),
    });
    expect(hijackRes.status).toBe(409);

    // 4. Atomic Primary Ownership transfer promotes successor to Owner + Primary Owner, keeping former PO as Owner
    const transferRes = await fetch(`${baseUrl}/v1/orgs/${org.orgId}/primary-owner/transfer`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-account-id': org.primaryOwnerAccountId,
        'x-test-session-id': freshSession,
      },
      body: JSON.stringify({
        targetMembershipId: successorMem,
        acceptedByTarget: true,
      }),
    });
    expect(transferRes.status).toBe(201);

    const oldPoMem = await pg.db.query<{ role: string }>(
      `SELECT role FROM memberships WHERE id = $1`,
      [org.primaryOwnerMembershipId],
    );
    expect(oldPoMem.rows[0]?.role).toBe('owner');
  });
});
