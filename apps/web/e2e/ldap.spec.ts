import { randomBytes } from 'node:crypto';
import { Client } from 'ldapts';
import { expect, test } from '@playwright/test';
import { ADMIN_STATE } from './global-setup';

/**
 * LDAP sign-in (CLOUD-16) against the development OpenLDAP (dev/openldap):
 * an administrator adds the directory, and someone signs in with their
 * directory username and password. Skipped when OpenLDAP isn't running.
 */
const PASSWORD = 'ldap-test-password'; // dev/openldap fixture, test data only

test('an administrator adds a directory; people sign in with their directory password', async ({
  browser,
  baseURL,
  browserName,
}) => {
  const client = new Client({ url: 'ldap://localhost:1389', connectTimeout: 3000 });
  const reachable = await client
    .bind('uid=reader,ou=people,dc=cloud,dc=test', 'reader-test-password')
    .then(() => true)
    .catch(() => false);
  await client.unbind().catch(() => {});
  test.skip(!reachable, 'OpenLDAP is not running (docker compose --profile ldap up openldap)');

  const name = `Directory ${browserName} ${randomBytes(2).toString('hex')}`;
  const admin = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const adminPage = await admin.newPage();
  const origin = { origin: new URL(baseURL!).origin };
  const removeDana = async () => {
    const users = (await (await admin.request.get('/api/v1/admin/users')).json()) as {
      id: string;
      email: string;
    }[];
    for (const u of users.filter((u) => u.email === 'dana@ldap.test'))
      await admin.request.delete(`/api/v1/admin/users/${u.id}`, { headers: origin });
  };
  await removeDana();

  await adminPage.goto('/admin/sign-in');
  await adminPage.getByRole('button', { name: 'Add a directory' }).click();
  const form = adminPage.getByRole('form', { name: 'Directory' });
  await form.getByRole('button', { name: 'OpenLDAP' }).click();
  await form.getByLabel('Name', { exact: true }).fill(name);
  await form.getByLabel('Address', { exact: true }).fill('ldap://localhost:1389');
  await form.getByLabel('Service account (bind DN)').fill('uid=reader,ou=people,dc=cloud,dc=test');
  await form.getByLabel('Service account password').fill('reader-test-password');
  await form.getByLabel('People base DN').fill('ou=people,dc=cloud,dc=test');
  await form.getByLabel('Groups base DN (optional)').fill('ou=groups,dc=cloud,dc=test');
  await form.getByRole('button', { name: 'Add directory' }).click();
  // Saving runs the connection test.
  await expect(adminPage.locator('.toast', { hasText: `${name}: found` })).toContainText(
    '3 groups',
  );

  const person = await browser.newContext({ baseURL: baseURL! });
  const page = await person.newPage();
  await page.goto('/sign-in');
  await page.getByLabel('Email or username').fill('dana');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/files/);
  await expect(page.getByRole('button', { name: 'Account menu' })).toContainText('Dana Directory');
  await page.goto('/account/security');
  await expect(page.getByRole('region', { name: 'Connected accounts' })).toContainText(name);

  await removeDana();
  await adminPage.getByRole('button', { name: `Remove ${name}` }).click();
  await adminPage.getByRole('button', { name: 'Remove directory' }).click();
  await expect(adminPage.getByRole('region', { name })).toHaveCount(0);
  await person.close();
  await admin.close();
});
