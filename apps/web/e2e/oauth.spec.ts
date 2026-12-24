import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/** OAuth for apps and MCP clients (CLOUD-56). */
const REDIRECT = 'https://app.example.test/callback';

test.describe('connecting an app', () => {
  test.use({ storageState: STORAGE_STATE });

  test('a self-registered app is approved with narrowed scopes, works, and is disconnected', async ({
    page,
    request,
  }) => {
    const name = `Assistant ${randomBytes(2).toString('hex')}`;
    const reg = await request.post('/api/v1/oauth/register', {
      data: { client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
    });
    expect(reg.status()).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    // The app's own callback page (it doesn't exist; catch the redirect).
    let callback: URL | null = null;
    await page.route('https://app.example.test/**', (route) => {
      callback = new URL(route.request().url());
      return route.fulfill({ body: 'connected', contentType: 'text/plain' });
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: REDIRECT,
      scope: 'files:read files:write',
      state: 'abc',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    await page.goto(`/oauth/authorize?${params.toString()}`);
    await expect(page.getByText(name)).toBeVisible();
    await expect(page.getByText(/This app registered itself/)).toBeVisible();
    await page.getByRole('checkbox', { name: /files:write/ }).uncheck();
    await page.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect.poll(() => callback?.searchParams.get('state')).toBe('abc');
    const code = callback!.searchParams.get('code')!;

    const token = await request.post('/api/v1/oauth/token', {
      form: {
        grant_type: 'authorization_code',
        client_id,
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
      },
    });
    expect(token.status()).toBe(200);
    const t = (await token.json()) as { access_token: string; scope: string };
    expect(t.scope).toBe('files:read');
    const auth = { authorization: `Bearer ${t.access_token}` };
    expect((await request.get('/api/v1/spaces', { headers: auth })).status()).toBe(200);

    await page.goto('/account/security');
    const row = page
      .getByRole('region', { name: 'Connected apps' })
      .getByRole('listitem', { name });
    await expect(row).toContainText('files:read');
    await row.getByRole('button', { name: 'Disconnect' }).click();
    await expect(row).toHaveCount(0);
    expect((await request.get('/api/v1/spaces', { headers: auth })).status()).toBe(401);
  });

  test('signing in comes first', async ({ browser }) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    await page.goto('/oauth/authorize?client_id=x&response_type=code');
    await expect(page).toHaveURL(/\/sign-in\?next=%2Foauth%2Fauthorize/);
    await context.close();
  });
});

test.describe('administration', () => {
  test.use({ storageState: ADMIN_STATE });

  test('an administrator registers an app, gets its secret once, and deletes it', async ({
    page,
  }) => {
    const name = `Dashboard ${randomBytes(2).toString('hex')}`;
    await page.goto('/admin/automation');
    const section = page.getByRole('region', { name: 'OAuth apps' });
    await section.getByRole('button', { name: 'Register an app' }).click();
    const form = section.getByRole('form', { name: 'New OAuth app' });
    await form.getByLabel('Name').fill(name);
    await form.getByLabel(/Redirect addresses/).fill('https://dashboard.example.test/cb');
    await form.getByRole('button', { name: 'Register' }).click();
    await expect(section.locator('input[aria-label="Client secret"]')).toHaveValue(/^cloud_cs_/);
    await section.getByRole('button', { name: 'Done' }).click();

    const row = section.getByRole('listitem', { name });
    await expect(row).toContainText('Registered here');
    await row.getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete app' }).click();
    await expect(row).toHaveCount(0);
  });
});
