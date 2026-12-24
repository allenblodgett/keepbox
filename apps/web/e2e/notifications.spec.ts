import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/**
 * Notifications (CLOUD-48), end to end through the running worker: someone
 * shares a folder and mentions you; the bell updates live, and opening a
 * notification takes you to the thing (and its comments).
 */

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
  };
}

test.use({ storageState: STORAGE_STATE });

test('the bell shows shares and mentions live, and opens them', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const ownerContext = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const owner = client(ownerContext.request, baseURL!);
  const me = client(page.request, baseURL!);
  const { user } = await me.get<{ user: { id: string } }>('/auth/session');
  // Start from a clean bell.
  await me.post('/notifications/read', {});

  await page.goto('/files');
  const bell = page.getByRole('button', { name: /^Notifications/ });
  await expect(bell).toHaveAccessibleName('Notifications');

  const [space] = (await owner.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const name = unique('Offsite');
  const { id: folderId } = await owner.post<{ id: string }>('/files/folders', {
    spaceId: space!.id,
    name,
  });
  await owner.post(`/access/files.node/${folderId}`, {
    principalType: 'user',
    principalId: user.id,
    role: 'commenter',
  });

  // The worker turns the share into a notification; the open page hears about it.
  await expect(bell).toHaveAccessibleName('Notifications, 1 unread', { timeout: 15_000 });
  await expect(
    page.locator('.toast', { hasText: `E2E Admin shared “${name}” with you` }),
  ).toBeVisible();

  await owner.post(`/comments/files.node/${folderId}`, {
    body: `@{${user.id}} can you book the venue?`,
  });
  await expect(bell).toHaveAccessibleName('Notifications, 2 unread', { timeout: 15_000 });
  await expect(page).toHaveTitle(/^\(2\) /);

  await bell.click();
  const list = page.getByRole('dialog', { name: 'Notifications' });
  const mention = list.getByRole('button', {
    name: new RegExp(`E2E Admin mentioned you in a comment on “${name}”`),
  });
  await expect(mention).toContainText('@E2E Tester can you book the venue?');
  await mention.click();

  // It lands where the folder is visible to this person, with the comments open.
  await expect(page).toHaveURL(/view=shared/);
  const panel = page.getByRole('complementary', { name: `Details of ${name}` });
  await expect(panel.locator('.comment-body')).toHaveText(['@E2E Tester can you book the venue?']);
  await expect(bell).toHaveAccessibleName('Notifications, 1 unread');

  // The share notification opens the folder itself.
  await bell.click();
  await list
    .getByRole('button', { name: new RegExp(`E2E Admin shared “${name}” with you`) })
    .click();
  await expect(page.locator('.crumbs [aria-current="page"]')).toHaveText(name);
  await expect(bell).toHaveAccessibleName('Notifications');

  await ownerContext.close();
});

test('notification settings are saved', async ({ page }) => {
  await page.goto('/account/notifications');
  const replies = page.getByRole('checkbox', {
    name: 'New comments on things you created or discussed: by email',
  });
  await expect(replies).not.toBeChecked();
  await replies.check();
  await page.getByRole('radio', { name: /Once a day/ }).check();
  await expect(page.locator('.toast', { hasText: 'Saved' }).first()).toBeVisible();
  await page.reload();
  await expect(replies).toBeChecked();
  await expect(page.getByRole('radio', { name: /Once a day/ })).toBeChecked();
  // "Never" turns every email box off.
  await page.getByRole('radio', { name: /Never/ }).check();
  await expect(replies).toBeDisabled();
  // Back to the defaults for other tests.
  await page.getByRole('radio', { name: /As it happens/ }).check();
  await replies.uncheck();
  await expect(replies).not.toBeChecked();
});
