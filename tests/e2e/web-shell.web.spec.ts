import { expect, test } from '@playwright/test';
import path from 'node:path';
import { createServer, type ViteDevServer } from 'vite';

test.describe('Creative Work OS Web Shell & UX Contract Verification', () => {
  let viteServer: ViteDevServer | null = null;
  let webUrl = '';

  test.beforeAll(async () => {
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
  });

  test('renders calm Pre-Home entry boundary and verifies IndexedDB browser persistence probe', async ({
    page,
  }) => {
    await page.goto(webUrl);
    await expect(page.getByRole('heading', { name: 'Creative Work OS' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Microsoft' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Email' })).toBeVisible();
    await expect(page.getByText(/IndexedDB transaction verified/i)).toBeVisible();
  });

  test('enforces locked Home role rules, Restricted banner, Offline indicator, and Project Dashboard exception', async ({
    page,
  }) => {
    // Member Home: 5 destinations only (no Organisation Settings)
    await page.goto(`${webUrl}/?shellHarness=1&role=member&lifecycle=restricted&offline=1`);
    await expect(page.getByTestId('shell-org-identity')).toHaveText('Test Studio');
    await expect(page.getByTestId('shell-offline-indicator')).toHaveText('Offline');
    await expect(
      page.getByText('This organisation is read-only. You can still view and search existing work.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review subscription →' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Organisation Settings' })).toHaveCount(0);

    // Admin Home: Organisation Settings + Review subscription -> visible
    await page.goto(`${webUrl}/?shellHarness=1&role=admin&lifecycle=restricted`);
    await expect(page.getByTestId('shell-offline-indicator')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Organisation Settings' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review subscription →' })).toBeVisible();

    // Navigate into Projects -> Project Shell -> toggle Dashboard
    await page.getByRole('button', { name: 'Projects' }).click();
    await expect(page.getByRole('heading', { name: 'Harbour Pavilion' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Project working destinations' })).toBeVisible();
    await expect(page.getByRole('search', { name: 'Context Ask or Search' })).toBeVisible();

    await page.getByRole('button', { name: 'Project Dashboard' }).click();
    // Dashboard hides normal destination row and bottom composer, placing Ask/Search at top
    await expect(page.getByRole('navigation', { name: 'Project working destinations' })).toHaveCount(0);
    await expect(page.getByRole('search', { name: 'Context Ask or Search' })).toHaveCount(0);
    await expect(page.getByPlaceholder('Ask or search this Project…')).toBeVisible();
  });
});
