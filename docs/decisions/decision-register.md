# Creative Work OS — Decision & Implementation Gate Register (Phase 00)

This register distinguishes **Locked Requirements**, **Accepted Architecture**, **Proposed Engineering Contracts**, **Conditional Technologies & Engineering Selections**, **Remaining External / Hardware / Commercial Gates**, and **Deferred / Post-MVP Scope**.

---

## 1. Locked Product & UX Requirements (`LOCKED PRODUCT/UX`)

| ID | Decision | Source | Phase 00 Enforcement |
|---|---|---|---|
| `PROD-CORE-01` | Hybrid local-first creative workspace; CW OS owns native product data/metadata, **never** customer physical file binaries | Product §2, §10; UX §29 | Zero binary storage tables in PostgreSQL; 3-layer file engine (`packages/domain/src/file-connection.ts`); exports declare `excludedPhysicalBinaries: true` |
| `PROD-CORE-02` | Start empty; production Organisations have zero demo data or forced onboarding checklists | Product §2, §3A.2, §4.2 | `database/fixtures/test-fixtures.ts` refuses `NODE_ENV=production`; `HomeShell` has zero checklists/counts |
| `PROD-CORE-03` | Single underlying record across views (My Work / Projects / Schedule / Meetings) | Product §§1, 8.4, 17.2 | Unified `projects` table + shared `SyncRecordKind` contracts |
| `PROD-CORE-04` | Private data isolation: Personal Boards, personal AI conversations, private standalone Tasks, personal Reminders remain invisible to Org Admin/Owner | Product §§5.2, 16, 20.2, 21, 22 | `evaluatePrivateRecordAccess`, `account_private` sync stream, personal Search isolation, and owner-only local quarantine recovery (`REC-01`) |
| `PROD-CORE-05` | Org membership != Org role != Project access != Physical storage permission | Product §§3A, 22 | `AuthorizationService` + dual-authority checks (`requiresPhysicalStorageAuthority`) |
| `PROD-ACL-01` | Project access precedence: Org Admin/Owner inherent Full > explicit direct grant (even if lower) > highest live linked Team (View/Edit only) > none; Project Groups grant zero access | Product §§8.2, 22.2 | `evaluateEffectiveProjectAccess` + PostgreSQL `CHECK (level IN ('view','edit'))` on `project_linked_teams` |
| `PROD-OWN-01` | Exactly one active Primary Owner per live Organisation; Primary Owner must transfer before leaving/deleting account | Product §§3A.2, 3A.6 | `organisations_primary_owner_check` & `memberships_primary_owner_check` deferred constraint triggers in `0003` (validated surviving `pg_dump` -> `psql` restore) |
| `PROD-AUTH-01` | One canonical verified Email; independent sign-in methods; **no** automatic same-email linking/merging; Google/Microsoft sign-in never authorises Drive/OneDrive/Mail/Calendar | Product §3A.1 | `accounts.canonical_email` + `auth_identities(issuer, provider_subject)` + `REAUTH_REQUIRED` deliberate link flow + RS256 JWKS verification |
| `PROD-NAV-01` | Locked Global Shell, Home dock, Non-Home persistent nav (`Home · My Work · Projects · Library`), My Work sidebar, Project Shell + separate Dashboard | Product §§3–5, 8.4–8.5; UX §§2–4, 18–21 | Implemented in `@cwos/ui` (`GlobalShellBar`, `HomeShell`, `WorkspaceShell`, `ProjectShell`) |
| `PROD-LIFE-01` | Distinct retention clocks: 30-day Trial, 30-day Native Trash, 30-day Pending Org Deletion, ~90-day Restricted retention; Save != Send; native Trash never deletes physical files | Product §§3A.4–3A.6, 17.4, 24 | `LIFECYCLE_CLOCKS` constants + separate lifecycle states + `14/7/3/1`-day expiry warning outbox scheduler |
| `PROD-MEM-01` | Personal profile ownership (`Name`, `Designation`, `Phone`, `Avatar`) vs Admin-maintained (`Extension`, `Employee ID`); non-editable verified Email in Member Details; non-permanent Former Members; Primary Owner transfer barrier before departure | Product §§3A.2–3A.7, 6.1; UX §35.1 | `evaluateMemberProfileFieldEditAuthority`, `ManageMembersPanel`, `OwnershipGovernance` backend + `organisations_primary_owner_check` |

