import { randomUUID } from 'node:crypto';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { DomainError, type ProjectAccessLevel } from '@cwos/domain';
import {
  ALLOWED_DESKTOP_IPC_CHANNELS,
  CompleteDesktopPkceInputSchema,
  ConnectSourceInputSchema,
  DESKTOP_IPC_CHANNELS,
  DesktopAcceptInvitationInputSchema,
  DesktopCreateOrganisationInputSchema,
  DesktopEmailSignInInputSchema,
  DesktopEmailSignUpInputSchema,
  DesktopPeopleCommandSchema,
  DesktopResetPasswordConfirmSchema,
  DesktopTokenInputSchema,
  ExecuteFileActionInputSchema,
  GetSourceStatusInputSchema,
  ObserveSourceInputSchema,
  OpenVerifiedSourceInputSchema,
  PrepareFileActionInputSchema,
  SaveLocalProjectDraftInputSchema,
  SelectSourceIntentInputSchema,
  StartDesktopPkceInputSchema,
  type DesktopSessionContext,
} from '@cwos/desktop-contracts';
import { scanDirectoryBounded } from '../../utility/scanning/scanner.js';
import { isTrustedRendererUrl } from '../lifecycle/window-security.js';
import type { DesktopAuthCoordinator } from '../auth/desktop-auth-coordinator.js';
import type { LocalDataCoordinator } from '../local-data/coordinator.js';
import type { FileOperationCoordinator } from '../operations/coordinator.js';
import type { MainSourceRegistry } from '../source-registry/registry.js';

export interface DesktopIpcDependencies {
  readonly localData: LocalDataCoordinator;
  readonly sourceRegistry: MainSourceRegistry;
  readonly fileOperations: FileOperationCoordinator;
  readonly authCoordinator?: DesktopAuthCoordinator;
  readonly trustedOriginOptions: {
    readonly rendererIndexHtmlPath: string;
    readonly devServerOrigin?: string | null;
  };
  readonly promptUserForSourcePath: (mode: 'folder' | 'files') => Promise<string | null>;
  readonly openPathInOs: (resolvedPath: string) => Promise<string>;
  readonly getProjectAccessForCurrentAccount: (projectId: string) => Promise<ProjectAccessLevel>;
  readonly getNetworkOfflineState: () => boolean;
  readonly getOrgDisplayName: () => string | null;
}

/**
 * Restricted IPC command broker (Prompt §9, Technical Spec §40.1–40.3):
 * - Enforces explicit channel allowlist (rejects unknown/malicious channels).
 * - Validates senderFrame URL against trusted renderer origins.
 * - Validates every input payload via Zod schemas.
 * - Revalidates session/lease/capabilities before executing local or native operations.
 */
export class DesktopIpcBroker {
  constructor(private readonly deps: DesktopIpcDependencies) {}

  public registerWithIpcMain(ipcMain: IpcMain): void {
    for (const channel of ALLOWED_DESKTOP_IPC_CHANNELS) {
      ipcMain.handle(channel, async (event: IpcMainInvokeEvent, rawInput: unknown) => {
        const senderUrl = event.senderFrame?.url ?? '';
        return this.dispatch(channel, rawInput, senderUrl);
      });
    }
  }

