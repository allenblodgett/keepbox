import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/** Presence and status (CLOUD-50): who else is here, live, and what they've set. */

const unique = (label: string) => `${label} ${randomBytes(3).toString('hex')}`;

function client(request: APIRequestContext, baseURL: string) {
  const headers = { origin: new URL(baseURL).origin };
  return {
    get: async <T>(path: string) => (await request.get(`/api/v1${path}`)).json() as Promise<T>,
    post: async <T>(path: string, data: unknown) => {
      const res = await request.post(`/api/v1${path}`, { data, headers });
      expect(res.ok(), await res.text()).toBe(true);
      return (res.status() === 204 ? undefined : await res.json()) as T;
    },
    put: async (path: string, data: unknown) => {
      const res = await request.put(`/api/v1${path}`, { data, headers });
      expect(res.ok(), await res.text()).toBe(true);
    },
  };
}

async function setStatus(page: Page, option: RegExp, message?: string) {
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: /^Status|^Set status/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Set your status' });
  await dialog.getByRole('radio', { name: option }).check();
  if (message !== undefined) await dialog.getByLabel('Message (optional)').fill(message);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
}

test.use({ storageState: STORAGE_STATE });

test('people in the same folder see each other, with their status', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const me = client(page.request, baseURL!);
  await me.put('/status', { availability: 'auto', message: null, clearAt: null });
  const { user } = await me.get<{ user: { id: string } }>('/auth/session');

  const ownerContext = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const ownerPage = await ownerContext.newPage();
  const owner = client(ownerContext.request, baseURL!);
  await owner.put('/status', { availability: 'auto', message: null, clearAt: null });
  const [space] = (await owner.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const name = unique('War room');
  const { id: folderId } = await owner.post<{ id: string }>('/files/folders', {
    spaceId: space!.id,
    name,
  });
  await owner.post(`/access/files.node/${folderId}`, {
    principalType: 'user',
    principalId: user.id,
    role: 'commenter',
  });

  await ownerPage.goto(`/files?space=${space!.id}&folder=${folderId}`);
  await expect(ownerPage.locator('.crumbs [aria-current="page"]')).toHaveText(name);
  const ownerSees = ownerPage.getByRole('group', { name: /is here too|others are here/ });
  await expect(ownerSees).toHaveCount(0);

  // The other person opens the same folder: both see each other.
  await page.goto(`/files?open=${folderId}`);
  await expect(page.locator('.crumbs [aria-current="page"]')).toHaveText(name);
  await expect(ownerSees).toHaveAccessibleName('E2E Tester is here too');
  await expect(page.getByRole('group', { name: 'E2E Admin is here too' })).toBeVisible();

  // Do not disturb, with a message, shows to the other person…
  await setStatus(page, /Do not disturb/, 'Focus time');
  await expect(ownerSees.locator('.presence-avatar')).toHaveAttribute(
    'title',
    'E2E Tester (do not disturb): Focus time',
  );
  await expect(page.getByRole('button', { name: 'Account menu' })).toContainText('Focus time');

  // …and mutes pop-ups: a mention still reaches the bell, without a toast.
  const bell = page.getByRole('button', { name: /^Notifications/ });
  await me.post('/notifications/read', {});
  await expect(bell).toHaveAccessibleName('Notifications');
  await owner.post(`/comments/files.node/${folderId}`, { body: `@{${user.id}} quick question` });
  await expect(bell).toHaveAccessibleName('Notifications, 1 unread', { timeout: 15_000 });
  await expect(page.locator('.toast', { hasText: 'mentioned you' })).toHaveCount(0);

  // Invisible: gone from the other person's view.
  await setStatus(page, /Invisible/);
  await expect(ownerSees).toHaveCount(0);

  // Back to online, then leaving the folder removes you.
  await setStatus(page, /Online/, '');
  await expect(ownerSees).toHaveAccessibleName('E2E Tester is here too');
  await page.goto('/files');
  await expect(ownerSees).toHaveCount(0);

  await me.put('/status', { availability: 'auto', message: null, clearAt: null });
  await ownerContext.close();
});
