import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/** The activity feed (CLOUD-49): your stream, live, with filters, and per item. */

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
    patch: async (path: string, data: unknown) => {
      const res = await request.patch(`/api/v1${path}`, { data, headers });
      expect(res.ok(), await res.text()).toBe(true);
    },
    put: async <T>(path: string, data: string) => {
      const res = await request.put(`/api/v1${path}`, {
        data,
        headers: { ...headers, 'content-type': 'text/plain' },
      });
      expect(res.ok(), await res.text()).toBe(true);
      return (await res.json()) as T;
    },
  };
}

test.use({ storageState: STORAGE_STATE });

test('your activity shows what you and others did, live and filtered', async ({
  page,
  browser,
  baseURL,
}) => {
  const me = client(page.request, baseURL!);
  const [mine] = (await me.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const folderName = unique('Reports');
  const { id: folderId } = await me.post<{ id: string }>('/files/folders', {
    spaceId: mine!.id,
    name: folderName,
  });

  await page.goto('/activity');
  const feed = page.getByRole('list', { name: 'Activity' });
  await expect(feed.locator('.activity-text').first()).toHaveText(`You created ${folderName}`);

  // Something new appears without reloading.
  const { node } = await me.put<{ node: { id: string } }>(
    `/files/content?spaceId=${mine!.id}&parentId=${folderId}&name=draft.txt`,
    'first draft',
  );
  await expect(feed.locator('.activity-text').first()).toHaveText(
    `You created draft.txt in ${folderName}`,
  );
  await me.patch(`/files/${node.id}`, { name: 'final.txt' });
  await expect(feed.locator('.activity-text').first()).toHaveText(
    'You renamed draft.txt to final.txt',
  );
  // The item opens where it lives.
  await feed.getByRole('link', { name: 'final.txt' }).first().click();
  await expect(page.locator('.crumbs [aria-current="page"]')).toHaveText(folderName);

  // Someone shares something with you and works in it.
  const ownerContext = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const owner = client(ownerContext.request, baseURL!);
  const { user } = await me.get<{ user: { id: string } }>('/auth/session');
  const [theirs] = (await owner.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const sharedName = unique('Team docs');
  const { id: sharedId } = await owner.post<{ id: string }>('/files/folders', {
    spaceId: theirs!.id,
    name: sharedName,
  });
  await owner.post(`/access/files.node/${sharedId}`, {
    principalType: 'user',
    principalId: user.id,
    role: 'commenter',
  });
  await owner.put(`/files/content?spaceId=${theirs!.id}&parentId=${sharedId}&name=plan.txt`, 'x');

  await page.goto('/activity');
  await page.getByRole('radio', { name: 'By others' }).click();
  await expect(feed.locator('.activity-text').nth(0)).toHaveText(
    `E2E Admin created plan.txt in ${sharedName}`,
  );
  await expect(feed.locator('.activity-text').nth(1)).toHaveText(
    `E2E Admin shared ${sharedName} with you (can comment)`,
  );
  await page.getByRole('combobox', { name: 'Kind of activity' }).selectOption('sharing');
  await expect(feed.locator('.activity-text').first()).toHaveText(
    `E2E Admin shared ${sharedName} with you (can comment)`,
  );
  // Only your own actions (other runs may have added some to this shared test account).
  await page.getByRole('radio', { name: 'By you' }).click();
  await page.getByRole('combobox', { name: 'Kind of activity' }).selectOption('all');
  await expect(feed.locator('.activity-text').first()).toHaveText(/^You /);
  await expect(feed.locator('.activity-text').filter({ hasNotText: /^You / })).toHaveCount(0);

  // The details sidebar shows one folder's history.
  await page.goto('/files?view=shared');
  await page.locator('.tile', { hasText: sharedName }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Activity' }).click();
  const panel = page.getByRole('complementary', { name: `Details of ${sharedName}` });
  await expect(panel.getByRole('tab', { name: 'Activity' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(panel.locator('.activity-text')).toHaveText([
    'E2E Admin created plan.txt',
    `E2E Admin shared ${sharedName} with you (can comment)`,
    `E2E Admin created ${sharedName}`,
  ]);
  await ownerContext.close();
});
