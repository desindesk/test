# Creative Work OS — Phase 02 Architecture & Completion Reference

## 1. Scope & Authoritative Alignment
Implements Phase 02 (**Organisation, People, Members, Teams & Governance**) on top of Phases 00–01 strictly following `Product (§§ 3A.2–3A.7, 6, 8.2, 22–24) → UX (§§ 10.5, 14.1, 35, 36, 39, 44) → Technical (§§ 4, 20, 21, 26, 30, 33–36, 38–39)` without prematurely implementing Projects, Home workspace modules, Organisation Settings, Contacts, Account Profile UI, Tasks UI, Schedule UI, Meetings UI, or full Search/AI modules.

## 2. Database & Domain Extensions
- **`database/migrations/0008_phase02_people_teams_governance.sql`:**
  - `accounts.{avatar_url, profile_revision}` and `memberships.{ended_reason, row_revision, updated_at}`.
  - `team_memberships.removed_at` plus active partial unique index (`team_memberships_active_uniq`).
  - `ownership_governance_requests` (`add_owner`, `transfer_primary_ownership`, `primary_owner_recovery`) with single active pending partial unique indexes per request kind/org.
  - `access_invalidation_events` recording generation-scoped access invalidations (`offboarded`, `left`, `role_changed`, `team_archived`).
  - `notifications` storing consolidated, de-duplicated role notifications (`trigger_key` uniqueness).
- **`packages/domain/src/people-teams.ts`:**
  - `evaluateMemberProfileFieldEditAuthority`: Enforces Email immutability inside Member Details, self-ownership of `displayName`, `designation`, `phone`, and `avatarUrl`, and Admin/Owner authority limited to `extension` and `employeeId` on other active Members.
  - `evaluateOrdinaryRoleTransition`: Restricts Manage Members role changes to `Member <-> Admin` (forbidding Owner changes/promotion and blocking Restricted/Suspended lifecycles).
  - `computeProjectAccessDeltaForTeamChange`: Computes exact before/after project levels obeying `Admin/Owner Full > Direct Grant (even if lower) > Highest Active Linked Team > None`.

## 3. Backend Services, APIs & Integration Contracts
- **People & Teams (`apps/api/src/modules/people-teams/`):**
  - `PeopleService` & `PeopleController` (`/v1/orgs/:orgId/members`, `/members/:membershipId`, `/members/:membershipId/profile`, `/manage/members`, `/former-members`, `/members/:membershipId/role`, `/members/:membershipId/offboard-preview`, `/members/:membershipId/offboard`).
  - `TeamsService` & `TeamsController` (`/v1/orgs/:orgId/teams`, `/v1/teams`, `/teams/:teamId`, `/teams/:teamId/eligible-members`, `/teams/:teamId/impact-preview`, `/teams/:teamId/members/add`, `/teams/:teamId/members/remove`, `/teams/:teamId/archive-preview`, `/teams/:teamId/archive`, `/teams/:teamId/restore`).
  - Concurrent `archiveTeam` vs `addMembersToTeam` and `archiveTeam` vs `upsertLinkedTeamGrant` (`projects-structure.module.ts`) serialize cleanly via `FOR UPDATE` row locks on `org_teams` / `memberships`.
- **Lifecycle, Invitations, Governance & Notifications (`apps/api/src/modules/organisations-governance/`):**
  - `MembershipLifecycleService`: Single-transaction atomic offboarding (`state = 'former'`, `activation_generation + 1`, deactivation of active `team_memberships`, `project_team_members`, and `project_direct_grants`, revocation of `offline_workspace_leases`, active-seat reconciliation, invocation of Task & Schedule contract ports, outbox enqueue, and consolidated 1-per-recipient Admin/Owner notification).
  - `OrganisationsService`: Complete Ownership Governance backend (`/ownership`, `/ownership/add-owner`, `/ownership/transfer-primary/initiate`, `/ownership/requests/:requestId/respond`, `/ownership/step-down`, `/ownership/owners/:membershipId/{demote,remove}`, `/ownership/recovery-requests`, `/leave`) with recent-reauthentication enforcement and Primary Owner leave barrier.
  - `InvitationsService`: Token-free `/v1/orgs/:orgId/invitations` list with outbox delivery state (`queued`, `delivered`, `retrying`, `failed_unconfigured`); Resend/Cancel survive original sender offboarding.
- **Typed Downstream Offboarding Contracts (`apps/api/src/modules/policy-engine/downstream-contracts.ts`):**
  - `TASK_OFFBOARDING_CONTRACT_PORT` (`TaskOffboardingContractPort`) and `SCHEDULE_OFFBOARDING_CONTRACT_PORT` (`ScheduleOffboardingContractPort`) execute inside the same offboarding/team-archive PostgreSQL transaction using unbound default adapters in MVP Phase 02 and verified with isolated test contract fixtures in `tests/integration/phase02-people-teams-governance.test.ts`.
- **Worker Outbox Handlers (`apps/worker/src/worker.ts`):**
  - Registered handlers for `membership.offboarded_cleanup`, `team.impact_reconciliation`, and `ownership.governance_notice`.

## 4. Shared UI, Web & Desktop Offline Caching
- **`packages/ui/src/people/` (`PeopleWorkspaceView`, `ManageMembersPanel`, `TeamsWorkspacePanel`, `types.ts`) & `packages/ui/src/prehome/PostAuthWorkspaceContainer.tsx`:**
  - `People` opens with exactly `Members` and `Teams` tabs plus Admin/Owner-only `Manage Members`.
  - Uses `StructuredForm` (`Edit -> Save / Cancel`) with dirty-switch guard, read-only verified Email explanation, field-level edit enforcement, Team chip navigation, searchable multi-select `+ Add Members`, consolidated `TeamMembershipImpactSummaryDto` confirmation with optional `retainOnProjectIds` retention, and quiet `Leave [Organisation]` flow with Primary Owner transfer barrier.
  - Consumes consolidated notifications in `GlobalShellBar`.
- **Desktop Offline Encryption (`apps/desktop/main/`):**
  - SQLite Migration `v2` (`local_people_cache`) stores synced Member directory, Member Details, and Teams JSON payloads encrypted via `libsql` + AES-256-GCM AEAD keys wrapped by OS `safeStorage`.
  - `DesktopAuthCoordinator.executePeopleCommand` serves cached reads within a valid 14-day `SEC-OFF-01` lease, filters offline search locally, blocks all mutating/admin commands offline, and immediately locks the local store upon `leave_organisation`.