  public async dispatch(channel: string, rawInput: unknown, senderUrl: string): Promise<unknown> {
    if (!ALLOWED_DESKTOP_IPC_CHANNELS.has(channel)) {
      throw new DomainError(
        'FORBIDDEN',
        `IPC channel "${channel}" is not in the desktop allowlist.`,
        403,
      );
    }

    if (!isTrustedRendererUrl(senderUrl, this.deps.trustedOriginOptions)) {
      throw new DomainError(
        'FORBIDDEN',
        `Untrusted IPC sender origin rejected: ${senderUrl || 'empty'}`,
        403,
      );
    }

    switch (channel) {
      case DESKTOP_IPC_CHANNELS.GET_SESSION_CONTEXT: {
        const session = this.deps.localData.session;
        if (!session || !this.deps.localData.isUnlocked) {
          const ctx: DesktopSessionContext = {
            authenticated: false,
            accountId: null,
            activeOrgId: null,
            orgDisplayName: null,
            isOffline: this.deps.getNetworkOfflineState(),
            offlineLeaseStatus: 'none',
            localStoreLocked: true,
          };
          return ctx;
        }
        const lease = await this.deps.localData.evaluateCurrentLease();
        const ctx: DesktopSessionContext = {
          authenticated: true,
          accountId: session.accountId,
          activeOrgId: session.orgId,
          orgDisplayName: this.deps.getOrgDisplayName(),
          isOffline: this.deps.getNetworkOfflineState(),
          offlineLeaseStatus:
            lease.status === 'clock_rollback_requires_revalidation' ||
            lease.status === 'generation_mismatch'
              ? 'revoked'
              : lease.status,
          localStoreLocked: lease.locked,
        };
        return ctx;
      }

      case DESKTOP_IPC_CHANNELS.GET_LOCAL_SYNC_STATUS: {
        return this.deps.localData.getLocalSyncStatus();
      }

      case DESKTOP_IPC_CHANNELS.LIST_LOCAL_PROJECTS: {
        const session = this.requireUnlockedSession();
        const lease = await this.deps.localData.evaluateCurrentLease();
        if (lease.locked) {
          throw new DomainError('LEASE_EXPIRED', 'Offline workspace lease locked.', 401);
        }
        void session;
        return this.deps.localData.listLocalProjects();
      }

      case DESKTOP_IPC_CHANNELS.SAVE_LOCAL_PROJECT_DRAFT: {
        this.requireUnlockedSession();
        const lease = await this.deps.localData.evaluateCurrentLease();
        if (lease.locked || lease.status === 'org_restricted') {
          throw new DomainError(
            lease.status === 'org_restricted' ? 'ORG_RESTRICTED' : 'LEASE_EXPIRED',
            'Local write blocked by lease or Restricted mode.',
            403,
          );
        }
        const parsed = this.parseOrThrow(SaveLocalProjectDraftInputSchema, rawInput);
        const res = await this.deps.localData.saveProjectMutationLocally({
          ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
          name: parsed.name,
        });
        return res.project;
      }

      case DESKTOP_IPC_CHANNELS.SELECT_SOURCE_INTENT: {
        const session = this.requireUnlockedSession();
        const parsed = this.parseOrThrow(SelectSourceIntentInputSchema, rawInput);
        const chosenPath = await this.deps.promptUserForSourcePath(parsed.mode);
        if (!chosenPath) {
          return null;
        }
        const cap = await this.deps.sourceRegistry.registerSelectionCapability({
          accountId: session.accountId,
          orgId: session.orgId,
          sectionKind: parsed.sectionKind,
          resolvedPath: chosenPath,
        });
        return {
          selectionId: cap.selectionId,
          displayLabel: cap.displayLabel,
          nodeKind: cap.nodeKind,
          providerKind: cap.providerKind,
          expiresAtIso: new Date(cap.expiresAtMs).toISOString(),
        };
      }

      case DESKTOP_IPC_CHANNELS.CONNECT_SOURCE: {
        const session = this.requireUnlockedSession();
        const parsed = this.parseOrThrow(ConnectSourceInputSchema, rawInput);
        const conn = await this.deps.sourceRegistry.connectSelection({
          selectionId: parsed.selectionId,
          accountId: session.accountId,
          orgId: session.orgId,
          contextId: parsed.contextId,
          sectionKind: parsed.sectionKind,
        });
        await this.deps.localData.recordSourceMapping({
          connectionId: conn.connectionId,
          physicalSourceIdentityId: conn.physicalSourceIdentityId,
          providerKind: conn.providerKind,
          sectionKind: conn.sectionKind,
          localPath: conn.resolvedPath,
          volumeFingerprint: `${conn.evidence.dev}:${conn.evidence.ino}`,
        });
        return {
          connectionId: conn.connectionId,
          physicalSourceIdentityId: conn.physicalSourceIdentityId,
          providerKind: conn.providerKind,
          availability: conn.availability,
        };
      }

      case DESKTOP_IPC_CHANNELS.GET_SOURCE_STATUS: {
        const session = this.requireUnlockedSession();
        const parsed = this.parseOrThrow(GetSourceStatusInputSchema, rawInput);
        const conn = this.deps.sourceRegistry.getConnectionForAccount(
          parsed.connectionId,
          session.accountId,
        );
        const availability = await this.deps.sourceRegistry.verifyCurrentAvailability(
          parsed.connectionId,
          session.accountId,
        );
        return {
          connectionId: conn.connectionId,
          availability,
          lastVerifiedAtIso: conn.lastVerifiedAtIso,
          entryCount: null,
          stale: availability !== 'connected',
        };
      }

      case DESKTOP_IPC_CHANNELS.OBSERVE_SOURCE: {
        const session = this.requireUnlockedSession();
        const parsed = this.parseOrThrow(ObserveSourceInputSchema, rawInput);
        const conn = this.deps.sourceRegistry.getConnectionForAccount(
          parsed.connectionId,
          session.accountId,
        );
        const scan = await scanDirectoryBounded({ rootPath: conn.resolvedPath });
        return {
          scanJobId: randomUUID(),
          connectionId: conn.connectionId,
          status: scan.status,
          discoveredFiles: scan.fileCount,
          discoveredFolders: scan.folderCount,
          checkpoint: scan.checkpoint,
          errorCode: scan.errorCode,
        };
      }

      case DESKTOP_IPC_CHANNELS.OPEN_VERIFIED_SOURCE: {
        const session = this.requireUnlockedSession();
        const lease = await this.deps.localData.evaluateCurrentLease();
        if (lease.locked) {
          throw new DomainError('LEASE_EXPIRED', 'Workspace lease locked.', 401);
        }
        const parsed = this.parseOrThrow(OpenVerifiedSourceInputSchema, rawInput);
        const conn = this.deps.sourceRegistry.getBySourceIdentity(
          parsed.sourceIdentityId,
          session.accountId,
        );
        const access = await this.deps.getProjectAccessForCurrentAccount(parsed.contextId);
        if (!access) {
          throw new DomainError('FORBIDDEN', 'No Project permission for source context.', 403);
        }
        const availability = await this.deps.sourceRegistry.verifyCurrentAvailability(
          conn.connectionId,
          session.accountId,
        );
        if (availability !== 'connected') {
          return { opened: false, reason: availability };
        }
        const osError = await this.deps.openPathInOs(conn.resolvedPath);
        return {
          opened: osError === '',
          reason: osError === '' ? 'OPENED' : osError,
        };
      }

      case DESKTOP_IPC_CHANNELS.PREPARE_FILE_ACTION: {
        const session = this.requireUnlockedSession();
        const lease = await this.deps.localData.evaluateCurrentLease();
        if (lease.locked) {
          throw new DomainError('LEASE_EXPIRED', 'Workspace lease locked.', 401);
        }
        const parsed = this.parseOrThrow(PrepareFileActionInputSchema, rawInput);
        const conn = this.deps.sourceRegistry.getBySourceIdentity(
          parsed.sourceIdentityId,
          session.accountId,
        );
        const access = await this.deps.getProjectAccessForCurrentAccount(conn.contextId);
        return this.deps.fileOperations.prepare({
          accountId: session.accountId,
          projectAccessLevel: access,
          isOrgRestricted: lease.status === 'org_restricted',
          input: parsed,
        });
      }

      case DESKTOP_IPC_CHANNELS.EXECUTE_FILE_ACTION: {
        const session = this.requireUnlockedSession();
        const parsed = this.parseOrThrow(ExecuteFileActionInputSchema, rawInput);
        return this.deps.fileOperations.execute({
          accountId: session.accountId,
          resolveProjectAccess: (contextId) => this.deps.getProjectAccessForCurrentAccount(contextId),
          input: parsed,
        });
      }

      case DESKTOP_IPC_CHANNELS.AUTH_GET_BOOTSTRAP_STATE: {
        return this.requireAuthCoordinator().getAuthBootstrapState();
      }

      case DESKTOP_IPC_CHANNELS.AUTH_START_PKCE_LOGIN: {
        const parsed = this.parseOrThrow(StartDesktopPkceInputSchema, rawInput);
        return this.requireAuthCoordinator().startPkceLogin(parsed);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_COMPLETE_PKCE_CALLBACK: {
        const parsed = this.parseOrThrow(CompleteDesktopPkceInputSchema, rawInput);
        return this.requireAuthCoordinator().completePkceCallback(parsed);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_SIGN_IN_EMAIL: {
        const parsed = this.parseOrThrow(DesktopEmailSignInInputSchema, rawInput);
        return this.requireAuthCoordinator().signInWithEmail(parsed);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_SIGN_UP_EMAIL: {
        const parsed = this.parseOrThrow(DesktopEmailSignUpInputSchema, rawInput);
        return this.requireAuthCoordinator().signUpWithEmail(parsed);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_RESEND_VERIFICATION: {
        const email =
          rawInput && typeof rawInput === 'object' && typeof (rawInput as { email?: unknown }).email === 'string'
            ? (rawInput as { email: string }).email
            : undefined;
        return this.requireAuthCoordinator().resendVerificationEmail(email);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_VERIFY_EMAIL: {
        const parsed = this.parseOrThrow(DesktopTokenInputSchema, rawInput);
        return this.requireAuthCoordinator().verifyEmailToken(parsed.token);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_REQUEST_PASSWORD_RESET: {
        const parsed = this.parseOrThrow(DesktopTokenInputSchema, rawInput);
        return this.requireAuthCoordinator().requestPasswordReset(parsed.token);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_CONFIRM_PASSWORD_RESET: {
        const parsed = this.parseOrThrow(DesktopResetPasswordConfirmSchema, rawInput);
        return this.requireAuthCoordinator().confirmPasswordReset(parsed.token, parsed.newPassword);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_CREATE_ORGANISATION: {
        const parsed = this.parseOrThrow(DesktopCreateOrganisationInputSchema, rawInput);
        return this.requireAuthCoordinator().createOrganisation(parsed);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_PREVIEW_INVITATION: {
        const parsed = this.parseOrThrow(DesktopTokenInputSchema, rawInput);
        return this.requireAuthCoordinator().previewInvitation(parsed.token);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_ACCEPT_INVITATION: {
        const parsed = this.parseOrThrow(DesktopAcceptInvitationInputSchema, rawInput);
        return this.requireAuthCoordinator().acceptInvitation(parsed);
      }

      case DESKTOP_IPC_CHANNELS.AUTH_SIGN_OUT: {
        return this.requireAuthCoordinator().signOut();
      }

      case DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND: {
        const parsed = this.parseOrThrow(DesktopPeopleCommandSchema, rawInput);
        return this.requireAuthCoordinator().executePeopleCommand(parsed);
      }

      default:
        throw new DomainError('FORBIDDEN', 'Unknown IPC channel.', 403);
    }
  }

  private requireAuthCoordinator(): DesktopAuthCoordinator {
    if (!this.deps.authCoordinator) {
      throw new DomainError(
        'TRANSIENT_UNAVAILABLE',
        'Desktop auth coordinator is not registered.',
        503,
      );
    }
    return this.deps.authCoordinator;
  }

  private requireUnlockedSession() {
    const session = this.deps.localData.session;
    if (!session || !this.deps.localData.isUnlocked) {
      throw new DomainError('UNAUTHENTICATED', 'Local desktop session is locked.', 401);
    }
    return session;
  }

  private parseOrThrow<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, raw: unknown): T {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new DomainError('VALIDATION_ERROR', 'IPC payload failed schema validation.', 400);
    }
    return parsed.data;
  }
}
