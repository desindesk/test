import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';

v8.setFlagsFromString('--expose_gc');
const triggerGc = vm.runInNewContext('gc') as () => void;
import { DESKTOP_IPC_CHANNELS } from '@cwos/desktop-contracts';
import { DesktopIpcBroker, buildProductionWebPreferences } from '@cwos/desktop/ipc';
import {
  buildProductionWebPreferences as buildWebPrefs,
  buildStrictRendererCsp,
  extractCwosProtocolUrl,
  parseCwosProtocolAction,
} from '@cwos/desktop/lifecycle';
import { LocalDataCoordinator, TestOnlyInMemoryKeyProvider } from '@cwos/desktop/local-data';
import { FileOperationCoordinator } from '../../apps/desktop/main/operations/coordinator.js';
import { MainSourceRegistry } from '../../apps/desktop/main/source-registry/registry.js';

void buildProductionWebPreferences;

describe('Electron IPC Allowlist & Malicious Renderer Hardening (T-DESK-01)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        triggerGc();
        await new Promise((resolve) => setImmediate(resolve));
        try {
          rmSync(d, { recursive: true, force: true });
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if ((code === 'EPERM' || code === 'EBUSY') && attempt < 9) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            continue;
          }
          throw err;
        }
      }
    }
  });

  it('enforces mandatory BrowserWindow sandbox/isolation settings and strict CSP', () => {
    const prefs = buildWebPrefs('/app/dist/preload/index.cjs');
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.sandbox).toBe(true);
    expect(prefs.webSecurity).toBe(true);
    expect(prefs.allowRunningInsecureContent).toBe(false);
    expect(prefs.webviewTag).toBe(false);

    const csp = buildStrictRendererCsp(['https://api.creativeworkos.local']);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('unsafe-eval');
  });

  it('rejects unknown/malicious IPC channels, untrusted origins, and forged path inputs', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cwos-ipc-test-'));
    tempDirs.push(dir);

    const localData = new LocalDataCoordinator(dir, new TestOnlyInMemoryKeyProvider(false));
    await localData.unlockForAccount({
      accountId: '11111111-1111-4111-8111-111111111111',
      orgId: '22222222-2222-4222-8222-222222222222',
      membershipId: '33333333-3333-4333-8333-333333333333',
      activationGeneration: 1,
      deviceId: '44444444-4444-4444-8444-444444444444',
    });

    const sourceRegistry = new MainSourceRegistry();
    const fileOperations = new FileOperationCoordinator(sourceRegistry);
    const trustedOrigin = 'http://localhost:5173';

    const broker = new DesktopIpcBroker({
      localData,
      sourceRegistry,
      fileOperations,
      trustedOriginOptions: {
        rendererIndexHtmlPath: path.join(dir, 'renderer/index.html'),
        devServerOrigin: trustedOrigin,
      },
      promptUserForSourcePath: async () => dir,
      openPathInOs: async () => '',
      getProjectAccessForCurrentAccount: async () => 'view',
      getNetworkOfflineState: () => false,
      getOrgDisplayName: () => 'Test Studio',
    });

    // 1. Unknown/malicious IPC channel blocked
    await expect(
      broker.dispatch('shell:exec', { cmd: 'calc.exe' }, `${trustedOrigin}/index.html`),
    ).rejects.toThrow(/not in the desktop allowlist/i);

    // 2. Untrusted remote origin blocked even on allowlisted channel
    await expect(
      broker.dispatch(DESKTOP_IPC_CHANNELS.GET_SESSION_CONTEXT, undefined, 'https://evil.example/phish'),
    ).rejects.toThrow(/Untrusted IPC sender origin/i);

    // 3. Renderer supplying arbitrary/forged selectionId rejected
    await expect(
      broker.dispatch(
        DESKTOP_IPC_CHANNELS.CONNECT_SOURCE,
        {
          selectionId: '99999999-9999-4999-8999-999999999999',
          contextId: '55555555-5555-4555-8555-555555555555',
          sectionKind: 'work_space',
        },
        `${trustedOrigin}/index.html`,
      ),
    ).rejects.toThrow(/capability expired or invalid/i);

    // 4. Schema validation rejects non-UUID traversal attempts
    await expect(
      broker.dispatch(
        DESKTOP_IPC_CHANNELS.OPEN_VERIFIED_SOURCE,
        {
          sourceIdentityId: '../../Windows/System32/cmd.exe',
          contextId: '55555555-5555-4555-8555-555555555555',
        },
        `${trustedOrigin}/index.html`,
      ),
    ).rejects.toThrow(/schema validation/i);

    localData.lockAccountStore('done');
  });

  it('extracts and validates cwos:// OS protocol URLs while rejecting unsafe deep-link redirects', () => {
    expect(
      extractCwosProtocolUrl(['CreativeWorkOS.exe', '--allow-file-access', 'cwos://auth/callback?code=abc&state=s1']),
    ).toBe('cwos://auth/callback?code=abc&state=s1');
    expect(extractCwosProtocolUrl(['CreativeWorkOS.exe', 'https://evil.example/'])).toBeNull();

    expect(parseCwosProtocolAction('cwos://auth/callback?code=c1&state=s1')).toEqual({
      kind: 'pkce_callback',
      callbackUrl: 'cwos://auth/callback?code=c1&state=s1',
    });
    expect(parseCwosProtocolAction('cwos://invite?token=inv_tok_123')).toEqual({
      kind: 'invitation',
      token: 'inv_tok_123',
    });
    expect(parseCwosProtocolAction('cwos://projects/55555555-5555-4555-8555-555555555555')).toEqual({
      kind: 'deep_link',
      deepLink: '/projects/55555555-5555-4555-8555-555555555555',
    });
    expect(parseCwosProtocolAction('cwos://app//evil.example/phish')).toEqual({ kind: 'ignored' });
    expect(parseCwosProtocolAction('javascript:alert(1)')).toEqual({ kind: 'ignored' });
  });
});
