import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

test.describe('Phase 01 Pre-Home End-to-End Web Journeys (Playwright + PG18 + NestJS)', () => {
  let apiProc: ChildProcess | null = null;
  let apiBaseUrl = '';
  let controlBaseUrl = '';
  let viteServer: ViteDevServer | null = null;
  let webUrl = '';

  async function runOutboxAndGetDelivered(): Promise<
    Array<{ topic: string; recipientEmail: string; payload: Record<string, unknown> }>
  > {
    const res = await fetch(`${controlBaseUrl}/run-outbox`);
    const json = (await res.json()) as {
      delivered: Array<{ topic: string; recipientEmail: string; payload: Record<string, unknown> }>;
    };
    return json.delivered;
  }

  test.beforeAll(async () => {
    const scriptPath = path.resolve(process.cwd(), 'tests/helpers/phase01-e2e-api-server.mjs');
    const started = await new Promise<{ apiBaseUrl: string; controlBaseUrl: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath], {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        apiProc = child;

        let stdoutBuf = '';
        let stderrBuf = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out starting E2E API server: ${stderrBuf}`));
        }, 45_000);

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          for (const line of stdoutBuf.split(/\r?\n/)) {
            if (line.trim().startsWith('{')) {
              try {
                const parsed = JSON.parse(line.trim()) as {
                  ready?: boolean;
                  apiBaseUrl?: string;
                  controlBaseUrl?: string;
                };
                if (parsed.ready && parsed.apiBaseUrl && parsed.controlBaseUrl) {
                  clearTimeout(timer);
                  resolve({
                    apiBaseUrl: parsed.apiBaseUrl,
                    controlBaseUrl: parsed.controlBaseUrl,
                  });
                }
              } catch {
                // Keep waiting for full JSON line
              }
            }
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (!apiBaseUrl) {
            reject(new Error(`E2E API server exited (${code}): ${stderrBuf}`));
          }
        });
      },
    );

    apiBaseUrl = started.apiBaseUrl;
    controlBaseUrl = started.controlBaseUrl;

    const webRoot = path.resolve(process.cwd(), 'apps/web');
    viteServer = await createServer({
      root: webRoot,
      configFile: path.join(webRoot, 'vite.config.ts'),
      server: { host: '127.0.0.1', port: 0, strictPort: false },
      logLevel: 'silent',
    });
    await viteServer.listen();
    const webAddr = viteServer.httpServer?.address();
    if (!webAddr || typeof webAddr === 'string') {
      throw new Error('Failed to start Vite dev server');
    }
    webUrl = `http://127.0.0.1:${webAddr.port}`;
  });

  test.afterAll(async () => {
    await viteServer?.close();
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
    if (controlBaseUrl) {
      await fetch(`${controlBaseUrl}/shutdown`).catch(() => undefined);
    }
    await exitWait;
  });

  test('executes Email signup -> verification -> Create Org (30-day trial) -> Home -> Sign out -> Invitation mismatch & acceptance', async ({
    page,
  }) => {
    test.setTimeout(60_000);

    // 1. Founder signs up with Email + Terms acceptance (minimal fields only)
    await page.goto(`${webUrl}/?apiBaseUrl=${encodeURIComponent(apiBaseUrl)}`);
    await page.getByRole('tab', { name: 'Sign up' }).click();
    await page.getByRole('button', { name: 'Continue with Email' }).click();
    await page.getByLabel('Email').fill('web-founder@studio.example');
    await page.getByLabel('Password').fill('StudioPass123!');
    await page.getByLabel(/I accept the Terms of Service/).check();
    await page.getByRole('button', { name: 'Create account' }).click();

    await expect(page.getByRole('heading', { name: 'Verify your email' })).toBeVisible();

    // Deliver verification email through worker & paste token
    const delivered = await runOutboxAndGetDelivered();
    const verifyMsg = [...delivered]
      .reverse()
      .find(
        (m) => m.topic === 'auth.verify_email' && m.recipientEmail === 'web-founder@studio.example',
      );
    const verifyToken = String(verifyMsg?.payload.verificationTokenForDelivery);
    await page.getByLabel('Verification token or code').fill(verifyToken);
    await page.getByRole('button', { name: 'Verify Email' }).click();

    // 2. Verified account with zero active Orgs reaches "Set up your workspace" -> Create Organisation
    await expect(page.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible();
    await page.getByRole('button', { name: 'Create Organisation' }).click();
    await expect(page.getByText('30-day full trial. No payment card required.')).toBeVisible();
    await page.getByLabel('Organisation name').fill('Studio Nord');
    await page.getByRole('button', { name: 'Create Organisation' }).click();

    // 3. Reaches normal Home shell showing Studio Nord -> Sign out via avatar menu
    await expect(page.getByTestId('shell-org-identity')).toHaveText('Studio Nord');

    const orgRes = (await (await fetch(`${controlBaseUrl}/org-id?name=Studio+Nord`)).json()) as {
      id: string;
    };
    const orgId = orgRes.id;

    await page.getByRole('button', { name: 'web-founder@studio.example' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Continue with Email' })).toBeVisible();

    const founderLogin = (await (
      await fetch(`${apiBaseUrl}/v1/auth/login/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'web-founder@studio.example',
          password: 'StudioPass123!',
        }),
      })
    ).json()) as { sessionToken: string };
    const inviteRes = (await (
      await fetch(`${apiBaseUrl}/v1/orgs/${orgId}/invite`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${founderLogin.sessionToken}`,
        },
        body: JSON.stringify({ email: 'web-invitee@studio.example' }),
      })
    ).json()) as { invitationToken: string };

    // 4. Signed-out visit to invitation link shows Sign in / Sign up without exposing Studio Nord name
    await page.goto(
      `${webUrl}/?apiBaseUrl=${encodeURIComponent(apiBaseUrl)}&invite=${encodeURIComponent(inviteRes.invitationToken)}`,
    );
    await expect(page.getByText('Sign in or sign up to review this invitation')).toBeVisible();
    await expect(page.getByText('Studio Nord')).toHaveCount(0);

    // 5. Sign in with WRONG account (web-founder@studio.example) -> identity mismatch + zero Org name disclosure!
    await page.getByRole('button', { name: 'Sign in' }).first().click();
    await page.getByRole('button', { name: 'Continue with Email' }).click();
    await page.getByLabel('Email').fill('web-founder@studio.example');
    await page.getByLabel('Password').fill('StudioPass123!');
    await page.getByRole('button', { name: 'Sign in', exact: true }).last().click();

    await expect(page.getByText('Wrong account signed in')).toBeVisible();
    await expect(page.getByText('Studio Nord')).toHaveCount(0);

    // 6. Switch account -> Sign up & verify as invited identity -> reveals Studio Nord -> Accept Invitation -> Home!
    await page.getByRole('button', { name: 'Switch account / Sign out' }).click();
    await page.getByRole('button', { name: 'Sign up' }).first().click();
    await page.getByRole('button', { name: 'Continue with Email' }).click();
    await page.getByLabel('Email').fill('web-invitee@studio.example');
    await page.getByLabel('Password').fill('InviteePass123!');
    await page.getByLabel(/I accept the Terms of Service/).check();
    await page.getByRole('button', { name: 'Create account' }).click();

    const deliveredAfterInv = await runOutboxAndGetDelivered();
    const invVerifyMsg = [...deliveredAfterInv]
      .reverse()
      .find(
        (m) => m.topic === 'auth.verify_email' && m.recipientEmail === 'web-invitee@studio.example',
      );
    await page
      .getByLabel('Verification token or code')
      .fill(String(invVerifyMsg?.payload.verificationTokenForDelivery));
    await page.getByRole('button', { name: 'Verify Email' }).click();

    await expect(page.getByText('Studio Nord')).toBeVisible();
    await page.getByRole('button', { name: 'Accept Invitation' }).click();

    // Lands in Studio Nord Home as Member (no Organisation Settings tile!)
    await expect(page.getByTestId('shell-org-identity')).toHaveText('Studio Nord');
    await expect(page.getByRole('button', { name: 'Organisation Settings' })).toHaveCount(0);
  });
});
