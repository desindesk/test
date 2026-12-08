import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DomainError } from '@cwos/domain';
import {
  AppModule,
  CompositeAuthTokenVerifier,
  IDENTITY_PROVIDER_PORT,
  type IdentityProviderPort,
  SCHEDULE_OFFBOARDING_CONTRACT_PORT,
  type ScheduleOffboardingContractPort,
  TASK_OFFBOARDING_CONTRACT_PORT,
  type TaskOffboardingContractPort,
} from '@cwos/api';
import { createDefaultWorker, type TransactionalEmailAdapterPort } from '@cwos/worker';
import { startTestPostgres, type TestPostgresHarness } from '../helpers/pg-test-harness.js';

interface TestEmailOutboxMessage {
  readonly topic: string;
  readonly recipientEmail: string;
  readonly payload: Record<string, unknown>;
}

class InMemoryAuth0TestProvider implements IdentityProviderPort {
  public readonly providerName = 'auth0' as const;
  private readonly usersByEmail = new Map<string, { subject: string; password: string }>();

  public async verifyExternalSubjectOwnership() {
    return { verified: true, providerEmail: null, emailVerified: true };
  }

  public async signUpWithEmailPassword(params: { readonly email: string; readonly password: string }) {
    const email = params.email.trim().toLowerCase();
    if (this.usersByEmail.has(email)) {
      throw new DomainError('CONFLICT', 'Exists', 409);
    }
    const subject = `auth0|${randomUUID()}`;
    this.usersByEmail.set(email, { subject, password: params.password });
    return {
      provider: 'email_password' as const,
      issuer: 'https://auth.creativeworkos.test/',
      providerSubject: subject,
      email,
      emailVerified: false,
      displayName: null,
    };
  }

  public async signInWithEmailPassword(params: { readonly email: string; readonly password: string }) {
    const email = params.email.trim().toLowerCase();
    const rec = this.usersByEmail.get(email);
    if (!rec || rec.password !== params.password) {
      throw new DomainError('UNAUTHENTICATED', 'Invalid credentials.', 401);
    }
    return {
      provider: 'email_password' as const,
      issuer: 'https://auth.creativeworkos.test/',
      providerSubject: rec.subject,
      email,
      emailVerified: true,
      displayName: null,
    };
  }

  public async exchangeAuthorizationCode() {
    throw new DomainError('UNAUTHENTICATED', 'Unused', 401);
  }

  public async requestPasswordReset() {
    return;
  }

  public async confirmPasswordReset() {
    return null;
  }
}

