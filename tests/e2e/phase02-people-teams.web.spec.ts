import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { createServer, type ViteDevServer } from 'vite';

interface StartedBackend {
  readonly apiBaseUrl: string;
  readonly controlBaseUrl: string;
}

async function startBackendHarness(): Promise<{ proc: ChildProcess; info: StartedBackend }> {
  const scriptPath = path.resolve(process.cwd(), 'tests/helpers/phase01-e2e-api-server.mjs');
  const proc = spawn(process.execPath, [scriptPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  const info = await new Promise<StartedBackend>((resolve, reject) => {
    const rl = readline.createInterface({ input: proc.stdout! });
    let stderr = '';
    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      rl.close();
      reject(new Error(`Timed out starting E2E API server. stderr=${stderr}`));
    }, 45_000);

    rl.on('line', (line) => {
      try {
        const parsed = JSON.parse(line) as {
          ready?: boolean;
          apiBaseUrl?: string;
          controlBaseUrl?: string;
        };
        if (parsed.ready && parsed.apiBaseUrl && parsed.controlBaseUrl) {
          clearTimeout(timer);
          rl.close();
          resolve({ apiBaseUrl: parsed.apiBaseUrl, controlBaseUrl: parsed.controlBaseUrl });
        }
      } catch {
        // Ignore NestJS bootstrap stdout lines before ready JSON
      }
    });

    proc.once('exit', (code) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`E2E API server exited early with code ${code}. stderr=${stderr}`));
    });
  });

  return { proc, info };
}

async function latestOutboxToken(
  controlBaseUrl: string,
  topic: string,
  email: string,
  field: string,
): Promise<string> {
  const res = await fetch(`${controlBaseUrl}/run-outbox`);
  const data = (await res.json()) as {
    delivered: Array<{ topic: string; recipientEmail: string; payload: Record<string, unknown> }>;
  };
  const match = [...data.delivered]
    .reverse()
    .find(
      (m) => m.topic === topic && m.recipientEmail.toLowerCase() === email.toLowerCase(),
    );
  if (!match) {
    throw new Error(`Missing outbox message topic=${topic} email=${email}`);
  }
  return String(match.payload[field] ?? '');
}

