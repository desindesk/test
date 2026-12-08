import { LIFECYCLE_CLOCKS } from './identity.js';

/**
 * SEC-OFF-01 Accepted Offline Authorisation Policy (Technical Spec §§32, 36).
 *
 * Four independent verification layers:
 * 1. Online server session
 * 2. Offline workspace lease (max 14 days, bounded by last verified entitlement end)
 * 3. Object visibility and known revocation
 * 4. Storage-provider / OS physical file authority
 */
export interface OfflineWorkspaceLease {
  readonly leaseId: string;
  readonly accountId: string;
  readonly orgId: string;
  readonly membershipId: string;
  readonly activationGeneration: number;
  readonly deviceId: string;
  readonly issuedAtIso: string;
  /** min(issuedAt + 14 days, entitlementVerifiedThrough) */
  readonly expiresAtIso: string;
  readonly entitlementVerifiedThroughIso: string | null;
  readonly authorizationEpoch: number;
  readonly signatureKeyId: string;
}

export type LeaseEvaluationStatus =
  | 'valid'
  | 'lease_expired'
  | 'entitlement_expired'
  | 'revoked'
  | 'org_restricted'
  | 'generation_mismatch'
  | 'clock_rollback_requires_revalidation';

export interface LeaseEvaluationInput {
  readonly lease: OfflineWorkspaceLease;
  readonly nowMs: number;
  /** Highest monotonic/wall timestamp previously observed on this device for anti-rollback check. */
  readonly lastObservedDeviceTimeMs: number | null;
  readonly knownRevokedAtEpoch: number | null;
  readonly currentKnownGeneration: number | null;
  readonly orgKnownRestricted: boolean;
}

export interface LeaseEvaluationResult {
  readonly status: LeaseEvaluationStatus;
  readonly allowLocalRead: boolean;
  readonly allowLocalPendingWrite: boolean;
  readonly mustLockProtectedCache: boolean;
  readonly mustQuarantinePendingWrites: boolean;
  readonly effectiveExpiryIso: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function computeOfflineLeaseExpiryIso(
  issuedAtIso: string,
  entitlementVerifiedThroughIso: string | null,
): string {
  const issuedMs = Date.parse(issuedAtIso);
  if (Number.isNaN(issuedMs)) {
    throw new Error('Invalid issuedAtIso timestamp');
  }
  const fourteenDaysMs = issuedMs + LIFECYCLE_CLOCKS.OFFLINE_LEASE_MAX_DAYS * MS_PER_DAY;

  if (!entitlementVerifiedThroughIso) {
    return new Date(fourteenDaysMs).toISOString();
  }
  const entitlementMs = Date.parse(entitlementVerifiedThroughIso);
  if (Number.isNaN(entitlementMs)) {
    throw new Error('Invalid entitlementVerifiedThroughIso timestamp');
  }
  return new Date(Math.min(fourteenDaysMs, entitlementMs)).toISOString();
}

export function evaluateOfflineLease(input: LeaseEvaluationInput): LeaseEvaluationResult {
  const { lease, nowMs, lastObservedDeviceTimeMs, knownRevokedAtEpoch, currentKnownGeneration } =
    input;

  const effectiveExpiryIso = computeOfflineLeaseExpiryIso(
    lease.issuedAtIso,
    lease.entitlementVerifiedThroughIso,
  );

  // Known revocation takes immediate precedence regardless of remaining lease days
  if (knownRevokedAtEpoch !== null && knownRevokedAtEpoch >= lease.authorizationEpoch) {
    return {
      status: 'revoked',
      allowLocalRead: false,
      allowLocalPendingWrite: false,
      mustLockProtectedCache: true,
      mustQuarantinePendingWrites: true,
      effectiveExpiryIso,
    };
  }

  if (
    currentKnownGeneration !== null &&
    currentKnownGeneration !== lease.activationGeneration
  ) {
    return {
      status: 'generation_mismatch',
      allowLocalRead: false,
      allowLocalPendingWrite: false,
      mustLockProtectedCache: true,
      mustQuarantinePendingWrites: true,
      effectiveExpiryIso,
    };
  }

  // Anti-rollback guard: if local wall clock moved significantly backwards (> 5 min skew tolerance),
  // require online revalidation before trusting lease expiry.
  if (lastObservedDeviceTimeMs !== null && nowMs + 5 * 60 * 1000 < lastObservedDeviceTimeMs) {
    return {
      status: 'clock_rollback_requires_revalidation',
      allowLocalRead: false,
      allowLocalPendingWrite: false,
      mustLockProtectedCache: true,
      mustQuarantinePendingWrites: true,
      effectiveExpiryIso,
    };
  }

  if (lease.entitlementVerifiedThroughIso) {
    const entitlementMs = Date.parse(lease.entitlementVerifiedThroughIso);
    if (nowMs > entitlementMs) {
      return {
        status: 'entitlement_expired',
        allowLocalRead: false,
        allowLocalPendingWrite: false,
        mustLockProtectedCache: true,
        mustQuarantinePendingWrites: true,
        effectiveExpiryIso,
      };
    }
  }

  const effectiveExpiryMs = Date.parse(effectiveExpiryIso);
  if (nowMs > effectiveExpiryMs) {
    return {
      status: 'lease_expired',
      allowLocalRead: false,
      allowLocalPendingWrite: false,
      mustLockProtectedCache: true,
      mustQuarantinePendingWrites: true,
      effectiveExpiryIso,
    };
  }

  if (input.orgKnownRestricted) {
    return {
      status: 'org_restricted',
      allowLocalRead: true,
      allowLocalPendingWrite: false,
      mustLockProtectedCache: false,
      mustQuarantinePendingWrites: false,
      effectiveExpiryIso,
    };
  }

  return {
    status: 'valid',
    allowLocalRead: true,
    allowLocalPendingWrite: true,
    mustLockProtectedCache: false,
    mustQuarantinePendingWrites: false,
    effectiveExpiryIso,
  };
}
