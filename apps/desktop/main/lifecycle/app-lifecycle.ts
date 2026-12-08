import { BrowserWindow, app, dialog, ipcMain, safeStorage, session, shell } from 'electron';
import path from 'node:path';
import { DESKTOP_AUTH_EVENTS, type DesktopAuthPushEvent } from '@cwos/desktop-contracts';
import {
  buildProductionWebPreferences,
  buildStrictRendererCsp,
  extractCwosProtocolUrl,
  isTrustedRendererUrl,
  parseCwosProtocolAction,
} from './window-security.js';
import { ElectronSafeStorageKeyProvider } from '../auth/key-manager.js';
import { Auth0PkceCoordinator } from '../auth/auth0-pkce.js';
import {
  DesktopAuthCoordinator,
  HttpDesktopAuthTransport,
} from '../auth/desktop-auth-coordinator.js';
import { DesktopIpcBroker } from '../ipc/ipc-broker.js';
import { LocalDataCoordinator } from '../local-data/coordinator.js';
import { FileOperationCoordinator } from '../operations/coordinator.js';
import { MainSourceRegistry } from '../source-registry/registry.js';

export function createDesktopApplication(): void {
  if (process.env.CWOS_DESKTOP_USER_DATA_DIR) {
    app.setPath('userData', path.resolve(process.env.CWOS_DESKTOP_USER_DATA_DIR));
  }

  const singleInstanceLock = app.requestSingleInstanceLock();
  if (!singleInstanceLock) {
    app.exit(0);
    return;
  }

  const userDataDir = process.env.CWOS_DESKTOP_USER_DATA_DIR || app.getPath('userData');
  const rendererHtmlPath = path.resolve(__dirname, '../renderer/index.html');
  const preloadPath = path.resolve(__dirname, '../preload/index.cjs');
  const devServerOrigin = process.env.CWOS_DESKTOP_DEV_URL
    ? new URL(process.env.CWOS_DESKTOP_DEV_URL).origin
    : null;
  const apiBaseUrl = process.env.CWOS_API_BASE_URL || 'http://localhost:4000';

  const keyProvider = new ElectronSafeStorageKeyProvider(userDataDir, safeStorage);
  const localData = new LocalDataCoordinator(userDataDir, keyProvider);
  const sourceRegistry = new MainSourceRegistry();
  const fileOperations = new FileOperationCoordinator(sourceRegistry);
  const pkceCoordinator = new Auth0PkceCoordinator({
    stateFilePath: path.join(userDataDir, 'pkce-pending.sealed'),
    safeStorage,
  });
  const authCoordinator = new DesktopAuthCoordinator({
    userDataDir,
    localData,
    pkce: pkceCoordinator,
    transport: new HttpDesktopAuthTransport(apiBaseUrl),
    safeStorage,
    getOfflineState: () => false,
    openSystemBrowser: async (authorizeUrl) => {
      await shell.openExternal(authorizeUrl);
    },
  });

  const ipcBroker = new DesktopIpcBroker({
    localData,
    sourceRegistry,
    fileOperations,
    authCoordinator,
    trustedOriginOptions: {
      rendererIndexHtmlPath: rendererHtmlPath,
      devServerOrigin,
    },
    promptUserForSourcePath: async (mode) => {
      const res = await dialog.showOpenDialog({
        properties: mode === 'folder' ? ['openDirectory'] : ['openFile'],
      });
      if (res.canceled || res.filePaths.length === 0) {
        return null;
      }
      return res.filePaths[0] ?? null;
    },
    openPathInOs: async (resolvedPath) => shell.openPath(resolvedPath),
    getProjectAccessForCurrentAccount: async () => 'edit',
    getNetworkOfflineState: () => false,
    getOrgDisplayName: () => authCoordinator.getOrgDisplayName(),
  });

  ipcBroker.registerWithIpcMain(ipcMain);

  const createMainWindow = async (): Promise<BrowserWindow> => {
    const allowedOrigins = process.env.CWOS_API_BASE_URL ? [process.env.CWOS_API_BASE_URL] : [];
    const cspHeader = buildStrictRendererCsp(allowedOrigins);

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [cspHeader],
        },
      });
    });

    const win = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 600,
      title: 'Creative Work OS',
      show: process.env.CWOS_HEADLESS_TEST !== '1',
      webPreferences: buildProductionWebPreferences(preloadPath),
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (
        !isTrustedRendererUrl(targetUrl, {
          rendererIndexHtmlPath: rendererHtmlPath,
          devServerOrigin,
        })
      ) {
        event.preventDefault();
      }
    });

    if (process.env.CWOS_DESKTOP_DEV_URL) {
      await win.loadURL(process.env.CWOS_DESKTOP_DEV_URL);
    } else {
      await win.loadFile(rendererHtmlPath);
    }

    return win;
  };

  let mainWindow: BrowserWindow | null = null;
  let pendingProtocolUrl: string | null = extractCwosProtocolUrl(process.argv);

  const pushAuthUpdate = (payload: DesktopAuthPushEvent): void => {
    for (const bw of BrowserWindow.getAllWindows()) {
      if (!bw.isDestroyed()) {
        const url = bw.webContents.getURL();
        if (
          isTrustedRendererUrl(url, {
            rendererIndexHtmlPath: rendererHtmlPath,
            devServerOrigin,
          })
        ) {
          bw.webContents.send(DESKTOP_AUTH_EVENTS.STATE_CHANGED, payload);
        }
      }
    }
  };

  const handleCwosProtocolUrl = async (rawUrl: string): Promise<void> => {
    const action = parseCwosProtocolAction(rawUrl);
    if (action.kind === 'ignored') {
      return;
    }

    try {
      if (action.kind === 'pkce_callback') {
        const bootstrap = await authCoordinator.completePkceCallback({
          callbackUrl: action.callbackUrl,
        });
        pushAuthUpdate({ bootstrap });
        return;
      }
      if (action.kind === 'invitation') {
        const bootstrap = await authCoordinator.setPendingContext({
          invitationToken: action.token,
        });
        pushAuthUpdate({ bootstrap });
        return;
      }
      const bootstrap = await authCoordinator.setPendingContext({
        deepLink: action.deepLink,
      });
      pushAuthUpdate({ bootstrap });
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Unable to complete desktop protocol link.';
      pushAuthUpdate({ errorMessage });
    }
  };

  const focusPrimaryWindow = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    if (process.env.CWOS_HEADLESS_TEST !== '1') {
      mainWindow.focus();
    }
  };

  app.on('open-url', (event, rawUrl) => {
    if (rawUrl.toLowerCase().startsWith('cwos://')) {
      event.preventDefault();
      if (!app.isReady() || !mainWindow) {
        pendingProtocolUrl = rawUrl;
      } else {
        focusPrimaryWindow();
        void handleCwosProtocolUrl(rawUrl);
      }
    }
  });

  app.on('second-instance', (_event, commandLine) => {
    focusPrimaryWindow();
    const protocolUrl = extractCwosProtocolUrl(commandLine);
    if (protocolUrl) {
      void handleCwosProtocolUrl(protocolUrl);
    }
  });

  void app.whenReady().then(async () => {
    if (process.defaultApp && process.argv.length >= 2 && process.argv[1]) {
      app.setAsDefaultProtocolClient('cwos', process.execPath, [path.resolve(process.argv[1])]);
    } else if (!process.defaultApp) {
      app.setAsDefaultProtocolClient('cwos');
    }

    mainWindow = await createMainWindow();
    if (pendingProtocolUrl) {
      const queuedUrl = pendingProtocolUrl;
      pendingProtocolUrl = null;
      await handleCwosProtocolUrl(queuedUrl);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createMainWindow().then((win) => {
          mainWindow = win;
        });
      }
    });
  });

  app.on('window-all-closed', () => {
    localData.lockAccountStore('app_shutdown');
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
