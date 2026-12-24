import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ADMIN_STATE } from './global-setup';

/**
 * Single sign-on (CLOUD-15) against the development Keycloak (dev/keycloak):
 * an administrator adds the provider, someone signs in with it for the first
 * time, and signing out ends the provider's session too. Skipped when
 * Keycloak isn't running.
 */
const ISSUER = 'http://localhost:8080/realms/cloud';
const IDP_PASSWORD = 'sso-test-password'; // dev/keycloak fixture, test data only

test('an administrator adds a provider; people sign in and out with it', async ({
  browser,
  baseURL,
  browserName,
}) => {
  const reachable = await fetch(`${ISSUER}/.well-known/openid-configuration`)
    .then((r) => r.ok)
    .catch(() => false);
  test.skip(!reachable, 'Keycloak is not running (docker compose --profile sso up keycloak)');
  test.setTimeout(90_000);

  const name = `Company SSO ${browserName} ${randomBytes(2).toString('hex')}`;
  const admin = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const adminPage = await admin.newPage();
  const origin = { origin: new URL(baseURL!).origin };

  // Leftovers from an interrupted run would block the account's first sign-in.
  const leftovers = (await (await admin.request.get('/api/v1/admin/users')).json()) as {
    id: string;
    email: string;
  }[];
  for (const u of leftovers.filter((u) => u.email === 'sam@sso.test'))
    await admin.request.delete(`/api/v1/admin/users/${u.id}`, { headers: origin });
  // …and so would this browser's providers from an interrupted run (they also show on the sign-in page).
  const providers = (await (await admin.request.get('/api/v1/admin/sso/providers')).json()) as {
    id: string;
    name: string;
  }[];
  for (const p of providers.filter((p) => p.name.startsWith(`Company SSO ${browserName} `)))
    await admin.request.delete(`/api/v1/admin/sso/providers/${p.id}`, { headers: origin });

  // The administrator adds the provider.
  await adminPage.goto('/admin/sign-in');
  await adminPage.getByRole('button', { name: 'Add a provider' }).click();
  await adminPage.getByLabel('Name on the sign-in button').fill(name);
  await adminPage.getByLabel('Issuer URL').fill(ISSUER);
  await adminPage.getByLabel('Client ID').fill('cloud');
  await adminPage.getByLabel('Client secret').fill('dev-only-cloud-client-secret');
  await adminPage.getByLabel('Only these email domains (optional)').fill('sso.test');
  await adminPage.getByRole('radio', { name: /creating missing ones/ }).check();
  await adminPage.getByRole('button', { name: 'Add provider' }).click();
  await expect(adminPage.getByRole('region', { name })).toContainText(`${name} is ready`);

  // Someone new signs in with it.
  const person = await browser.newContext({ baseURL: baseURL! });
  const page = await person.newPage();
  await page.goto('/sign-in');
  await page.getByRole('link', { name: `Continue with ${name}` }).click();
  await expect(page).toHaveURL(/localhost:8080/);
  await page.locator('#username').fill('sam');
  await page.locator('#password').fill(IDP_PASSWORD);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(/\/files/);
  await expect(page.getByRole('button', { name: 'Account menu' })).toContainText('Sam Single');

  // Their Security page shows the connection, and no password section.
  await page.goto('/account/security');
  await expect(page.getByRole('region', { name: 'Connected accounts' })).toContainText(name);
  await expect(page.getByRole('heading', { name: 'Password' })).toHaveCount(0);

  // Signing out signs out at the provider too: the next sign-in asks for the password again.
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in\?signed_out=1/);
  await expect(page.getByText('You’re signed out.')).toBeVisible();
  await page.getByRole('link', { name: `Continue with ${name}` }).click();
  await expect(page.locator('#username')).toBeVisible();

  // A person the domain rule keeps out is told why.
  await page.locator('#username').fill('lee');
  await page.locator('#password').fill(IDP_PASSWORD);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(/sso_error=domain_not_allowed/);
  await expect(page.locator('.alert.error')).toContainText('can’t sign in here');

  // Tidy up: the account and the provider.
  const users = (await (await admin.request.get('/api/v1/admin/users')).json()) as {
    id: string;
    email: string;
  }[];
  for (const u of users.filter((u) => u.email === 'sam@sso.test'))
    await admin.request.delete(`/api/v1/admin/users/${u.id}`, { headers: origin });
  await adminPage.getByRole('button', { name: `Remove ${name}` }).click();
  await adminPage.getByRole('button', { name: 'Remove provider' }).click();
  await expect(adminPage.getByRole('region', { name })).toHaveCount(0);
  await person.close();
  await admin.close();
});

test('a SAML identity provider works through Keycloak (brokered to OpenID Connect)', async ({
  browser,
  baseURL,
  browserName,
}) => {
  const reachable = await fetch('http://localhost:8080/realms/corp-saml/protocol/saml/descriptor')
    .then((r) => r.ok)
    .catch(() => false);
  test.skip(!reachable, 'Keycloak with the corp-saml realm is not running');
  test.setTimeout(90_000);

  const name = `Corp login ${browserName} ${randomBytes(2).toString('hex')}`;
  const admin = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const origin = { origin: new URL(baseURL!).origin };
  const removeSara = async () => {
    const users = (await (await admin.request.get('/api/v1/admin/users')).json()) as {
      id: string;
      email: string;
    }[];
    for (const u of users.filter((u) => u.email === 'sara@saml.test'))
      await admin.request.delete(`/api/v1/admin/users/${u.id}`, { headers: origin });
  };
  await removeSara();
  const created = await admin.request.post('/api/v1/admin/sso/providers', {
    headers: origin,
    data: {
      slug: `corp-${browserName}`,
      name,
      issuer: ISSUER,
      clientId: 'cloud',
      clientSecret: 'dev-only-cloud-client-secret',
      allowedDomains: ['saml.test'],
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };

  const person = await browser.newContext({ baseURL: baseURL! });
  const page = await person.newPage();
  await page.goto('/sign-in');
  await page.getByRole('link', { name: `Continue with ${name}` }).click();
  // Keycloak offers the company's SAML provider; the person signs in there.
  await page.getByRole('link', { name: 'Corp SAML' }).click();
  await expect(page).toHaveURL(/realms\/corp-saml/);
  await page.locator('#username').fill('sara');
  await page.locator('#password').fill(IDP_PASSWORD);
  await page.locator('#kc-login').click();
  // SAML assertion → Keycloak → OpenID Connect → Keepbox, with the account created.
  await expect(page).toHaveURL(/\/files/, { timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Account menu' })).toContainText('Sara Saml');

  await removeSara();
  await admin.request.delete(`/api/v1/admin/sso/providers/${id}`, { headers: origin });
  await person.close();
  await admin.close();
});