---

## 2. Accepted Architecture (`ACCEPTED ARCHITECTURE`)

| ID | Decision | Technical Authority | Phase 00–02 Status |
|---|---|---|---|
| `DOWNSTREAM-OFFBOARD-01` | Typed DI integration ports (`TASK_OFFBOARDING_CONTRACT_PORT`, `SCHEDULE_OFFBOARDING_CONTRACT_PORT`) for transactional offboarding & Team archive reconciliation prior to full Tasks/Schedule modules | Product §§6.1.2, 6.2; Tech §21.1 | Implemented in `apps/api/src/modules/policy-engine/downstream-contracts.ts` with unbound default adapters in MVP Phase 02 and verified end-to-end with isolated PostgreSQL TX test fixtures (`phase02-people-teams-governance.test.ts`); full Tasks & Schedule domain implementations remain scoped to their respective phases |
| `T-DESK-01` | **Electron** is the selected desktop runtime (comparative Tauri evaluation closed) | Tech §32, §40 | Implemented hardened Electron 45 shell (`apps/desktop`), allowlisted `contextBridge` + IPC broker, `safeStorage` DPAPI integration, utility scanner/ops, `packaging/{electron-builder.yml,entitlements.mac.plist}` with `cwos://` `protocols`, Windows `second-instance` & macOS `open-url` PKCE completion + push sync (verified in live Windows Electron E2E); signed installers & macOS runner/Keychain verification remain external |
| `ARCH-MONO-01` | NestJS modular monolith (`apps/api`) + separate cloud background worker (`apps/worker`) sharing domain & DB contracts | Tech §1.3, §3 | Implemented all 16 module boundaries + `transactional_outbox` worker (`sync.compact_ledger`, billing, AI consent purge handlers) |
| `ARCH-PG-01` | PostgreSQL authoritative cloud store with UUID identities, composite `(id, org_id)` tenant FKs, monotonic `row_revision`, and targeted `audit_events` | Tech §5, §20, §33 | Implemented in `database/migrations/0001`–`0006` + verified `pg_dump` -> `psql` backup/restore preservation (`database/src/backup-restore-check.ts`) |
| `SEC-OFF-01` / `REC-01` | Bounded 14-day offline lease capped by last verified entitlement end; immediate lock/quarantine; lawful recovery split | Tech §32, §36 | Implemented `evaluateOfflineLease`, `LocalDataCoordinator`, `recoverPersonalQuarantinedEntry` (`account_private` owner-recoverable vs `org_shared` locked), and `POST /v1/sync/quarantine/evaluate` |
| `SYNC-01` | Versioned incremental sync with dependency ordering, conflict preservation, cursor rebootstrap recovery & ledger compaction | Tech §35 | Implemented `DesktopSyncClient.pullWithRecovery` (`412` rebootstrap without dropping pending local ops), 90-day `compactIdempotencyLedger` + worker job, and adversarial replay test suite |
| `FILE-NAS-01` | Shared registered NAS source, independent per-device mappings, no mandatory gateway, no credential proxy | Tech §32, §37 | Implemented `DeviceSourceMapping`, `MainSourceRegistry`, utility scanner/identity/ops harness |
| `AI-DATA-01` | Hybrid AI: NAS metadata-only by default; explicit consent required for cloud source-content indexing/model processing; prompt-injection delimiter boundary | Tech §32, §37.3 | Implemented `source_content_consents` (default off, immediate `index_passages` purge on revoke), `<untrusted_source_excerpt>` delimiting, and `OpenAiHttpAdapter` (`OPENAI_API_KEY` env-gated) |
| `SEARCH-01` | PostgreSQL structured SQL + `tsvector` GIN full-text search filtered strictly by Policy Engine | Tech §16 | Implemented `index_passages` GIN FTS + `GET /v1/search` (`account_private` + Project grant + AI consent filtering); `pgvector` remains deferred pending relevance evidence |
| `EXP-01` | Scoped ZIP/JSON/CSV/Markdown native export without physical binaries, re-authorized at both prepare & download time | Product §25; Tech §18 | Implemented `ExportLifecycleService` + PKZIP builder (`prepare` + `download` authority recheck setting `denied_on_recheck` on revocation) |
| `CAL-RSVP-01` | Standards RFC 5545 iCalendar `REQUEST`/`CANCEL` generation + signed external RSVP callback | Product §17; Tech §25 | Implemented `buildIcalendarInvite` + `POST /v1/schedule/rsvp/{tokens,respond}` with HMAC-SHA256 verification and zero workspace leakage |
| `MOBILE-01` | Responsive mobile web (IndexedDB) + installed React/Capacitor mobile app using native SQLite | Tech §32, §14 | Implemented IndexedDB persistence probe (`apps/web`), Capacitor config, `CapacitorSqliteStore`, and `MobileAuthCoordinator` (`apps/mobile/src/`) verified against real disk SQLite & `cwos://auth/callback` (`mobile-auth-sqlite.test.ts`); physical iOS/Android hardware runs remain external |
| `PROD-BILL-50` | Self-service pricing covers 21–50 active Members; Contact us begins at 51+ | Tech §19, §32 | Implemented `evaluateCommercialSeatBand` + Stripe webhook HMAC handler (`BILL-01`); authoritative Product §3A.4 wording revision still required |

