import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresDatabase, verifyDatabaseBackupAndRestore } from '@cwos/database';
import {
  addTestMemberToOrganisation,
  createTestAccount,
  createTestOrganisation,
} from '@cwos/database/fixtures';
import { startTestPostgres, type TestPostgresHarness } from '../helpers/pg-test-harness.js';

describe('PostgreSQL Foundation Invariants & Tenant Isolation', () => {
  let pg: TestPostgresHarness;

  beforeAll(async () => {
    pg = await startTestPostgres();
  });

  afterAll(async () => {
    await pg.cleanup();
  });

  it('enforces canonical email uniqueness (case-insensitive citext) and provider subject uniqueness', async () => {
    await pg.db.withTransaction(async (client) => {
      await createTestAccount(client, {
        email: 'Alice@Studio.Example',
        displayName: 'Alice',
        providerSubject: 'auth0|alice-1',
      });
    });

    await expect(
      pg.db.withTransaction(async (client) => {
        await createTestAccount(client, {
          email: 'alice@studio.example',
          displayName: 'Alice Duplicate',
          providerSubject: 'auth0|alice-2',
        });
      }),
    ).rejects.toThrow();

    await expect(
      pg.db.withTransaction(async (client) => {
        await createTestAccount(client, {
          email: 'different@studio.example',
          displayName: 'Credential Hijack Attempt',
          providerSubject: 'auth0|alice-1',
        });
      }),
    ).rejects.toThrow();
  });

  it('enforces MVP single active Organisation membership per account while preserving Former Member history', async () => {
    const orgA = await createTestOrganisation(pg.db, {
      displayName: 'Studio Alpha',
      ownerEmail: 'owner-a@studio.example',
      ownerName: 'Owner A',
    });
    const orgB = await createTestOrganisation(pg.db, {
      displayName: 'Studio Beta',
      ownerEmail: 'owner-b@studio.example',
      ownerName: 'Owner B',
    });

    let memberAccountId = '';
    let memberAId = '';
    await pg.db.withTransaction(async (client) => {
      const m = await addTestMemberToOrganisation(client, {
        orgId: orgA.orgId,
        email: 'single-org-member@studio.example',
        displayName: 'Single Org Member',
        role: 'member',
      });
      memberAccountId = m.accountId;
      memberAId = m.membershipId;
    });

    // Attempting second active membership in Org B while Org A is active must fail DB unique index
    await expect(
      pg.db.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO memberships (id, org_id, account_id, role, state, activation_generation)
           VALUES ($1, $2, $3, 'member', 'active', 1)`,
          [randomUUID(), orgB.orgId, memberAccountId],
        );
      }),
    ).rejects.toThrow();

    // Once Org A membership becomes 'former', joining Org B succeeds
    await pg.db.withTransaction(async (client) => {
      await client.query(
        `UPDATE memberships SET state = 'former', ended_at = now() WHERE id = $1`,
        [memberAId],
      );
      await client.query(
        `INSERT INTO memberships (id, org_id, account_id, role, state, activation_generation)
         VALUES ($1, $2, $3, 'member', 'active', 1)`,
        [randomUUID(), orgB.orgId, memberAccountId],
      );
    });
  });

  it('enforces Primary Owner transactional invariants (no null, no demotion, no offboard, no cross-org owner)', async () => {
    const org = await createTestOrganisation(pg.db, {
      displayName: 'Primary Owner Guard Org',
      ownerEmail: 'po@studio.example',
      ownerName: 'Primary Owner',
    });
    const otherOrg = await createTestOrganisation(pg.db, {
      displayName: 'Foreign Org',
      ownerEmail: 'po-foreign@studio.example',
      ownerName: 'Foreign Owner',
    });

    // 1. Cannot set primary_owner_membership_id to NULL on live org
    await expect(
      pg.db.withTransaction(async (client) => {
        await client.query(
          `UPDATE organisations SET primary_owner_membership_id = NULL WHERE id = $1`,
          [org.orgId],
        );
      }),
    ).rejects.toThrow(/Primary Owner invariant violated/);

    // 2. Cannot demote active Primary Owner to admin or member
    await expect(
      pg.db.withTransaction(async (client) => {
        await client.query(`UPDATE memberships SET role = 'admin' WHERE id = $1`, [
          org.primaryOwnerMembershipId,
        ]);
      }),
    ).rejects.toThrow(/Primary Owner invariant violated/);

    // 3. Cannot offboard active Primary Owner to 'former'
    await expect(
      pg.db.withTransaction(async (client) => {
        await client.query(`UPDATE memberships SET state = 'former' WHERE id = $1`, [
          org.primaryOwnerMembershipId,
        ]);
      }),
    ).rejects.toThrow(/Primary Owner invariant violated/);

    // 4. Cannot assign a foreign org's Owner as Primary Owner
    await expect(
      pg.db.withTransaction(async (client) => {
        await client.query(
          `UPDATE organisations SET primary_owner_membership_id = $1 WHERE id = $2`,
          [otherOrg.primaryOwnerMembershipId, org.orgId],
        );
      }),
    ).rejects.toThrow(/Primary Owner invariant violated/);
  });

  it('enforces composite tenant FKs and forbids Team Full Access in PostgreSQL schema', async () => {
    const orgA = await createTestOrganisation(pg.db, {
      displayName: 'Tenant A',
      ownerEmail: 'ta@studio.example',
      ownerName: 'Tenant A Owner',
    });
    const orgB = await createTestOrganisation(pg.db, {
      displayName: 'Tenant B',
      ownerEmail: 'tb@studio.example',
      ownerName: 'Tenant B Owner',
    });

    const projectA = randomUUID();
    const teamA = randomUUID();
    await pg.db.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO projects (id, org_id, name, creator_membership_id)
         VALUES ($1, $2, 'Project A', $3)`,
        [projectA, orgA.orgId, orgA.primaryOwnerMembershipId],
      );
      await client.query(`INSERT INTO org_teams (id, org_id, name) VALUES ($1, $2, 'Arch')`, [
        teamA,
        orgA.orgId,
      ]);
    });

    // Cross-org direct grant rejected by composite FK (project_id, org_id) / (membership_id, org_id)
    await expect(
      pg.db.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO project_direct_grants (org_id, project_id, membership_id, member_generation, level)
           VALUES ($1, $2, $3, 1, 'full')`,
          [orgA.orgId, projectA, orgB.primaryOwnerMembershipId],
        );
      }),
    ).rejects.toThrow();

    // Linked Team Full Access rejected by CHECK constraint
    await expect(
      pg.db.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO project_linked_teams (org_id, project_id, team_id, level)
           VALUES ($1, $2, $3, 'full')`,
          [orgA.orgId, projectA, teamA],
        );
      }),
    ).rejects.toThrow();
  });

  it('OPS-01: executes pg_dump -> psql backup/restore drill preserving all migrations and Primary Owner invariants', async () => {
    await pg.db.query('CREATE DATABASE cwos_restore_test');
    const restoredUrl = new URL(pg.databaseUrl);
    restoredUrl.pathname = '/cwos_restore_test';

    const result = await verifyDatabaseBackupAndRestore({
      sourceDatabaseUrl: pg.databaseUrl,
      targetDatabaseUrl: restoredUrl.toString(),
    });

    expect(result.sourceMigrationCount).toBe(8);
    expect(result.restoredMigrationCount).toBe(result.sourceMigrationCount);
    expect(result.sourceOrganisationCount).toBeGreaterThanOrEqual(4);
    expect(result.restoredOrganisationCount).toBe(result.sourceOrganisationCount);
    expect(result.restoredPrimaryOwnerViolations).toBe(0);

    // Confirm constraint trigger enforces Primary Owner protection on restored database
    const restoredDb = new PostgresDatabase(restoredUrl.toString(), 2);
    try {
      const orgRow = await restoredDb.query<{ id: string }>('SELECT id FROM organisations LIMIT 1');
      await expect(
        restoredDb.withTransaction(async (client) => {
          await client.query(
            'UPDATE organisations SET primary_owner_membership_id = NULL WHERE id = $1',
            [orgRow.rows[0]!.id],
          );
        }),
      ).rejects.toThrow(/Primary Owner invariant violated/);
    } finally {
      await restoredDb.close();
      await pg.db.query('DROP DATABASE cwos_restore_test');
    }
  });
});
