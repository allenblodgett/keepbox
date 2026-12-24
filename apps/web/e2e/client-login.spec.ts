import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { CREDENTIALS_FILE } from './global-setup';

/**
 * An app signs in through the browser (CLOUD-39). The test plays the app
 * (API calls) and the person (a browser that isn't signed in yet).
 */
test('an app signs in through the browser, after the person checks its code', async ({
  browser,
  baseURL,
  request,
  browserName,
}) => {
  const { email, password } = JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8')) as {
    email: string;
    password: string;
  };
  const appName = `Keepbox Desktop (e2e ${browserName})`;
  const origin = { origin: new URL(baseURL!).origin };

  // The app starts.
  const started = await request.post('/api/v1/auth/client-login', {
    data: { clientName: appName },
    headers: origin,
  });
  expect(started.status()).toBe(201);
  const flow = (await started.json()) as { loginUrl: string; code: string; pollToken: string };
  const poll = () =>
    request.post('/api/v1/auth/client-login/poll', {
      data: { pollToken: flow.pollToken },
      headers: origin,
    });
  expect((await poll()).status()).toBe(202);

  // The person opens the link: sign in first, then they're brought back.
  const person = await browser.newContext({ baseURL: baseURL! });
  const page = await person.newPage();
  await page.goto(new URL(flow.loginUrl).pathname + new URL(flow.loginUrl).search);
  await expect(page).toHaveURL(/\/sign-in\?next=/);
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/login\/client\?flow=/);
  await expect(page.getByText(`${appName}`)).toBeVisible();
  await expect(page.getByLabel('Code')).toHaveText(flow.code);

  // Signed in as the wrong person (a browser remembers whoever used it last): switch
  // accounts without losing the app's request.
  await page.getByRole('button', { name: /Use another account/ }).click();
  await expect(page).toHaveURL(/\/sign-in\?next=%2Flogin%2Fclient/);
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/login\/client\?flow=/);
  await expect(page.getByLabel('Code')).toHaveText(flow.code);
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('You can close this window');

  // The app collects its own token, once, and it works.
  const got = await poll();
  expect(got.status()).toBe(200);
  const { token } = (await got.json()) as { token: string };
  const me = await request.get('/api/v1/auth/session', {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(me.status()).toBe(200);
  expect((await poll()).status()).toBe(410);

  // The person sees the app among their sessions and signs it out.
  await page.goto('/account/security');
  const item = page.locator('li', { hasText: appName });
  await expect(item).toContainText('App');
  await item.getByRole('button', { name: /Sign out|Revoke/ }).click();
  await expect(item).toHaveCount(0);
  const after = await request.get('/api/v1/auth/session', {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(after.status()).toBe(401);
  await person.close();
});
