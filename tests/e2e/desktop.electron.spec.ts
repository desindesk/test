import { _electron as electron, expect, test } from '@playwright/test';
import { type ChildProcess, spawn } from 'node:child_process';
import type * as nodeFs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import type * as nodeModule from 'node:module';
import { createRequire } from 'node:module';
import os from 'node:os';
import type * as nodePath from 'node:path';
import path from 'node:path';
import type * as desktopLocalData from '@cwos/desktop/local-data';

const desktopRequire = createRequire(path.resolve(process.cwd(), 'apps/desktop/package.json'));
const electronExecutablePath = desktopRequire('electron') as string;

test('launches hardened Electron desktop shell with sandboxed renderer and allowlisted preload bridge', async () => {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'cwos-electron-e2e-'));
  const desktopDir = path.resolve(process.cwd(), 'apps/desktop');

  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k !== 'ELECTRON_RUN_AS_NODE' && v !== undefined) {
      cleanEnv[k] = v;
    }
  }

  const electronApp = await electron.launch({
    executablePath: electronExecutablePath,
    cwd: desktopDir,
    args: ['dist/main/index.cjs'],
    env: {
      ...cleanEnv,
      CWOS_DESKTOP_USER_DATA_DIR: userDataDir,
      CWOS_HEADLESS_TEST: '1',
    },
  });

  try {
    const win = await electronApp.firstWindow();
    await win.waitForLoadState('domcontentloaded');

    // Verify BrowserWindow hardened production webPreferences & OS safeStorage availability
    const windowSecurityState = await electronApp.evaluate(({ BrowserWindow, safeStorage }) => {
      const bw = BrowserWindow.getAllWindows()[0];
      if (!bw) return null;
      const prefs = bw.webContents.getLastWebPreferences();
      return {
        nodeIntegration: prefs.nodeIntegration,
        contextIsolation: prefs.contextIsolation,
        sandbox: prefs.sandbox,
        webSecurity: prefs.webSecurity,
        webviewTag: prefs.webviewTag,
        safeStorageAvailable: safeStorage.isEncryptionAvailable(),
      };
    });
    expect(windowSecurityState).toMatchObject({
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    });
    expect(typeof windowSecurityState?.safeStorageAvailable).toBe('boolean');

    // Verify sandboxed renderer cannot access Node globals, raw ipcRenderer, or open popup windows
    const securityAudit = await win.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const bridge = w.creativeWorkDesktop as Record<string, unknown> | undefined;
      const popupResult = window.open('https://example.com', '_blank');
      return {
        hasRequire: typeof w.require !== 'undefined',
        hasProcess: typeof w.process !== 'undefined',
        hasIpcRenderer: typeof w.ipcRenderer !== 'undefined',
        popupBlocked: popupResult === null,
        bridgeKeys: bridge ? Object.keys(bridge).sort() : [],
      };
    });

    expect(securityAudit.hasRequire).toBe(false);
    expect(securityAudit.hasProcess).toBe(false);
    expect(securityAudit.hasIpcRenderer).toBe(false);
    expect(securityAudit.popupBlocked).toBe(true);
    expect(securityAudit.bridgeKeys).toEqual([
      'acceptInvitation',
      'completePkceCallback',
      'confirmPasswordReset',
      'connectSource',
      'createOrganisation',
      'executeFileAction',
      'getAuthBootstrapState',
      'getLocalSyncStatus',
      'getSessionContext',
      'getSourceStatus',
      'listLocalProjects',
      'observeSource',
      'onAuthStateChanged',
      'openVerifiedSource',
      'peopleCommand',
      'prepareFileAction',
      'previewInvitation',
      'requestPasswordReset',
      'resendVerificationEmail',
      'saveLocalProjectDraft',
      'selectSourceIntent',
      'signInWithEmail',
      'signOut',
      'signUpWithEmail',
      'startPkceLogin',
      'verifyEmailToken',
    ]);

    // Renderer communicates with main over allowlisted IPC to show Phase 01 calm Pre-Home Sign in / Sign up entry
    await expect(
      win.getByRole('heading', { name: 'Creative Work OS Desktop' }),
    ).toBeVisible();
    await expect(win.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(win.getByRole('button', { name: 'Continue with Microsoft' })).toBeVisible();
    await expect(win.getByRole('button', { name: 'Continue with Email' })).toBeVisible();

    // Verify live Electron safeStorage + libsql encrypted SQLite lifecycle inside the real Electron main process
    const localDataCjsPath = path.resolve(desktopDir, 'dist/main/local-data/index.cjs');
    const electronCryptoResult = await electronApp.evaluate(
      async ({ safeStorage }, { modulePath, baseDir }) => {
        const proc = process as unknown as {
          getBuiltinModule: (id: string) => unknown;
        };
        const fs = proc.getBuiltinModule('node:fs') as typeof nodeFs;
        const nodePathMod = proc.getBuiltinModule('node:path') as typeof nodePath;
        const nodeModuleMod = proc.getBuiltinModule('node:module') as typeof nodeModule;
        const loader = nodeModuleMod.createRequire(modulePath);
        const mod = loader(modulePath) as typeof desktopLocalData;
        const available = safeStorage.isEncryptionAvailable();
        const provider = new mod.ElectronSafeStorageKeyProvider(baseDir, safeStorage);
        const coordinator = new mod.LocalDataCoordinator(baseDir, provider);

        if (!available) {
          let blockedCode: string | null = null;
          try {
            await coordinator.unlockForAccount({
              accountId: 'acc-e2e',
              orgId: 'org-e2e',
              membershipId: 'mem-e2e',
              activationGeneration: 1,
              deviceId: 'dev-e2e',
            });
          } catch (err) {
            blockedCode = (err as { code?: string }).code ?? 'UNKNOWN';
          }
          return { safeStorageAvailable: false, blockedCode };
        }

        await coordinator.unlockForAccount({
          accountId: 'acc-e2e',
          orgId: 'org-e2e',
          membershipId: 'mem-e2e',
          activationGeneration: 1,
          deviceId: 'dev-e2e',
        });
        await coordinator.saveProjectMutationLocally({ name: 'Electron DPAPI Encrypted Studio' });
        await coordinator.savePersonalBoardDraftLocally({ title: 'Electron Private Idea' });
        const dbPath = coordinator.getAccountDatabasePath('acc-e2e');
        coordinator.lockAccountStore('e2e_verify');

        // Also confirm re-unlock succeeds via safeStorage-unwrapped DEK
        await coordinator.unlockForAccount({
          accountId: 'acc-e2e',
          orgId: 'org-e2e',
          membershipId: 'mem-e2e',
          activationGeneration: 1,
          deviceId: 'dev-e2e',
        });
        const reloadedProjects = coordinator.listLocalProjects().map((p) => p.name);
        coordinator.lockAccountStore('e2e_done');

        const rawBytes = fs.readFileSync(dbPath);
        const sealedPath = nodePathMod.join(baseDir, 'accounts', 'acc-e2e', 'dek.sealed');
        const sealedExists = fs.existsSync(sealedPath);

        return {
          safeStorageAvailable: true,
          sealedExists,
          reloadedProjects,
          sqliteHeaderLeak: rawBytes.subarray(0, 15).toString('utf8') === 'SQLite format 3',
          plaintextLeak:
            rawBytes.toString('utf8').includes('Electron DPAPI Encrypted Studio') ||
            rawBytes.toString('utf8').includes('local_projects'),
        };
      },
      { modulePath: localDataCjsPath, baseDir: userDataDir },
    );

    if (process.platform === 'win32') {
      expect(electronCryptoResult.safeStorageAvailable).toBe(true);
    }

    if (electronCryptoResult.safeStorageAvailable) {
      expect(electronCryptoResult.sealedExists).toBe(true);
      expect(electronCryptoResult.reloadedProjects).toContain('Electron DPAPI Encrypted Studio');
      expect(electronCryptoResult.sqliteHeaderLeak).toBe(false);
      expect(electronCryptoResult.plaintextLeak).toBe(false);
    } else {
      expect(electronCryptoResult.blockedCode).toBe('ENCRYPTION_BACKEND_UNAVAILABLE');
    }
  } finally {
    await electronApp.close();
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('completes Google PKCE flow via Windows/OS second-instance cwos:// callback, updates renderer UI via push event, and creates Organisation', async () => {
  test.setTimeout(90_000);
  const serverScript = path.resolve(process.cwd(), 'tests/helpers/phase01-oidc-e2e-server.mjs');
  let apiProc: ChildProcess | null = null;
  const started = await new Promise<{
    apiBaseUrl: string;
    oidcBaseUrl: string;
    controlBaseUrl: string;
    clientId: string;
    audience: string;
    domain: string;
  }>((resolve, reject) => {
    const child = spawn(process.execPath, [serverScript], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    apiProc = child;
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out starting OIDC E2E server: ${stderrBuf}`));
    }, 45_000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      for (const line of stdoutBuf.split(/\r?\n/)) {
        if (line.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(line.trim()) as { ready?: boolean };
            if (parsed.ready) {
              clearTimeout(timer);
              resolve(parsed as never);
              return;
            }
          } catch {
            // Partial JSON line
          }
        }
      }
    });
    child.stderr.on('data', (c: Buffer) => {
      stderrBuf += c.toString('utf8');
    });
    child.on('exit', (code) => {
      if (code !== 0) {
        clearTimeout(timer);
        reject(new Error(`OIDC E2E server exited ${code}: ${stderrBuf}`));
      }
    });
  });

  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'cwos-electron-cwos-uri-'));
  const desktopDir = path.resolve(process.cwd(), 'apps/desktop');
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k !== 'ELECTRON_RUN_AS_NODE' && v !== undefined) {
      cleanEnv[k] = v;
    }
  }

  const electronEnv = {
    ...cleanEnv,
    NODE_ENV: 'test',
    CWOS_DESKTOP_USER_DATA_DIR: userDataDir,
    CWOS_HEADLESS_TEST: '1',
    CWOS_API_BASE_URL: started.apiBaseUrl,
    AUTH0_DOMAIN: started.domain,
    AUTH0_ISSUER_BASE_URL: started.oidcBaseUrl,
    AUTH0_CLIENT_ID: started.clientId,
    AUTH0_AUDIENCE: started.audience,
  };

  const macCiKeychainArgs =
    process.platform === 'darwin' && process.env.CI ? ['--use-mock-keychain'] : [];

  const electronApp = await electron.launch({
    executablePath: electronExecutablePath,
    cwd: desktopDir,
    args: ['dist/main/index.cjs', ...macCiKeychainArgs],
    env: electronEnv,
  });

  try {
    const win = await electronApp.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    await expect(win.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

    // Intercept OS system browser launch inside main process to capture exact PKCE authorizeUrl without spawning Chrome
    await electronApp.evaluate(({ shell }) => {
      const globalRec = globalThis as unknown as { __cwosCapturedUrls?: string[] };
      globalRec.__cwosCapturedUrls = [];
      shell.openExternal = async (targetUrl: string) => {
        globalRec.__cwosCapturedUrls!.push(targetUrl);
      };
    });

    await win.getByRole('button', { name: 'Continue with Google' }).click();

    await expect
      .poll(async () => {
        return electronApp.evaluate(() => {
          const urls = (globalThis as unknown as { __cwosCapturedUrls?: string[] }).__cwosCapturedUrls;
          return urls?.length ?? 0;
        });
      })
      .toBe(1);

    const authorizeUrlStr = await electronApp.evaluate(() => {
      return (globalThis as unknown as { __cwosCapturedUrls?: string[] }).__cwosCapturedUrls![0]!;
    });
    const authorizeUrl = new URL(authorizeUrlStr);
    const state = authorizeUrl.searchParams.get('state')!;
    const nonce = authorizeUrl.searchParams.get('nonce')!;
    const codeChallenge = authorizeUrl.searchParams.get('code_challenge')!;
    const redirectUri = authorizeUrl.searchParams.get('redirect_uri')!;
    expect(redirectUri).toBe('cwos://auth/callback');

    const issueRes = await fetch(`${started.controlBaseUrl}/issue-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce, codeChallenge, redirectUri }),
    });
    const { code } = (await issueRes.json()) as { code: string };

    // Trigger real OS single-instance cwos:// protocol handoff via a second Electron launch
    const callbackUri = `cwos://auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    const secondExitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        electronExecutablePath,
        ['dist/main/index.cjs', callbackUri, ...macCiKeychainArgs],
        {
          cwd: desktopDir,
          env: electronEnv,
          stdio: 'ignore',
        },
      );
      child.on('error', reject);
      child.on('exit', (exitCode) => resolve(exitCode));
    });
    expect(secondExitCode).toBe(0);

    // Primary Electron window transitions live via push IPC without reloading
    await expect(win.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(win.getByText('Signed in as lead.desktop@studio.example')).toBeVisible();

    // Complete Organisation onboarding straight inside Electron Desktop
    await win.getByRole('button', { name: 'Create Organisation' }).click();
    await win.getByLabel('Organisation name').fill('Electron Protocol Studio');
    await win.getByRole('button', { name: 'Create Organisation' }).click();

    await expect(win.getByTestId('shell-org-identity')).toHaveText('Electron Protocol Studio', {
      timeout: 15_000,
    });

    // Verify Phase 02 People & Teams over Electron allowlisted IPC (zero direct fetch/token leaks)
    await win.getByRole('button', { name: 'People' }).click();
    await expect(win.getByTestId('people-heading')).toHaveText('People');
    await expect(win.getByTestId('open-manage-members-btn')).toBeVisible();
    await win.getByRole('tab', { name: 'Teams' }).click();
    await win.getByTestId('new-team-btn').click();
    await win.getByLabel('Team Name').fill('Electron Core Team');
    await win.getByTestId('confirm-create-team-btn').click();
    await expect(win.getByText('Electron Core Team').first()).toBeVisible({ timeout: 10_000 });
    await win.getByRole('button', { name: 'Home' }).click();
    await expect(win.getByTestId('shell-org-identity')).toHaveText('Electron Protocol Studio');
  } finally {
    await electronApp.close();
    const exitWait = apiProc
      ? new Promise<void>((resolve) => {
          if (apiProc!.exitCode !== null) {
            resolve();
            return;
          }
          const t = setTimeout(() => {
            apiProc?.kill();
            resolve();
          }, 5_000);
          apiProc!.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        })
      : Promise.resolve();
    await fetch(`${started.controlBaseUrl}/shutdown`).catch(() => undefined);
    await exitWait;
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