---

## 3. Conditional Technologies & Library Selections (`PROPOSED CONTRACT` / `VERIFIED SELECTION`)

| Decision / Gate | Phase 00 Selection | Rationale | Verification / Residual External Boundary |
|---|---|---|---|
| `DB-LIB-01` (ORM / Query layer) | Direct `pg` (`node-postgres`) + explicit versioned `.sql` migrations (`database/migrations/0001`–`0006`) | Preserves exact control over `DEFERRABLE INITIALLY DEFERRED` Primary Owner constraint triggers, composite tenant FKs, GIN FTS indexes, and `FOR UPDATE` locking | Tested directly against PostgreSQL 18 including `pg_dump` -> `psql` backup/restore |
| `T-DESK-01` / `OPS-01` (Encrypted Local SQLite) | `libsql` (`^0.5.29` prebuilt N-API AES-256-CBC page + WAL encryption) + `node:crypto` AES-256-GCM AEAD field envelopes wrapped by OS `safeStorage` 256-bit DEK | Encrypts database headers, schema/table names, B-trees, and WAL frames at rest without requiring local C++ build tools (`vcvars64.bat` absent on VS18 BuildTools); fails closed if `safeStorage` is unavailable | Verified on Windows Node + Electron 45 main process with live Windows DPAPI `safeStorage`; macOS CI verification pending macOS runner execution |
| `AUTH-01` (Identity Provider) | **Auth0** RS256 JWKS (`Auth0JwksTokenVerifier`) + `Auth0IdentityAdapter` (`JwksKeyResolver` + Management API `/api/v2/users/:id` + M2M `client_credentials`) | Verifies strict `RS256` signature via `node:crypto`, enforces `iss`/`aud`/`exp`/`nbf`, rejects `alg: none`, verifies live Management API ownership, and requires deliberate credential linking (`auth_identities`) | Verified end-to-end against live local HTTP RSA-2048 OIDC + Management API server (`phase01-auth0-adapter.test.ts`, Windows `desktop.electron.spec.ts`); external SaaS Auth0 tenant credentials & Google/Microsoft OAuth app secrets remain an environment setup step |
| `BILL-01` (Billing Provider) | **Stripe** webhook HMAC (`StripeWebhookAdapter`, `SubscriptionBillingService`) | Separates Stripe payment events from CW OS PostgreSQL seat counts & `Trial -> Active -> Restricted` lifecycle | Verified HMAC-SHA256 `t=...,v1=...` `timingSafeEqual`, event deduplication, Restricted transitions, and `14/7/3/1` warnings; live Stripe merchant account, SKUs & pricing figures remain commercial prerequisites |
| `AI-DATA-01` (AI Provider) | **OpenAI API** HTTP boundary (`OpenAiHttpAdapter`) | Replaceable adapter enforcing source-content consent & `<untrusted_source_excerpt>` delimiting | Structural/permission/consent tests pass; live external LLM quality benchmark & signed DPA require `OPENAI_API_KEY` + commercial approval |
| `EMAIL-VENDOR-01` (Transactional Email) | **OPEN / REPLACEABLE** (`TransactionalEmailAdapterPort` + runtime `smtp`, `postmark`, `resend` transports in `apps/worker/src/email-adapters.ts`) | Avoids premature paid vendor lock-in while providing ready RFC 5321/5322 SMTP (TLS/STARTTLS/AUTH PLAIN) and REST HTTP adapters; defaults fail-closed when `EMAIL_PROVIDER=disabled` | Verified end-to-end against real TCP RFC 5321 SMTP capture server & HTTP Postmark/Resend capture servers (`worker-outbox.test.ts`); commercial vendor account + verified SPF/DKIM/DMARC DNS remain ops prerequisites |
| `OPS-QUEUE-01` (Background Queue) | PostgreSQL `transactional_outbox` + `apps/worker` (`FOR UPDATE SKIP LOCKED`) | Atomic commit with domain mutations without premature broker infrastructure | Verified across sync compaction, AI consent purge, and billing warning jobs |

