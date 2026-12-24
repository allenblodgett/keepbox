import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/** Access tokens and service accounts (CLOUD-52). */

test.describe('personal tokens', () => {
  test.use({ storageState: STORAGE_STATE });

  test('a token is created once, works within its scopes, and can be revoked', async ({
    page,
    request,
  }) => {
    const name = `Script ${randomBytes(2).toString('hex')}`;
    await page.goto('/account/security');
    const section = page.getByRole('region', { name: 'Access tokens' });
    await section.getByRole('button', { name: 'Create a token' }).click();
    const form = page.getByRole('form', { name: 'New access token' });
    await form.getByLabel('Name').fill(name);
    await expect(form.getByRole('checkbox', { name: /^files:read/ })).toBeChecked();
    await form.getByRole('button', { name: 'Create token' }).click();
    const secret = section.locator('input[aria-label="Access token"]');
    await expect(secret).toHaveValue(/^cloud_pat_/);
    const token = await secret.inputValue();
    await section.getByRole('button', { name: 'Done' }).click();
    await expect(section).toContainText(name);

    const auth = { authorization: `Bearer ${token}` };
    expect((await request.get('/api/v1/spaces', { headers: auth })).status()).toBe(200);
    expect((await request.get('/api/v1/media/timeline', { headers: auth })).status()).toBe(403);

    await section.locator('li', { hasText: name }).getByRole('button', { name: 'Revoke' }).click();
    await expect(section.locator('li', { hasText: name })).toHaveCount(0);
    expect((await request.get('/api/v1/spaces', { headers: auth })).status()).toBe(401);
  });
});

test.describe('service accounts', () => {
  test.use({ storageState: ADMIN_STATE });

  test('an administrator creates one and gives it a token', async ({ page, request }) => {
    const name = `Backup bot ${randomBytes(2).toString('hex')}`;
    await page.goto('/admin/automation');
    await page.getByRole('button', { name: 'Add a service account' }).click();
    await page.getByLabel('Name').fill(name);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    const card = page.getByRole('region', { name });
    await card.getByRole('button', { name: 'New token' }).click();
    await card.getByLabel('Name').fill('NAS');
    await card.getByLabel('Expires after').selectOption('never');
    await card.getByRole('button', { name: 'Create token' }).click();
    const token = await card.locator('input[aria-label="Access token"]').inputValue();
    expect(token).toMatch(/^cloud_pat_/);
    const me = await request.get('/api/v1/auth/session', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(((await me.json()) as { user: { displayName: string } }).user.displayName).toBe(name);
    await card.getByRole('button', { name: 'Done' }).click();
    await expect(card).toContainText('no expiry');

    // Tidy up (service accounts are ordinary accounts underneath).
    const { user } = (await me.json()) as { user: { id: string } };
    const origin = new URL(page.url()).origin;
    expect(
      (await page.request.delete(`/api/v1/admin/users/${user.id}`, { headers: { origin } })).ok(),
    ).toBe(true);
  });
});