test.describe('Phase 02 People, Member Details, Manage Members & Teams Web E2E', () => {
  test.use({ actionTimeout: 10_000 });
  test.setTimeout(90_000);

  let backendProc: ChildProcess | null = null;
  let backendInfo: StartedBackend | null = null;
  let viteServer: ViteDevServer | null = null;
  let webUrl = '';

  test.beforeAll(async () => {
    const started = await startBackendHarness();
    backendProc = started.proc;
    backendInfo = started.info;

    const webRoot = path.resolve(process.cwd(), 'apps/web');
    viteServer = await createServer({
      root: webRoot,
      configFile: path.join(webRoot, 'vite.config.ts'),
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: false,
      },
      logLevel: 'silent',
    });
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind Vite dev server port');
    }
    webUrl = `http://127.0.0.1:${addr.port}`;
  });

  test.afterAll(async () => {
    await viteServer?.close();
    const exitWait = backendProc
      ? new Promise<void>((resolve) => {
          if (backendProc!.exitCode !== null) {
            resolve();
            return;
          }
          const t = setTimeout(() => {
            backendProc?.kill();
            resolve();
          }, 5_000);
          backendProc!.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        })
      : Promise.resolve();
    if (backendInfo) {
      await fetch(`${backendInfo.controlBaseUrl}/shutdown`).catch(() => undefined);
    }
    await exitWait;
  });

  test('executes full People, Manage Members, Profile edit scoping, Teams & impact confirmation, Offboarding, Reinvite & Leave Organisation', async ({
    browser,
  }) => {
    const founderEmail = 'founder.web@studio.example';
    const aliceEmail = 'alice.web@studio.example';
    const cancelledEmail = 'cancel.web@studio.example';
    const password = 'StrongPassword123!';
    const qsApi = `apiBaseUrl=${encodeURIComponent(backendInfo!.apiBaseUrl)}`;

    const founderCtx = await browser.newContext();
    const founderPage = await founderCtx.newPage();

    const aliceCtx = await browser.newContext();
    const alicePage = await aliceCtx.newPage();

    try {
      // --- 1. Founder signs up, verifies, creates Org ---
      await founderPage.goto(`${webUrl}/?${qsApi}`);
      await founderPage.getByRole('tab', { name: 'Sign up' }).click();
      await founderPage.getByRole('button', { name: 'Continue with Email' }).click();
      await founderPage.getByLabel('Email').fill(founderEmail);
      await founderPage.getByLabel('Password', { exact: true }).fill(password);
      await founderPage.getByLabel(/I accept the Terms of Service/).check();
      await founderPage.getByRole('button', { name: 'Create account' }).click();
      await expect(founderPage.getByRole('heading', { name: 'Verify your email' })).toBeVisible();

      const founderVerifyTok = await latestOutboxToken(
        backendInfo!.controlBaseUrl,
        'auth.verify_email',
        founderEmail,
        'verificationTokenForDelivery',
      );
      await founderPage.getByLabel('Verification token or code').fill(founderVerifyTok);
      await founderPage.getByRole('button', { name: 'Verify Email' }).click();
      await expect(founderPage.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible();
      await expect(founderPage.getByRole('button', { name: 'Create Organisation' })).toBeVisible();

      await founderPage.getByRole('button', { name: 'Create Organisation' }).click();
      await founderPage.getByLabel('Organisation name').fill('VFX Phase02 Studio');
      await founderPage.getByRole('button', { name: 'Create Organisation' }).click();
      await expect(founderPage.getByTestId('shell-org-identity')).toHaveText('VFX Phase02 Studio');

      // --- 2. Founder navigates Home -> People -> Manage Members & invites Alice + Cancelled invitee ---
      await founderPage.getByRole('button', { name: 'People' }).click();
      await expect(founderPage.getByTestId('people-heading')).toHaveText('People');
      // Only Members and Teams tabs exist in People
      await expect(founderPage.getByRole('tab')).toHaveCount(2);

      // Check Primary Owner cannot leave without transferring primary ownership
      await founderPage.locator('[data-testid^="member-card-"]').first().click();
      await expect(founderPage.getByTestId('primary-owner-leave-barrier')).toBeVisible();
      await expect(founderPage.getByTestId('leave-org-btn')).toHaveCount(0);

      await founderPage.getByTestId('open-manage-members-btn').click();
      await expect(founderPage.getByTestId('manage-members-panel')).toBeVisible();

      await founderPage.getByLabel('Invite Member by Email').fill(aliceEmail);
      await founderPage.getByTestId('send-invite-btn').click();
      await expect(founderPage.getByText(aliceEmail, { exact: true })).toBeVisible();

      await founderPage.getByLabel('Invite Member by Email').fill(cancelledEmail);
      await founderPage.getByTestId('send-invite-btn').click();
      await expect(founderPage.getByText(cancelledEmail, { exact: true })).toBeVisible();

      // Resend Alice invite (generates fresh token) & cancel second invite
      const aliceRow = founderPage.locator('tr', { hasText: aliceEmail });
      await aliceRow.getByRole('button', { name: 'Resend' }).click();
      await expect(founderPage.getByText(`Resent invitation to ${aliceEmail}.`)).toBeVisible();

      const cancelRow = founderPage.locator('tr', { hasText: cancelledEmail });
      await cancelRow.getByRole('button', { name: 'Cancel' }).click();
      await expect(founderPage.getByText(`Cancelled invitation for ${cancelledEmail}.`)).toBeVisible();

      const aliceInviteToken = await latestOutboxToken(
        backendInfo!.controlBaseUrl,
        'org.invitation_send',
        aliceEmail,
        'invitationTokenForDelivery',
      );
      // Verify secret invitation token is never rendered anywhere inside Manage Members DOM
      await expect(founderPage.getByTestId('manage-members-panel')).not.toContainText(aliceInviteToken);

      // --- 3. Alice signs up, verifies, accepts invitation & edits her own Member Details ---
      await alicePage.goto(`${webUrl}/?${qsApi}`);
      await alicePage.getByRole('tab', { name: 'Sign up' }).click();
      await alicePage.getByRole('button', { name: 'Continue with Email' }).click();
      await alicePage.getByLabel('Email').fill(aliceEmail);
      await alicePage.getByLabel('Password', { exact: true }).fill(password);
      await alicePage.getByLabel(/I accept the Terms of Service/).check();
      await alicePage.getByRole('button', { name: 'Create account' }).click();
      await expect(alicePage.getByRole('heading', { name: 'Verify your email' })).toBeVisible();

      const aliceVerifyTok = await latestOutboxToken(
        backendInfo!.controlBaseUrl,
        'auth.verify_email',
        aliceEmail,
        'verificationTokenForDelivery',
      );
      await alicePage.getByLabel('Verification token or code').fill(aliceVerifyTok);
      await alicePage.getByRole('button', { name: 'Verify Email' }).click();
      await expect(alicePage.getByRole('heading', { name: 'Set up your workspace' })).toBeVisible();

      await alicePage.goto(
        `${webUrl}/?invite=${encodeURIComponent(aliceInviteToken)}&${qsApi}`,
      );
      await expect(alicePage.getByRole('button', { name: 'Accept Invitation' })).toBeVisible();
      await alicePage.getByRole('button', { name: 'Accept Invitation' }).click();
      await expect(alicePage.getByTestId('shell-org-identity')).toHaveText('VFX Phase02 Studio');

      await alicePage.getByRole('button', { name: 'People' }).click();
      await expect(alicePage.getByTestId('open-manage-members-btn')).toHaveCount(0);

      // Select Alice card -> verify Edit -> Cancel discards -> Edit -> Save updates profile
      await alicePage.locator('[data-testid^="member-card-"]', { hasText: aliceEmail.split('@')[0] }).or(
        alicePage.locator('[data-testid^="member-card-"]').first(),
      ).first().click();
      // Find whichever card corresponds to Alice (check details email)
      const cards = alicePage.locator('[data-testid^="member-card-"]');
      const cardCount = await cards.count();
      for (let i = 0; i < cardCount; i++) {
        await cards.nth(i).click();
        const detailsText = await alicePage.getByTestId('member-details-panel').innerText();
        if (detailsText.includes(aliceEmail)) {
          break;
        }
      }
      await alicePage.getByTestId('edit-member-profile-btn').click();
      await expect(alicePage.getByLabel('Extension')).toHaveCount(0);
      await alicePage.getByLabel('Name').fill('Temp Unsaved Name');
      await alicePage.getByRole('button', { name: 'Cancel' }).click();
      await alicePage.getByRole('button', { name: 'Discard changes' }).click();
      await expect(alicePage.getByTestId('member-details-panel')).not.toContainText('Temp Unsaved Name');

      await alicePage.getByTestId('edit-member-profile-btn').click();
      await alicePage.getByLabel('Name').fill('Alice VFX');
      await alicePage.getByLabel('Designation').fill('Senior Compositor');
      await alicePage.getByRole('button', { name: 'Save' }).click();
      await expect(alicePage.getByTestId('member-details-panel')).toContainText('Alice VFX');
      await expect(alicePage.getByTestId('member-details-panel')).toContainText('Senior Compositor');

      // --- 4. Founder sets Admin-only fields, creates/renames Team, links Project, removes Alice with Direct Retention, Archives & Restores ---
      await founderPage.getByTestId('back-to-people-btn').click();
      await expect(
        founderPage.locator('[data-testid^="member-card-"]', { hasText: 'Alice VFX' }),
      ).toBeVisible({ timeout: 10_000 });
      await founderPage.locator('[data-testid^="member-card-"]', { hasText: 'Alice VFX' }).click();
      await founderPage.getByTestId('edit-member-profile-btn').click();
      // Email remains read-only even for Owner/Admin; Extension & Employee ID are editable
      await expect(founderPage.getByText(/\(read-only\)/i)).toBeVisible();
      await founderPage.getByLabel('Extension').fill('412');
      await founderPage.getByLabel('Employee ID').fill('EMP-412');
      await founderPage.getByRole('button', { name: 'Save' }).click();
      await expect(founderPage.getByTestId('member-details-panel')).toContainText('EMP-412');

      // Create Team -> Rename -> Add Alice -> Link Project -> Remove with Retention Checkbox -> Archive -> Restore
      await founderPage.getByRole('tab', { name: 'Teams' }).click();
      await founderPage.getByTestId('new-team-btn').click();
      await founderPage.getByLabel('Team Name').fill('Lookdev');
      await founderPage.getByTestId('confirm-create-team-btn').click();
      await expect(founderPage.getByTestId('team-details-panel')).toBeVisible();

      await founderPage.getByTestId('rename-team-btn').click();
      await founderPage.getByLabel('Team Name').fill('Compositing');
      await founderPage.getByRole('button', { name: 'Save' }).click();
      await expect(founderPage.getByText('Renamed Team to "Compositing".')).toBeVisible();

      await founderPage.getByTestId('add-team-members-btn').click();
      await founderPage.getByRole('checkbox', { name: /Alice VFX/i }).check();
      await founderPage.getByTestId('submit-add-team-members-btn').click();
      await expect(founderPage.getByText('Added 1 member(s) to Compositing.')).toBeVisible();

      // Create a Project & link Compositing (edit) via Founder's live API session to test consolidated Team impact dialog!
      const founderToken = await founderPage.evaluate(() =>
        window.sessionStorage.getItem('cwos.web.sessionToken'),
      );
      expect(founderToken).toBeTruthy();
      const orgIdJson = (await (
        await fetch(`${backendInfo!.controlBaseUrl}/org-id?name=${encodeURIComponent('VFX Phase02 Studio')}`)
      ).json()) as { id: string };
      const teamsRes = await founderPage.request.get(`${backendInfo!.apiBaseUrl}/v1/orgs/${orgIdJson.id}/teams`, {
        headers: { authorization: `Bearer ${founderToken}` },
      });
      expect(teamsRes.ok()).toBe(true);
      const teamsJson = (await teamsRes.json()) as { teams: Array<{ teamId: string }> };
      const teamId = teamsJson.teams[0]!.teamId;

      const projRes = await founderPage.request.post(`${backendInfo!.apiBaseUrl}/v1/projects`, {
        headers: { authorization: `Bearer ${founderToken}` },
        data: { name: 'E2E Feature Film' },
      });
      expect(projRes.ok()).toBe(true);
      const projJson = (await projRes.json()) as { id: string };
      const linkRes = await founderPage.request.put(
        `${backendInfo!.apiBaseUrl}/v1/projects/${projJson.id}/linked-teams/${teamId}`,
        {
          headers: { authorization: `Bearer ${founderToken}` },
          data: { level: 'edit' },
        },
      );
      expect(linkRes.ok()).toBe(true);

      // Re-fetch Team details & click Remove on Alice -> shows consolidated impact dialog + Retain checkbox!
      await founderPage.getByRole('tab', { name: 'Members' }).click();
      await founderPage.getByRole('tab', { name: 'Teams' }).click();
      await founderPage.locator('[data-testid^="team-row-"]').first().click();
      await expect(founderPage.getByTestId('team-details-panel')).toContainText('E2E Feature Film');
      await founderPage.locator('[data-testid^="remove-team-member-"]').first().click();
      await expect(founderPage.getByRole('dialog').getByText('E2E Feature Film').first()).toBeVisible();
      await founderPage.getByTestId(`retain-project-${projJson.id}`).check();
      await founderPage.getByTestId('confirm-team-impact-btn').click();
      await expect(founderPage.getByText('Updated Team membership for Compositing.')).toBeVisible();

      // Archive & Restore Team
      await founderPage.getByTestId('archive-team-btn').click();
      await founderPage.getByTestId('confirm-archive-team-btn').click();
      await expect(founderPage.getByText('Archived Team "Compositing".')).toBeVisible();
      await founderPage.getByRole('button', { name: 'Archived Teams' }).click();
      await founderPage.locator('[data-testid^="team-row-"]').first().click();
      await founderPage.getByTestId('restore-team-btn').click();
      await expect(founderPage.getByText(/former Project links and assignments were not automatically restored/i)).toBeVisible();

      // --- 5. Manage Members: Promote -> Demote -> Offboard -> Former Members -> Reinvite -> Alice Accepts & Leaves ---
      await founderPage.getByTestId('open-manage-members-btn').click();
      const aliceManageRow = founderPage.locator('tr', { hasText: 'Alice VFX' });
      await aliceManageRow.getByRole('button', { name: 'Make Admin' }).click();
      await expect(founderPage.getByText('Alice VFX is now an Admin.')).toBeVisible();
      await aliceManageRow.getByRole('button', { name: 'Make Member' }).click();
      await expect(founderPage.getByText('Alice VFX is now a Member.')).toBeVisible();

      await aliceManageRow.getByRole('button', { name: 'Remove from Organisation' }).click();
      await founderPage.getByTestId('confirm-offboard-btn').click();
      await expect(founderPage.getByText(/was removed from VFX Phase02 Studio/i)).toBeVisible();

      await founderPage.getByRole('tab', { name: /Former Members/i }).click();
      const formerAliceRow = founderPage.locator('tr', { hasText: 'Alice VFX' });
      await formerAliceRow.getByRole('button', { name: 'Reinvite' }).click();
      await expect(founderPage.getByText(/Sent reactivation invitation/i)).toBeVisible();

      const reinviteToken = await latestOutboxToken(
        backendInfo!.controlBaseUrl,
        'org.invitation_send',
        aliceEmail,
        'invitationTokenForDelivery',
      );

      // Alice accepts reinvitation & self-leaves Organisation cleanly -> returns to Pre-Home workspace setup
      await alicePage.goto(`${webUrl}/?invite=${encodeURIComponent(reinviteToken)}&${qsApi}`);
      await alicePage.getByRole('button', { name: 'Accept Invitation' }).click();
      await expect(alicePage.getByTestId('shell-org-identity')).toHaveText('VFX Phase02 Studio');
      await alicePage.getByRole('button', { name: 'People' }).click();
      await alicePage.locator('[data-testid^="member-card-"]', { hasText: 'Alice VFX' }).click();
      await alicePage.getByTestId('leave-org-btn').click();
      await alicePage.getByTestId('confirm-leave-org-btn').click();
      await expect(alicePage.getByRole('button', { name: 'Create Organisation' })).toBeVisible({
        timeout: 15_000,
      });
    } finally {
      await aliceCtx.close();
      await founderCtx.close();
    }
  });
});
