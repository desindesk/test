# Creative Work OS — Phase 00 System Architecture

## 1. System Overview

Creative Work OS is a **hybrid local-first studio workspace** with central cloud coordination:

- **Cloud Control Plane (`apps/api`, `apps/worker`, `database/`):** NestJS modular monolith + separate PostgreSQL-backed outbox worker sharing `@cwos/domain`, `@cwos/api-contracts`, `@cwos/sync-contracts`, and `@cwos/database`.
- **Desktop Runtime (`apps/desktop`):** Electron 45 runtime (`T-DESK-01`) strictly partitioned into sandboxed React renderer (`renderer/`), narrow `contextBridge` preload (`preload/`), validating TypeScript main coordinator (`main/`), isolated utility processes (`utility/`), and device-local page-encrypted SQLite (`main/local-data/` via `libsql` + OS `safeStorage`).
- **Web & Installed Mobile (`apps/web`, `apps/mobile`):** Shared React + Vite UI (`@cwos/ui`) with browser IndexedDB persistence durability probes (`apps/web/src/storage/indexeddb-probe.ts`) and Capacitor native SQLite contract (`apps/mobile/src/index.ts`).

## 2. Backend Modular Monolith, Policy Engine & PostgreSQL Control Plane

All 16 domain modules are bounded inside `apps/api/src/modules/` without premature microservices:

- **Transaction-aware `AuthorizationService` (`apps/api/src/modules/policy-engine/`):** Evaluates actor identity, active membership generation (`activation_generation`), Organisation lifecycle (`active | restricted | pending_deletion | deleted`), effective Project access precedence (`Org Admin/Owner Full` > `Explicit Direct Grant` > `Highest Live Linked Team View/Edit` > `None`), and account-private ownership rules (`personal_board`, `personal_ai_conversation`, `private_standalone_task`, `personal_reminder`).
- **Identity (`identity-accounts/`):** Provides `Auth0JwksTokenVerifier` verifying RS256 JWKS signatures, issuer/audience/expiry bounds, and `REAUTH_REQUIRED` deliberate credential linking without same-email merging.
- **Tenant & Primary Owner Invariants (`database/migrations/0001`–`0006`):**
  - Canonical verified `citext` email uniqueness on `accounts` and unique `(issuer, provider_subject)` in `auth_identities`.
  - Partial unique index `memberships_one_active_org_per_account` enforcing MVP single active Organisation membership.
  - `DEFERRABLE INITIALLY DEFERRED` foreign key + `CONSTRAINT TRIGGER` (`cwos_verify_org_primary_owner`) enforcing **exactly one** active Owner designated as Primary Owner for every non-deleted Organisation.
  - Composite `(id, org_id)` foreign keys across `projects`, `project_sections`, `project_subsections`, `org_teams`, `project_direct_grants`, and `project_linked_teams` (with `CHECK (level IN ('view', 'edit'))` preventing Team Full Access).
  - Full PostgreSQL backup/restore drill verified via `verifyDatabaseBackupAndRestore` (`pg_dump` -> `psql`).
- **Search, AI Consent, Billing, Calendar RSVP & Scoped Exports (`0006`):**
  - `SearchAiService` + `index_passages` (`tsvector` + GIN) with permission/consent filtering and immediate passage purge upon `source_content_consents` revocation; `OpenAiHttpAdapter` delimiter-guards untrusted context excerpts.
  - `SubscriptionBillingService` + `StripeWebhookAdapter` (`HMAC-SHA256` `timingSafeEqual`, `billing_events` deduplication, `Restricted` transitions, and `14/7/3/1`-day expiry warnings).
  - `ScheduleMeetingsService` generates RFC 5545 iCalendar `REQUEST`/`CANCEL` invites and validates HMAC-signed external RSVP tokens without leaking workspace internals.
  - `ExportLifecycleService` constructs native ZIP/JSON/CSV/Markdown exports (`excludedPhysicalBinaries: true`) with authority revalidation at both prepare and download time (`denied_on_recheck`).

## 3. Versioned Incremental Sync & SEC-OFF-01 / REC-01 Offline Resilience

- **Local Atomic Commit (`LocalDataCoordinator`):** Every local mutation serialises through a single-writer queue and atomically writes encrypted local projections, encrypted draft revisions, and encrypted durable pending ops (`org_shared` or `account_private`).
- **Server Admission (`SyncService`):**
  - Checks `(issuer_account_id, device_id, op_id)` idempotency ledger + canonical SHA-256 digest (`409 TAMPERED_OP_REUSE` on payload mutation).
  - Enforces active membership generation, Organisation lifecycle (`held_restricted`, `held_revoked`), dependency ordering (`DEPENDENCY_NOT_ACCEPTED`), and optimistic `row_revision` conflict preservation.
  - `GET /v1/sync/pull` isolates `org_shared` and `account_private` streams, revalidates Project permissions per row, and turns revoked Project entries into `redaction_directive` tombstones (`payload: null`).
  - `SyncService.compactIdempotencyLedger` + worker `'sync.compact_ledger'` prune committed `sync_operations` entries past 90-day retention.
  - `DesktopSyncClient.pullWithRecovery` recovers from `412 CURSOR_REBOOTSTRAP_REQUIRED` via `GET /v1/sync/bootstrap` while preserving local unsynchronised `pending_local` edits.
- **SEC-OFF-01 / REC-01 Quarantine Recovery:**
  - Bounded 14-day lease capped by verified entitlement, anti-rollback check, and immediate quarantine on expiry/revocation.
  - `recoverPersonalQuarantinedEntry` allows owner recovery of `account_private` drafts while denying self-recovery bypass on `org_shared` quarantined edits (`POST /v1/sync/quarantine/evaluate`).

## 4. Electron Security Boundaries & File Connection Engine

- **Hardened `BrowserWindow`:** `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, `webviewTag: false`, strict CSP, `setWindowOpenHandler` deny, and `will-navigate` trusted-origin enforcement; packaged via `apps/desktop/packaging/electron-builder.yml` & `entitlements.mac.plist`.
- **Preload & IPC Allowlist (`DesktopIpcBroker`):** Renderer invokes only allowlisted `DESKTOP_IPC_CHANNELS` via `window.creativeWorkDesktop`.
- **Encrypted SQLite (`openEncryptedSqliteDatabase`):** Rejects SMB/UNC paths (`assertDeviceLocalSqlitePath`), wraps a random 256-bit per-account DEK via OS `safeStorage` (Windows DPAPI verified in live Electron 45 E2E), uses `libsql` AES-256-CBC page + WAL encryption (encrypting file headers, schema, and indexes) layered with AES-256-GCM AAD envelopes and `PRAGMA secure_delete = ON`.
- **Utility Process Engine (`apps/desktop/utility/`):** Bounded scanning, periodic reconciliation, inode+volume identity comparison (`ambiguous` -> Locate File), copy-verify-delete safe move, and metadata-only default NAS indexing.
