import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  DESKTOP_AUTH_EVENTS,
  DESKTOP_IPC_CHANNELS,
  type CompleteDesktopPkceInput,
  type ConnectSourceInput,
  type CreativeWorkDesktop,
  type DesktopAcceptInvitationInput,
  type DesktopAuthPushEvent,
  type DesktopCreateOrganisationInput,
  type DesktopEmailSignInInput,
  type DesktopEmailSignUpInput,
  type DesktopPeopleCommandInput,
  type DesktopResetPasswordConfirmInput,
  type DesktopTokenInput,
  type ExecuteFileActionInput,
  type GetSourceStatusInput,
  type ObserveSourceInput,
  type OpenVerifiedSourceInput,
  type PrepareFileActionInput,
  type SaveLocalProjectDraftInput,
  type SelectSourceIntentInput,
  type StartDesktopPkceInput,
} from '@cwos/desktop-contracts';

/**
 * Restricted Electron preload bridge (Technical Spec §40.1–40.3).
 * Exposes ONLY narrow typed commands under window.creativeWorkDesktop.
 * NEVER exposes ipcRenderer, generic invoke(), raw filesystem paths, credentials, tokens, or secrets.
 */
const desktopApi: CreativeWorkDesktop = Object.freeze({
  getSessionContext: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.GET_SESSION_CONTEXT),
  getLocalSyncStatus: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.GET_LOCAL_SYNC_STATUS),
  selectSourceIntent: (input: SelectSourceIntentInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.SELECT_SOURCE_INTENT, input),
  connectSource: (input: ConnectSourceInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.CONNECT_SOURCE, input),
  getSourceStatus: (input: GetSourceStatusInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.GET_SOURCE_STATUS, input),
  observeSource: (input: ObserveSourceInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.OBSERVE_SOURCE, input),
  openVerifiedSource: (input: OpenVerifiedSourceInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.OPEN_VERIFIED_SOURCE, input),
  prepareFileAction: (input: PrepareFileActionInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.PREPARE_FILE_ACTION, input),
  executeFileAction: (input: ExecuteFileActionInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.EXECUTE_FILE_ACTION, input),
  listLocalProjects: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.LIST_LOCAL_PROJECTS),
  saveLocalProjectDraft: (input: SaveLocalProjectDraftInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.SAVE_LOCAL_PROJECT_DRAFT, input),
  getAuthBootstrapState: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_GET_BOOTSTRAP_STATE),
  startPkceLogin: (input: StartDesktopPkceInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_START_PKCE_LOGIN, input),
  completePkceCallback: (input: CompleteDesktopPkceInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_COMPLETE_PKCE_CALLBACK, input),
  signInWithEmail: (input: DesktopEmailSignInInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_SIGN_IN_EMAIL, input),
  signUpWithEmail: (input: DesktopEmailSignUpInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_SIGN_UP_EMAIL, input),
  resendVerificationEmail: (email?: string) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_RESEND_VERIFICATION, email ? { email } : {}),
  verifyEmailToken: (input: DesktopTokenInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_VERIFY_EMAIL, input),
  requestPasswordReset: (email: string) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_REQUEST_PASSWORD_RESET, { token: email }),
  confirmPasswordReset: (input: DesktopResetPasswordConfirmInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_CONFIRM_PASSWORD_RESET, input),
  createOrganisation: (input: DesktopCreateOrganisationInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_CREATE_ORGANISATION, input),
  previewInvitation: (token: string) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_PREVIEW_INVITATION, { token }),
  acceptInvitation: (input: DesktopAcceptInvitationInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_ACCEPT_INVITATION, input),
  signOut: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.AUTH_SIGN_OUT),
  onAuthStateChanged: (listener: (event: DesktopAuthPushEvent) => void) => {
    const wrapped = (_ipcEvent: IpcRendererEvent, payload: DesktopAuthPushEvent) => {
      listener(payload);
    };
    ipcRenderer.on(DESKTOP_AUTH_EVENTS.STATE_CHANGED, wrapped);
    return () => {
      ipcRenderer.removeListener(DESKTOP_AUTH_EVENTS.STATE_CHANGED, wrapped);
    };
  },
  peopleCommand: (input: DesktopPeopleCommandInput) =>
    ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.PEOPLE_COMMAND, input),
});

contextBridge.exposeInMainWorld('creativeWorkDesktop', desktopApi);
