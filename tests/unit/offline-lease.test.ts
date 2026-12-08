import { describe, expect, it } from 'vitest';
import {
  computeOfflineLeaseExpiryIso,
  evaluateOfflineLease,
  type OfflineWorkspaceLease,
} from '@cwos/domain';

describe('SEC-OFF-01 Offline Workspace Lease Policy', () => {
  const issuedAtIso = '2026-11-01T00:00:00.000Z';
  const baseLease: OfflineWorkspaceLease = {
    leaseId: 'lease-1',
    accountId: 'acc-1',
    orgId: 'org-1',
    membershipId: 'mem-1',
    activationGeneration: 1,
    deviceId: 'dev-1',
    issuedAtIso,
    expiresAtIso: computeOfflineLeaseExpiryIso(issuedAtIso, '2026-12-31T00:00:00.000Z'),
    entitlementVerifiedThroughIso: '2026-12-31T00:00:00.000Z',
    authorizationEpoch: 1,
    signatureKeyId: 'k1',
  };

  it('caps offline lease at 14 days when verified entitlement extends further', () => {
    expect(baseLease.expiresAtIso).toBe('2026-11-15T00:00:00.000Z');
  });

  it('caps offline lease at verified entitlement end when sooner than 14 days', () => {
    const shortEntitlement = computeOfflineLeaseExpiryIso(
      issuedAtIso,
      '2026-11-05T12:00:00.000Z',
    );
    expect(shortEntitlement).toBe('2026-11-05T12:00:00.000Z');
  });

  it('locks protected cache immediately after 14 days expiry', () => {
    const day15 = Date.parse('2026-11-15T00:00:01.000Z');
    const evalRes = evaluateOfflineLease({
      lease: baseLease,
      nowMs: day15,
      lastObservedDeviceTimeMs: day15 - 1000,
      knownRevokedAtEpoch: null,
      currentKnownGeneration: 1,
      orgKnownRestricted: false,
    });
    expect(evalRes.status).toBe('lease_expired');
    expect(evalRes.mustLockProtectedCache).toBe(true);
    expect(evalRes.mustQuarantinePendingWrites).toBe(true);
    expect(evalRes.allowLocalRead).toBe(false);
  });

  it('enforces known revocation immediately before 14-day expiry', () => {
    const day2 = Date.parse('2026-11-03T00:00:00.000Z');
    const evalRes = evaluateOfflineLease({
      lease: baseLease,
      nowMs: day2,
      lastObservedDeviceTimeMs: day2 - 1000,
      knownRevokedAtEpoch: 1,
      currentKnownGeneration: 1,
      orgKnownRestricted: false,
    });
    expect(evalRes.status).toBe('revoked');
    expect(evalRes.mustLockProtectedCache).toBe(true);
  });

  it('detects device clock rollback and requires online revalidation', () => {
    const evalRes = evaluateOfflineLease({
      lease: baseLease,
      nowMs: Date.parse('2026-11-02T00:00:00.000Z'),
      lastObservedDeviceTimeMs: Date.parse('2026-11-10T00:00:00.000Z'),
      knownRevokedAtEpoch: null,
      currentKnownGeneration: 1,
      orgKnownRestricted: false,
    });
    expect(evalRes.status).toBe('clock_rollback_requires_revalidation');
    expect(evalRes.mustLockProtectedCache).toBe(true);
  });

  it('stops local pending writes while preserving reads when org is known Restricted', () => {
    const day2 = Date.parse('2026-11-03T00:00:00.000Z');
    const evalRes = evaluateOfflineLease({
      lease: baseLease,
      nowMs: day2,
      lastObservedDeviceTimeMs: day2 - 1000,
      knownRevokedAtEpoch: null,
      currentKnownGeneration: 1,
      orgKnownRestricted: true,
    });
    expect(evalRes.status).toBe('org_restricted');
    expect(evalRes.allowLocalRead).toBe(true);
    expect(evalRes.allowLocalPendingWrite).toBe(false);
  });
});