---

## 4. Remaining Prerequisites External to Codebase

These items cannot be completed solely through local code or local Windows testing because they require external hardware devices, external SaaS accounts/secrets, or product-owner spec revisions:

1. **Authoritative Document Revision (`PROD-BILL-50`):** Reconcile `Creative-Work-OS-Product-Spec-2026-11-17-v5` §3A.4 wording (currently not silently mutated per authority hierarchy).
2. **External Platform Hardware Qualification (`T-DESK-01`, `FILE-NAS-01`, `MOBILE-01`):**
   - **macOS Hardware & Notarization (`T-DESK-01` / `FILE-NAS-01`):** Execute `.github/workflows/ci.yml` on `macos-latest`, sign/notarize with Apple Developer ID using `apps/desktop/packaging/electron-builder.yml` + `entitlements.mac.plist`, verify macOS Keychain `safeStorage`, `open-url` `cwos://` activation on packaged `.app`, and SMB bookmark stability (Windows single-instance `cwos://auth/callback` and DPAPI `safeStorage` are already live-verified in E2E).
   - **Windows Code Signing (`T-DESK-01`):** Sign NSIS installer and verify auto-updater rollback with real code-signing certificate.
   - **Physical NAS Concurrency (`FILE-NAS-01`):** Multi-desktop simultaneous file modification and large studio tree stress testing across real Windows UNC + macOS SMB shares.
   - **Mobile Device Hardware Runs (`MOBILE-01`):** Physical iOS and Android Capacitor SQLite background/suspension persistence tests and real Safari IndexedDB quota testing (runtime `CapacitorSqliteStore` & `MobileAuthCoordinator` `cwos://` PKCE logic are verified against on-disk SQLite in `mobile-auth-sqlite.test.ts`).
3. **External Vendor Accounts & Commercial Decisions (`AUTH-01`, `BILL-01`, `AI-DATA-01`, `CAL-RSVP-01`, `EMAIL-VENDOR-01`, `OPS-01`):**
   - Supply live Auth0 tenant domain/client/Google & Microsoft OAuth secrets, Stripe merchant SKUs/tax/pricing, OpenAI API key & zero-retention DPA, transactional email vendor account/SMTP relay + SPF/DKIM/DMARC DNS records + live Gmail/Outlook calendar delivery test, and Google Cloud Run + Cloud SQL production provisioning with defined RTO/RPO SLA targets (API Auth0 OIDC/Management & worker SMTP/Postmark/Resend adapters are all runtime-wired and loopback-tested).

---

## 5. Deferred / Post-MVP Functionality (`POST-MVP / DEFERRED`)

- **Email workspace / capture:** No Home Email, Project Email, Gmail/Outlook inbox sync, or message import (Product §19, §28).
- **Historical AI intelligence:** Catch Me Up, What Changed?, advanced Prepare Me for This Meeting, predictive risk scores, and autonomous shared edits (Product §21.3, §28).
- **Multiple simultaneous active Organisations & Org switching:** Single active Organisation per account in MVP (Product §3A.1, §28).
- **Project Boards, Board List view, infinite canvas, Board sharing:** Personal Stacked/Grid Boards only in MVP (Product §5.2, §28).
- **AEC document-control schemas, CAD/BIM geometry viewers, full two-way external calendar sync, chat/DMs, client portal, time tracking, subtasks/checklists, Reminder Snooze, Project Notification Mute, global Activity Feed, and hosted physical file backups** (Product §28).