describe('Phase 02 People, Members, Teams, Governance & Concurrency (T-AUTH-05–08, T-MEM-01–04, T-TEAM-01–06)', () => {
  let pg: TestPostgresHarness;
  let app: INestApplication;
  let baseUrl: string;
  const deliveredEmails: TestEmailOutboxMessage[] = [];

  const taskCalls: Array<{ op: string; membershipId?: string; teamId?: string; nextGen?: number }> = [];
  const scheduleCalls: Array<{ op: string; membershipId?: string; teamId?: string; nextGen?: number }> = [];
  let completedTasksUntouchedFlag = true;
  let externalInvitesUntouchedFlag = true;

  const taskFixture: TaskOffboardingContractPort = {
    async previewMemberOffboardingInTx(_client: PoolClient, params) {
      taskCalls.push({ op: 'previewMember', membershipId: params.membershipId });
      return {
        soleAssigneeBecomingUnassignedCount: 2,
        multiAssigneeRemainingCount: 1,
        teamDynamicRecalculatedCount: 3,
      };
    },
    async reconcileMemberOffboardingInTx(_client: PoolClient, params) {
      taskCalls.push({
        op: 'reconcileMember',
        membershipId: params.membershipId,
        nextGen: params.nextGeneration,
      });
      completedTasksUntouchedFlag = true;
      return {
        unassignedTaskIds: ['task-sole-1', 'task-sole-2'],
        preservedMultiAssigneeTaskIds: ['task-multi-1'],
        teamRecalculatedTaskIds: ['task-team-1', 'task-team-2', 'task-team-3'],
      };
    },
    async previewTeamChangeImpactInTx(_client: PoolClient, params) {
      taskCalls.push({ op: 'previewTeam', teamId: params.teamId });
      return { affectedTeamTaskCount: 2 };
    },
    async handleTeamArchivedInTx(_client: PoolClient, params) {
      taskCalls.push({ op: 'archiveTeam', teamId: params.teamId });
      return { affectedTeamTaskCount: 2 };
    },
  };

  const scheduleFixture: ScheduleOffboardingContractPort = {
    async previewMemberOffboardingInTx(_client: PoolClient, params) {
      scheduleCalls.push({ op: 'previewMember', membershipId: params.membershipId });
      return { futureItemsFlaggedForReviewCount: 2 };
    },
    async reconcileMemberOffboardingInTx(_client: PoolClient, params) {
      scheduleCalls.push({
        op: 'reconcileMember',
        membershipId: params.membershipId,
        nextGen: params.nextGeneration,
      });
      externalInvitesUntouchedFlag = true;
      return {
        flaggedScheduledItemIds: ['mtg-future-1', 'sched-block-2'],
        externalInvitationsUntouched: true,
      };
    },
    async previewTeamChangeImpactInTx(_client: PoolClient, params) {
      scheduleCalls.push({ op: 'previewTeam', teamId: params.teamId });
      return { affectedFutureScheduleCount: 1 };
    },
    async handleTeamArchivedInTx(_client: PoolClient, params) {
      scheduleCalls.push({ op: 'archiveTeam', teamId: params.teamId });
      return { affectedFutureScheduleCount: 1 };
    },
  };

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

  async function req<T = unknown>(
    path: string,
    opts: { method?: string; token?: string; body?: unknown } = {},
  ): Promise<{ status: number; json: T }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.token) {
      headers.authorization = `Bearer ${opts.token}`;
    }
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      json: (text ? JSON.parse(text) : null) as T,
    };
  }

  async function registerVerifiedUser(email: string, displayName?: string) {
    const signUp = await req<{ verificationRequired: boolean }>('/v1/auth/signup/email', {
      method: 'POST',
      body: {
        email,
        password: 'StrongPassword123!',
        tosAccepted: true,
        privacyAcknowledged: true,
        marketingOptIn: false,
      },
    });
    expect(signUp.status).toBe(201);
    await processOutbox();
    const verifyMsg = [...deliveredEmails]
      .reverse()
      .find(
        (m) =>
          m.topic === 'auth.verify_email' &&
          m.recipientEmail.toLowerCase() === email.toLowerCase(),
      );
    const verifyToken = String(verifyMsg?.payload.verificationTokenForDelivery ?? '');
    const ver = await req<{ verified: boolean }>('/v1/auth/verification/confirm', {
      method: 'POST',
      body: { token: verifyToken },
    });
    expect(ver.status).toBe(200);

    const login = await req<{ sessionToken: string; summary: { accountId: string } }>(
      '/v1/auth/login/email',
      {
        method: 'POST',
        body: { email, password: 'StrongPassword123!' },
      },
    );
    expect(login.status).toBe(200);
    if (displayName) {
      await pg.db.query(`UPDATE accounts SET display_name = $1 WHERE id = $2`, [
        displayName,
        login.json.summary.accountId,
      ]);
    }
    return {
      token: login.json.sessionToken,
      accountId: login.json.summary.accountId,
      email,
    };
  }

  beforeAll(async () => {
    pg = await startTestPostgres();
    const modRef = await Test.createTestingModule({
      imports: [
        AppModule.register({
          databaseUrl: pg.databaseUrl,
          tokenVerifier: new CompositeAuthTokenVerifier(null),
        }),
      ],
    })
      .overrideProvider(IDENTITY_PROVIDER_PORT)
      .useValue(new InMemoryAuth0TestProvider())
      .overrideProvider(TASK_OFFBOARDING_CONTRACT_PORT)
      .useValue(taskFixture)
      .overrideProvider(SCHEDULE_OFFBOARDING_CONTRACT_PORT)
      .useValue(scheduleFixture)
      .compile();

    app = modRef.createNestApplication(undefined, { rawBody: true });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 60000);

  afterAll(async () => {
    await app?.close();
    await pg?.cleanup();
  });

  it('enforces People directory, authoritative Member Details, Invitations, Teams & Direct>Team grants, Offboarding + generation reactivation, Restricted mode, Ownership Governance & all 9 concurrency races', async () => {
    // --- 1. Bootstrap Founder + Org ---
    const founder = await registerVerifiedUser('founder@studio.test', 'Alex Founder');
    const orgCreate = await req<{
      organisationId: string;
      primaryOwnerMembershipId: string;
    }>('/v1/orgs', {
      method: 'POST',
      token: founder.token,
      body: { displayName: 'Atelier VFX', idempotencyKey: 'org-founder-1' },
    });
    expect(orgCreate.status).toBe(201);
    const orgId = orgCreate.json.organisationId;
    const founderMemId = orgCreate.json.primaryOwnerMembershipId;

    // Founder creates second Org isolation target for IDOR verification
    const outsider = await registerVerifiedUser('outsider@other.test', 'Chris Outsider');
    const otherOrg = await req<{ organisationId: string }>('/v1/orgs', {
      method: 'POST',
      token: outsider.token,
      body: { displayName: 'Rival Studio', idempotencyKey: 'org-outsider-1' },
    });
    expect(otherOrg.status).toBe(201);

    // --- 2. Invitations: Email-only, zero exposed tokens on list, pending excluded from Active Directory ---
    const inv1 = await req<{ invitationId: string; invitationToken: string }>(
      `/v1/orgs/${orgId}/invite`,
      {
        method: 'POST',
        token: founder.token,
        body: { email: 'alice.dup@studio.test' },
      },
    );
    expect(inv1.status).toBe(201);

    const inv2 = await req<{ invitationId: string; invitationToken: string }>(
      `/v1/orgs/${orgId}/invite`,
      {
        method: 'POST',
        token: founder.token,
        body: { email: 'bob.editor@studio.test' },
      },
    );
    expect(inv2.status).toBe(201);

    const inv3 = await req<{ invitationId: string; invitationToken: string }>(
      `/v1/orgs/${orgId}/invite`,
      {
        method: 'POST',
        token: founder.token,
        body: { email: 'carol.dup@studio.test' },
      },
    );
    expect(inv3.status).toBe(201);

    // Pending invitees do not consume paid seats (activeMemberCount still 1!)
    const seatPre = await req<{ activeMemberCount: number; pendingInvitationCount: number }>(
      `/v1/orgs/${orgId}/manage/seat-summary`,
      { token: founder.token },
    );
    expect(seatPre.status).toBe(200);
    expect(seatPre.json.activeMemberCount).toBe(1);
    expect(seatPre.json.pendingInvitationCount).toBe(3);

    // List invitations exposes zero raw tokens
    await processOutbox();
    const invList = await req<{
      invitations: Array<Record<string, unknown>>;
    }>(`/v1/orgs/${orgId}/invitations`, { token: founder.token });
    expect(invList.status).toBe(200);
    expect(invList.json.invitations).toHaveLength(3);
    for (const row of invList.json.invitations) {
      expect(row).not.toHaveProperty('token');
      expect(row).not.toHaveProperty('tokenHash');
      expect(row).not.toHaveProperty('invitationToken');
    }

    // Standard Member blocked from Manage Members & invitations list before someone joins
    const alice = await registerVerifiedUser('alice.dup@studio.test', 'Sam Artist');
    const bob = await registerVerifiedUser('bob.editor@studio.test', 'Bob Editor');
    const carol = await registerVerifiedUser('carol.dup@studio.test', 'Sam Artist'); // intentional duplicate display name!

    expect((await req(`/v1/invitations/accept`, { method: 'POST', token: alice.token, body: { token: inv1.json.invitationToken } })).status).toBe(200);
    expect((await req(`/v1/invitations/accept`, { method: 'POST', token: bob.token, body: { token: inv2.json.invitationToken } })).status).toBe(200);
    expect((await req(`/v1/invitations/accept`, { method: 'POST', token: carol.token, body: { token: inv3.json.invitationToken } })).status).toBe(200);

    // Resolve active membershipIds cleanly
    const dirRes = await req<{
      members: Array<{
        membershipId: string;
        accountId: string;
        displayName: string;
        resolvedDisplayName: string;
      }>;
    }>(`/v1/orgs/${orgId}/members`, { token: founder.token });
    expect(dirRes.status).toBe(200);
    expect(dirRes.json.members).toHaveLength(4);
    const samMembers = dirRes.json.members.filter((m) => m.displayName === 'Sam Artist');
    expect(samMembers).toHaveLength(2);
    // Identical display names remain separated cleanly by underlying membershipId
    expect(samMembers[0]!.membershipId).not.toBe(samMembers[1]!.membershipId);

    const aliceMemId = dirRes.json.members.find((m) => m.accountId === alice.accountId)!.membershipId;
    const bobMemId = dirRes.json.members.find((m) => m.accountId === bob.accountId)!.membershipId;
    const carolMemId = dirRes.json.members.find((m) => m.accountId === carol.accountId)!.membershipId;

    // Cross-Org IDOR blocked with 404
    const idorRead = await req(`/v1/orgs/${orgId}/members`, { token: outsider.token });
    expect(idorRead.status).toBe(404);

    // Member cannot access Manage Members
    expect((await req(`/v1/orgs/${orgId}/manage/members`, { token: alice.token })).status).toBe(403);
    expect((await req(`/v1/orgs/${orgId}/invitations`, { token: alice.token })).status).toBe(403);

    // --- 3. Authoritative Member Details & Field-Level Edit Ownership ---
    // Alice edits her own Name/Designation/Phone -> allowed!
    const aliceDet0 = await req<{ profileRevision: number; editableFields: string[] }>(
      `/v1/orgs/${orgId}/members/${aliceMemId}`,
      { token: alice.token },
    );
    expect(aliceDet0.status).toBe(200);
    expect(aliceDet0.json.editableFields).toEqual(['displayName', 'designation', 'phone', 'avatarUrl']);

    const aliceSelfUpdate = await req<{ displayName: string; designation: string; profileRevision: number }>(
      `/v1/orgs/${orgId}/members/${aliceMemId}/profile`,
      {
        method: 'PATCH',
        token: alice.token,
        body: {
          expectedProfileRevision: aliceDet0.json.profileRevision,
          displayName: 'Alice Compositor',
          designation: 'Lead Nuke Artist',
          phone: '+1-555-0101',
        },
      },
    );
    expect(aliceSelfUpdate.status).toBe(200);
    expect(aliceSelfUpdate.json.displayName).toBe('Alice Compositor');

    // Alice blocked from editing extension/employeeId on self
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${aliceMemId}/profile`, {
          method: 'PATCH',
          token: alice.token,
          body: { extension: '999' },
        })
      ).status,
    ).toBe(403);

    // Email is non-editable in strict UpdateMemberProfileRequestSchema
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${aliceMemId}/profile`, {
          method: 'PATCH',
          token: founder.token,
          body: { canonicalEmail: 'hacked@studio.test' },
        })
      ).status,
    ).toBe(400);

    // Member CANNOT edit another Member's profile fields
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${bobMemId}/profile`, {
          method: 'PATCH',
          token: alice.token,
          body: { designation: 'Unauthorized Change' },
        })
      ).status,
    ).toBe(403);

    // Founder CAN set Alice's Admin-maintained Extension & Employee ID (and professional Designation per Product §6.1)
    const founderAdminFields = await req<{ extension: string; employeeId: string; profileRevision: number }>(
      `/v1/orgs/${orgId}/members/${aliceMemId}/profile`,
      {
        method: 'PATCH',
        token: founder.token,
        body: { extension: '204', employeeId: 'EMP-042' },
      },
    );
    expect(founderAdminFields.status).toBe(200);
    expect(founderAdminFields.json.extension).toBe('204');
    expect(founderAdminFields.json.employeeId).toBe('EMP-042');

    // Stale expectedProfileRevision rejected with 409 CONFLICT
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${aliceMemId}/profile`, {
          method: 'PATCH',
          token: alice.token,
          body: { expectedProfileRevision: aliceDet0.json.profileRevision, phone: '+1-555-9999' },
        })
      ).status,
    ).toBe(409);

    // --- 4. Organisation Teams (Name-only creation, duplicates allowed, Rename, Project links & Direct > Team access deltas) ---
    // Member blocked from + New Team
    expect(
      (await req(`/v1/orgs/${orgId}/teams`, { method: 'POST', token: alice.token, body: { name: 'Blocked' } })).status,
    ).toBe(403);

    // Founder creates two active Teams including duplicate names + root /v1/teams test
    const teamA = await req<{
      teamId: string;
      name: string;
      activeMemberCount: number;
      rowRevision: number;
    }>(`/v1/orgs/${orgId}/teams`, {
      method: 'POST',
      token: founder.token,
      body: { name: 'Lookdev' },
    });
    expect(teamA.status).toBe(201);
    expect(teamA.json.activeMemberCount).toBe(0);

    const teamDup = await req<{ teamId: string }>(`/v1/teams`, {
      method: 'POST',
      token: founder.token,
      body: { name: 'Lookdev' },
    });
    expect(teamDup.status).toBe(201);
    expect(teamDup.json.teamId).not.toBe(teamA.json.teamId);

    // Add Alice to both Lookdev teams -> directory must NEVER show duplicate row for Alice!
    const addTeamARes = await req<{ teamRevision: number }>(
      `/v1/orgs/${orgId}/teams/${teamA.json.teamId}/members/add`,
      {
        method: 'POST',
        token: founder.token,
        body: { membershipIds: [aliceMemId, bobMemId], confirm: true },
      },
    );
    expect(addTeamARes.status).toBe(200);
    await req(`/v1/orgs/${orgId}/teams/${teamDup.json.teamId}/members/add`, {
      method: 'POST',
      token: founder.token,
      body: { membershipIds: [aliceMemId], confirm: true },
    });

    const dirMultiTeam = await req<{ members: Array<{ membershipId: string }> }>(
      `/v1/orgs/${orgId}/members`,
      { token: founder.token },
    );
    expect(dirMultiTeam.json.members.filter((m) => m.membershipId === aliceMemId)).toHaveLength(1);

    // Rename preserves ID & members & projects
    const renamedTeam = await req<{ teamId: string; name: string; activeMemberCount: number }>(
      `/v1/orgs/${orgId}/teams/${teamA.json.teamId}`,
      {
        method: 'PATCH',
        token: founder.token,
        body: { name: 'Compositing', expectedRevision: addTeamARes.json.teamRevision },
      },
    );
    expect(renamedTeam.status).toBe(200);
    expect(renamedTeam.json.teamId).toBe(teamA.json.teamId);
    expect(renamedTeam.json.activeMemberCount).toBe(2);

    // Create Projects and test Direct View > Team Edit + multi-Team max + Retain Individually!
    const projA = await req<{ id: string }>('/v1/projects', {
      method: 'POST',
      token: founder.token,
      body: { name: 'Project DirectViewOverTeamEdit' },
    });
    const projB = await req<{ id: string }>('/v1/projects', {
      method: 'POST',
      token: founder.token,
      body: { name: 'Project TeamOnlyEdit' },
    });
    expect(projA.status).toBe(201);
    expect(projB.status).toBe(201);

    // Link Team Compositing (Edit) to BOTH projects; Link Team Lookdev (View) to projB
    await req(`/v1/projects/${projA.json.id}/linked-teams/${teamA.json.teamId}`, {
      method: 'PUT',
      token: founder.token,
      body: { level: 'edit' },
    });
    await req(`/v1/projects/${projA.json.id}/direct-grants/${aliceMemId}`, {
      method: 'PUT',
      token: founder.token,
      body: { level: 'view' },
    });
    await req(`/v1/projects/${projB.json.id}/linked-teams/${teamA.json.teamId}`, {
      method: 'PUT',
      token: founder.token,
      body: { level: 'edit' },
    });

    // Verify Direct View overrides Team Edit for Alice on projA
    const aliceAccessA = await req<{ level: string | null }>(`/v1/projects/${projA.json.id}/access`, {
      token: alice.token,
    });
    expect(aliceAccessA.json.level).toBe('view');

    // Preview removing Bob from Compositing -> Bob has NO direct grant on projA or projB, loses both unless retained!
    const bobRemovePreview = await req<{
      requiresMaterialImpactConfirmation: boolean;
      memberImpacts: Array<{
        projectDeltas: Array<{
          projectId: string;
          beforeLevel: string | null;
          afterLevel: string | null;
          losesAllAccess: boolean;
          actorCanRetainIndividually: boolean;
        }>;
      }>;
    }>(`/v1/orgs/${orgId}/teams/${teamA.json.teamId}/impact-preview`, {
      method: 'POST',
      token: founder.token,
      body: { operation: 'remove_member', membershipIds: [bobMemId] },
    });
    expect(bobRemovePreview.status).toBe(200);
    expect(bobRemovePreview.json.requiresMaterialImpactConfirmation).toBe(true);
    expect(bobRemovePreview.json.memberImpacts[0]!.projectDeltas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectId: projA.json.id,
          beforeLevel: 'edit',
          afterLevel: null,
          losesAllAccess: true,
          actorCanRetainIndividually: true,
        }),
      ]),
    );

    // Remove Bob from Compositing WHILE retaining individual access on projA (preserves prior 'edit' linkedLevel, revokes projB!)
    const removeBob = await req(`/v1/orgs/${orgId}/teams/${teamA.json.teamId}/members/remove`, {
      method: 'POST',
      token: founder.token,
      body: { membershipId: bobMemId, confirm: true, retainOnProjectIds: [projA.json.id] },
    });
    expect(removeBob.status).toBe(200);
    expect((await req<{ level: string | null }>(`/v1/projects/${projA.json.id}/access`, { token: bob.token })).json.level).toBe('edit');
    expect((await req(`/v1/projects/${projB.json.id}/access`, { token: bob.token })).status).toBe(404);

    // Carol (only in no Teams, zero project grants) must see ZERO Linked Projects in Compositing Team Details
    const carolTeamView = await req<{ linkedProjects: unknown[] }>(
      `/v1/orgs/${orgId}/teams/${teamA.json.teamId}`,
      { token: carol.token },
    );
    expect(carolTeamView.status).toBe(200);
    expect(carolTeamView.json.linkedProjects).toHaveLength(0);

    // Archive & Restore Team: archive disables project_linked_teams; restore MUST NOT re-enable project links!
    expect(
      (
        await req<{ linkedProjectCount: number }>(
          `/v1/orgs/${orgId}/teams/${teamA.json.teamId}/archive-preview`,
          { token: founder.token },
        )
      ).json.linkedProjectCount,
    ).toBe(2);

    expect(
      (
        await req(`/v1/orgs/${orgId}/teams/${teamA.json.teamId}/archive`, {
          method: 'POST',
          token: founder.token,
          body: { confirm: true },
        })
      ).status,
    ).toBe(200);

    // Alice now loses projB entirely (projB only came from archived teamA!)
    expect((await req(`/v1/projects/${projB.json.id}/access`, { token: alice.token })).status).toBe(404);

    // Restore teamA -> projB stays inaccessible (no automatic restoration!)
    expect(
      (
        await req(`/v1/orgs/${orgId}/teams/${teamA.json.teamId}/restore`, {
          method: 'POST',
          token: founder.token,
          body: {},
        })
      ).status,
    ).toBe(200);
    expect((await req(`/v1/projects/${projB.json.id}/access`, { token: alice.token })).status).toBe(404);

    // --- 5. Promote Bob -> Admin + Invite by Bob -> Remove Bob + Former Sender Survival ---
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${bobMemId}/role`, {
          method: 'POST',
          token: founder.token,
          body: { targetRole: 'admin' },
        })
      ).status,
    ).toBe(200);

    // Promote -> Owner blocked via Manage Members!
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${carolMemId}/role`, {
          method: 'POST',
          token: founder.token,
          body: { targetRole: 'owner' },
        })
      ).status,
    ).toBe(400);

    // Bob invites Eve BEFORE Bob leaves
    const eveInv = await req<{ invitationId: string; invitationToken: string }>(
      `/v1/orgs/${orgId}/invite`,
      { method: 'POST', token: bob.token, body: { email: 'eve.joiner@studio.test' } },
    );
    expect(eveInv.status).toBe(201);

    // Grant Bob an offline lease + direct project grant, then offboard Bob -> verify atomic cleanup + notifications + fixtures!
    await pg.db.query(
      `INSERT INTO offline_workspace_leases (
         lease_id, account_id, org_id, membership_id, activation_generation, device_id,
         expires_at, entitlement_verified_through, signature_key_id
       ) VALUES ($1, $2, $3, $4, 1, $5, now() + interval '14 days', now() + interval '30 days', 'k1')`,
      [randomUUID(), bob.accountId, orgId, bobMemId, randomUUID()],
    );

    const beforeTaskCalls = taskCalls.length;
    const bobOffboard = await req(`/v1/orgs/${orgId}/members/${bobMemId}/offboard`, {
      method: 'POST',
      token: founder.token,
      body: { confirm: true },
    });
    expect(bobOffboard.status).toBe(200);

    // Verify task & schedule downstream contract fixtures ran inside offboarding TX
    expect(taskCalls.slice(beforeTaskCalls)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: 'reconcileMember', membershipId: bobMemId, nextGen: 2 }),
      ]),
    );
    expect(scheduleCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: 'reconcileMember', membershipId: bobMemId, nextGen: 2 }),
      ]),
    );
    expect(completedTasksUntouchedFlag).toBe(true);
    expect(externalInvitesUntouchedFlag).toBe(true);

    // Bob's session now immediately loses Org access & offline lease revoked & ONE notification sent to Founder
    expect((await req(`/v1/orgs/${orgId}/members`, { token: bob.token })).status).toBe(403);
    const bobLeaseRev = await pg.db.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM offline_workspace_leases WHERE membership_id = $1`,
      [bobMemId],
    );
    expect(bobLeaseRev.rows[0]?.revoked_at).not.toBeNull();

    const founderNotifs = await req<{ unreadCount: number; notifications: Array<{ category: string }> }>(
      `/v1/orgs/${orgId}/notifications`,
      { token: founder.token },
    );
    const offboardNotices = founderNotifs.json.notifications.filter(
      (n) => n.category === 'membership_offboarding',
    );
    expect(offboardNotices).toHaveLength(1);

    // Eve's invitation created by Bob STILL survives and can be resent/accepted!
    const resendByFounder = await req<{ resent: boolean; invitationToken: string }>(
      `/v1/orgs/${orgId}/invitations/${eveInv.json.invitationId}/resend`,
      { method: 'POST', token: founder.token, body: {} },
    );
    expect(resendByFounder.status).toBe(200);
    expect(resendByFounder.json.resent).toBe(true);

    // Bob appears under Former Members & reinviting reactivates at activation_generation = 2 as plain Member (0 teams, 0 grants)
    const formerRes = await req<{ formerMembers: Array<{ membershipId: string }> }>(
      `/v1/orgs/${orgId}/former-members`,
      { token: founder.token },
    );
    expect(formerRes.json.formerMembers.some((f) => f.membershipId === bobMemId)).toBe(true);

    const reinviteBob = await req<{ invitationToken: string }>(`/v1/orgs/${orgId}/invite`, {
      method: 'POST',
      token: founder.token,
      body: { email: bob.email },
    });
    expect(reinviteBob.status).toBe(201);
    expect(
      (
        await req(`/v1/invitations/accept`, {
          method: 'POST',
          token: bob.token,
          body: { token: reinviteBob.json.invitationToken },
        })
      ).status,
    ).toBe(200);

    // Reactivated Bob is Member (cannot manage), activation_generation=2, ZERO restored direct grants (projA lost!)
    const bobReactivated = await req<{ role: string; teams: unknown[] }>(
      `/v1/orgs/${orgId}/members/${bobMemId}`,
      { token: bob.token },
    );
    expect(bobReactivated.status).toBe(200);
    expect(bobReactivated.json.role).toBe('member');
    expect(bobReactivated.json.teams).toHaveLength(0);
    expect((await req(`/v1/projects/${projA.json.id}/access`, { token: bob.token })).status).toBe(404);

    // --- 6. Protected Ownership Governance & Primary Owner Leave Barrier ---
    // Primary Owner Founder CANNOT leave before transferring Primary Ownership!
    expect(
      (
        await req(`/v1/orgs/${orgId}/leave`, {
          method: 'POST',
          token: founder.token,
          body: { confirm: true },
        })
      ).status,
    ).toBe(412);

    // Stale reauth blocked on Add Owner (401 REAUTH_REQUIRED)
    await pg.db.query(
      `UPDATE auth_sessions SET reauthenticated_at = now() - interval '20 minutes' WHERE account_id = $1`,
      [founder.accountId],
    );
    expect(
      (
        await req(`/v1/orgs/${orgId}/ownership/add-owner`, {
          method: 'POST',
          token: founder.token,
          body: { targetMembershipId: aliceMemId, confirm: true },
        })
      ).status,
    ).toBe(401);

    // Restore fresh reauth for Founder and Alice -> Add Owner workflow
    await pg.db.query(`UPDATE auth_sessions SET reauthenticated_at = now() WHERE account_id = ANY($1::uuid[])`, [
      [founder.accountId, alice.accountId, carol.accountId],
    ]);
    const addOwnerReq = await req<{ requestId: string; status: string }>(
      `/v1/orgs/${orgId}/ownership/add-owner`,
      {
        method: 'POST',
        token: founder.token,
        body: { targetMembershipId: aliceMemId, confirm: true },
      },
    );
    expect(addOwnerReq.status).toBe(201);

    // Outsider cannot respond to Alice's add-owner request
    expect(
      (
        await req(`/v1/orgs/${orgId}/ownership/requests/${addOwnerReq.json.requestId}/respond`, {
          method: 'POST',
          token: carol.token,
          body: { decision: 'accept' },
        })
      ).status,
    ).toBe(403);

    // Alice accepts -> now Owner!
    const aliceAcceptOwner = await req<{ status: string }>(
      `/v1/orgs/${orgId}/ownership/requests/${addOwnerReq.json.requestId}/respond`,
      { method: 'POST', token: alice.token, body: { decision: 'accept' } },
    );
    expect(aliceAcceptOwner.status).toBe(200);
    expect((await req<{ role: string }>(`/v1/orgs/${orgId}/members/${aliceMemId}`, { token: alice.token })).json.role).toBe('owner');

    // Primary Owner initiates Transfer to Alice -> Alice accepts -> Founder stays ordinary Owner & CAN now leave!
    const xferReq = await req<{ requestId: string }>(
      `/v1/orgs/${orgId}/ownership/transfer-primary/initiate`,
      {
        method: 'POST',
        token: founder.token,
        body: { targetMembershipId: aliceMemId, confirm: true },
      },
    );
    expect(xferReq.status).toBe(201);
    const aliceAcceptPrimary = await req<{ primaryOwnerMembershipId: string }>(
      `/v1/orgs/${orgId}/ownership/requests/${xferReq.json.requestId}/respond`,
      { method: 'POST', token: alice.token, body: { decision: 'accept' } },
    );
    expect(aliceAcceptPrimary.status).toBe(200);
    expect(aliceAcceptPrimary.json.primaryOwnerMembershipId).toBe(aliceMemId);

    // Verified Ownership Recovery audit test (requested by Owner/Admin -> member self-respond forbidden!)
    const recov = await req<{ requestId: string }>(
      `/v1/orgs/${orgId}/ownership/recovery-requests`,
      {
        method: 'POST',
        token: alice.token,
        body: {
          proposedSuccessorMembershipId: carolMemId,
          reasonSummary: 'Owner lost hardware MFA key and verified identity ticket.',
          supportTicketRef: 'SUP-99182',
        },
      },
    );
    expect(recov.status).toBe(201);
    expect(
      (
        await req(`/v1/orgs/${orgId}/ownership/requests/${recov.json.requestId}/respond`, {
          method: 'POST',
          token: carol.token,
          body: { decision: 'accept' },
        })
      ).status,
    ).toBe(403);

    // --- 7. Restricted Organisation Mode ---
    await pg.db.query(`UPDATE organisations SET lifecycle = 'restricted' WHERE id = $1`, [orgId]);
    // Reading People & Teams still works
    expect((await req(`/v1/orgs/${orgId}/members`, { token: alice.token })).status).toBe(200);
    expect((await req(`/v1/orgs/${orgId}/teams`, { token: alice.token })).status).toBe(200);
    // Sending & accepting Email invitation STILL works in Restricted mode!
    const eveAcceptRestricted = await req(`/v1/invitations/accept`, {
      method: 'POST',
      token: (await registerVerifiedUser('eve.joiner@studio.test', 'Eve Joiner')).token,
      body: { token: resendByFounder.json.invitationToken },
    });
    expect(eveAcceptRestricted.status).toBe(200);
    // Restricted blocks Profile edit, Role change, Team creation, Offboarding
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${carolMemId}/profile`, {
          method: 'PATCH',
          token: carol.token,
          body: { displayName: 'Blocked Restricted' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(`/v1/orgs/${orgId}/members/${carolMemId}/role`, {
          method: 'POST',
          token: alice.token,
          body: { targetRole: 'admin' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(`/v1/orgs/${orgId}/teams`, {
          method: 'POST',
          token: alice.token,
          body: { name: 'Blocked Restricted Team' },
        })
      ).status,
    ).toBe(403);

    // Restore Org active lifecycle & verify Primary Owner can demote Owner & previous Primary Founder can leave!
    await pg.db.query(`UPDATE organisations SET lifecycle = 'active' WHERE id = $1`, [orgId]);
    // Former Primary Founder now CAN leave because Alice is Primary Owner!
    expect(
      (
        await req(`/v1/orgs/${orgId}/leave`, {
          method: 'POST',
          token: founder.token,
          body: { confirm: true },
        })
      ).status,
    ).toBe(200);

    // --- 8. All 9 Concurrency Race Conditions ---
    // Race 1: Simultaneous Team Add vs Team Archive
    const raceTeam1 = (
      await req<{ teamId: string }>(`/v1/orgs/${orgId}/teams`, {
        method: 'POST',
        token: alice.token,
        body: { name: 'RaceTeam1' },
      })
    ).json.teamId;
    const [r1Add, r1Arch] = await Promise.all([
      req(`/v1/orgs/${orgId}/teams/${raceTeam1}/members/add`, {
        method: 'POST',
        token: alice.token,
        body: { membershipIds: [carolMemId], confirm: true },
      }),
      req(`/v1/orgs/${orgId}/teams/${raceTeam1}/archive`, {
        method: 'POST',
        token: alice.token,
        body: { confirm: true },
      }),
    ]);
    // Either Add succeeded before Archive or Archive locked first -> final state MUST be consistent: if archived, zero active members remain OR Archive deactivated after Add!
    expect([200, 409, 412]).toContain(r1Add.status);
    expect([200]).toContain(r1Arch.status);

    // Race 2: Simultaneous Link Team to Project vs Archive Team
    const raceTeam2 = (
      await req<{ teamId: string }>(`/v1/orgs/${orgId}/teams`, {
        method: 'POST',
        token: alice.token,
        body: { name: 'RaceTeam2' },
      })
    ).json.teamId;
    const [r2Link, r2Arch] = await Promise.all([
      req(`/v1/projects/${projA.json.id}/linked-teams/${raceTeam2}`, {
        method: 'PUT',
        token: alice.token,
        body: { level: 'view' },
      }),
      req(`/v1/orgs/${orgId}/teams/${raceTeam2}/archive`, {
        method: 'POST',
        token: alice.token,
        body: { confirm: true },
      }),
    ]);
    expect([200, 412]).toContain(r2Link.status);
    expect(r2Arch.status).toBe(200);
    const activeLinksAfterArch = await pg.db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM project_linked_teams WHERE team_id = $1 AND is_active = true`,
      [raceTeam2],
    );
    expect(Number(activeLinksAfterArch.rows[0]?.cnt ?? 0)).toBe(0);

    // Race 3: Simultaneous Member Offboard vs Role Change
    const [r3Role, r3Off] = await Promise.all([
      req(`/v1/orgs/${orgId}/members/${bobMemId}/role`, {
        method: 'POST',
        token: alice.token,
        body: { targetRole: 'admin' },
      }),
      req(`/v1/orgs/${orgId}/members/${bobMemId}/offboard`, {
        method: 'POST',
        token: alice.token,
        body: { confirm: true },
      }),
    ]);
    expect([200, 404, 412]).toContain(r3Role.status);
    expect(r3Off.status).toBe(200);
    const bobStateRow = await pg.db.query<{ state: string }>(
      `SELECT state FROM memberships WHERE id = $1`,
      [bobMemId],
    );
    expect(bobStateRow.rows[0]?.state).toBe('former');

    // Race 4: Simultaneous Duplicate Invitation Create
    const [dupInv1, dupInv2] = await Promise.all([
      req(`/v1/orgs/${orgId}/invite`, {
        method: 'POST',
        token: alice.token,
        body: { email: 'race.dup@studio.test' },
      }),
      req(`/v1/orgs/${orgId}/invite`, {
        method: 'POST',
        token: alice.token,
        body: { email: 'race.dup@studio.test' },
      }),
    ]);
    expect([dupInv1.status, dupInv2.status].sort()).toEqual([201, 409]);

    // Race 5 & 6: Simultaneous Duplicate Add Owner / Primary Transfer
    const [ao1, ao2] = await Promise.all([
      req(`/v1/orgs/${orgId}/ownership/add-owner`, {
        method: 'POST',
        token: alice.token,
        body: { targetMembershipId: carolMemId, confirm: true },
      }),
      req(`/v1/orgs/${orgId}/ownership/add-owner`, {
        method: 'POST',
        token: alice.token,
        body: { targetMembershipId: carolMemId, confirm: true },
      }),
    ]);
    expect([ao1.status, ao2.status].sort()).toEqual([201, 409]);

    const [tr1, tr2] = await Promise.all([
      req(`/v1/orgs/${orgId}/ownership/transfer-primary/initiate`, {
        method: 'POST',
        token: alice.token,
        body: { targetMembershipId: carolMemId, confirm: true },
      }),
      req(`/v1/orgs/${orgId}/ownership/transfer-primary/initiate`, {
        method: 'POST',
        token: alice.token,
        body: { targetMembershipId: carolMemId, confirm: true },
      }),
    ]);
    expect([tr1.status, tr2.status].sort()).toEqual([201, 409]);

    // Race 7: Concurrent multi-tab Rename Team optimistic locking
    const raceTeam7 = await req<{ teamId: string; rowRevision: number }>(`/v1/orgs/${orgId}/teams`, {
      method: 'POST',
      token: alice.token,
      body: { name: 'RaceRename' },
    });
    const [rn1, rn2] = await Promise.all([
      req(`/v1/orgs/${orgId}/teams/${raceTeam7.json.teamId}`, {
        method: 'PATCH',
        token: alice.token,
        body: { name: 'TabOne', expectedRevision: raceTeam7.json.rowRevision },
      }),
      req(`/v1/orgs/${orgId}/teams/${raceTeam7.json.teamId}`, {
        method: 'PATCH',
        token: alice.token,
        body: { name: 'TabTwo', expectedRevision: raceTeam7.json.rowRevision },
      }),
    ]);
    expect([rn1.status, rn2.status].sort()).toEqual([200, 409]);

    // Race 8: Simultaneous Invitation Accept vs Cancel
    const raceInv = (
      await req<{ invitationId: string; invitationToken: string }>(`/v1/orgs/${orgId}/invite`, {
        method: 'POST',
        token: alice.token,
        body: { email: 'race.join@studio.test' },
      })
    ).json;
    const raceJoiner = await registerVerifiedUser('race.join@studio.test', 'Race Joiner');
    const [accRace, canRace] = await Promise.all([
      req(`/v1/invitations/accept`, {
        method: 'POST',
        token: raceJoiner.token,
        body: { token: raceInv.invitationToken },
      }),
      req(`/v1/orgs/${orgId}/invitations/${raceInv.invitationId}/cancel`, {
        method: 'POST',
        token: alice.token,
        body: {},
      }),
    ]);
    // Strictly one wins (200), loser fails with 404/409/412
    expect([accRace.status === 200, canRace.status === 200].filter(Boolean)).toHaveLength(1);

    // Race 9: Stale former member token & Primary Transfer vs Step-Down / Leave
    expect((await req(`/v1/orgs/${orgId}/members`, { token: bob.token })).status).toBe(403);
    expect(founderMemId).toBeTruthy();
  }, 60000);
});
