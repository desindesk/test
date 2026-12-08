import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { OrganisationRole } from '@cwos/domain';
import type { PostgresDatabase } from '../src/db.js';

/**
 * Test and development fixtures ONLY.
 * Production Organisations must start empty (Prompt §18).
 */
export function assertNotProductionFixtureContext(): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Test fixtures must NEVER be invoked in production environments.');
  }
}

export interface SeededAccount {
  readonly accountId: string;
  readonly email: string;
  readonly displayName: string;
}

export interface SeededOrganisation {
  readonly orgId: string;
  readonly displayName: string;
  readonly primaryOwnerMembershipId: string;
  readonly primaryOwnerAccountId: string;
}

export async function createTestAccount(
  client: PoolClient,
  params: { readonly email: string; readonly displayName: string; readonly providerSubject?: string },
): Promise<SeededAccount> {
  assertNotProductionFixtureContext();
  const accountId = randomUUID();
  await client.query(
    `INSERT INTO accounts (id, canonical_email, email_verified_at, display_name)
     VALUES ($1, $2, now(), $3)`,
    [accountId, params.email, params.displayName],
  );
  await client.query(
    `INSERT INTO auth_identities (account_id, provider_kind, issuer, provider_subject)
     VALUES ($1, 'email_password', 'cwos-test', $2)`,
    [accountId, params.providerSubject ?? `sub-${accountId}`],
  );
  return { accountId, email: params.email, displayName: params.displayName };
}

export async function createTestOrganisation(
  db: PostgresDatabase,
  params: { readonly displayName: string; readonly ownerEmail: string; readonly ownerName: string },
): Promise<SeededOrganisation> {
  assertNotProductionFixtureContext();
  return db.withTransaction(async (client) => {
    const owner = await createTestAccount(client, {
      email: params.ownerEmail,
      displayName: params.ownerName,
    });
    const orgId = randomUUID();
    const membershipId = randomUUID();

    // Deferred FK + constraint trigger validate Primary Owner at COMMIT
    await client.query(
      `INSERT INTO organisations (id, display_name, lifecycle, primary_owner_membership_id)
       VALUES ($1, $2, 'active', $3)`,
      [orgId, params.displayName, membershipId],
    );
    await client.query(
      `INSERT INTO memberships (id, org_id, account_id, role, state, activation_generation)
       VALUES ($1, $2, $3, 'owner', 'active', 1)`,
      [membershipId, orgId, owner.accountId],
    );

    return {
      orgId,
      displayName: params.displayName,
      primaryOwnerMembershipId: membershipId,
      primaryOwnerAccountId: owner.accountId,
    };
  });
}

export async function addTestMemberToOrganisation(
  client: PoolClient,
  params: {
    readonly orgId: string;
    readonly email: string;
    readonly displayName: string;
    readonly role: OrganisationRole;
  },
): Promise<{ readonly accountId: string; readonly membershipId: string }> {
  assertNotProductionFixtureContext();
  const account = await createTestAccount(client, {
    email: params.email,
    displayName: params.displayName,
  });
  const membershipId = randomUUID();
  await client.query(
    `INSERT INTO memberships (id, org_id, account_id, role, state, activation_generation)
     VALUES ($1, $2, $3, $4, 'active', 1)`,
    [membershipId, params.orgId, account.accountId, params.role],
  );
  return { accountId: account.accountId, membershipId };
}
