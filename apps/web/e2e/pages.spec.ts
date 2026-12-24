import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/**
 * Pages (CLOUD-65): a team space's wiki. One person writes (the e2e user),
 * another reads along live (the e2e admin, a viewer of the space).
 */

const unique = (label: string) => `${label} ${randomBytes(3).toString('hex')}`;

function client(request: APIRequestContext, baseURL: string) {
  const headers = { origin: new URL(baseURL).origin };
  return {
    get: async <T>(path: string) => (await request.get(`/api/v1${path}`)).json() as Promise<T>,
    send: async <T>(method: 'POST' | 'PUT', path: string, data: unknown) => {
      const res = await request.fetch(`/api/v1${path}`, { method, data, headers });
      expect(res.ok(), await res.text()).toBe(true);
      return (res.status() === 204 ? undefined : await res.json()) as T;
    },
  };
}

test.use({ storageState: STORAGE_STATE });

test('write a home page with a checklist, a table and a file; a viewer reads along live', async ({
  page,
  browser,
  baseURL,
}) => {
  const me = client(page.request, baseURL!);
  const spaceName = unique('Choir');
  const { id: spaceId } = await me.send<{ id: string }>('POST', '/spaces', { name: spaceName });
  // A file in the space to show on the page.
  const fileName = `${unique('Setlist')}.txt`;
  const up = await page.request.put(
    `/api/v1/files/content?spaceId=${spaceId}&name=${encodeURIComponent(fileName)}`,
    {
      data: 'Ave Maria\nO Holy Night\n',
      headers: { 'content-type': 'text/plain', origin: new URL(baseURL!).origin },
    },
  );
  expect(up.ok(), await up.text()).toBe(true);

  // The reader: the admin, as a viewer of the space.
  const readerContext = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const reader = readerContext.request;
  const admin = await client(reader, baseURL!).get<{ user: { id: string } }>('/auth/session');
  await me.send('PUT', `/spaces/${spaceId}/members`, {
    principalType: 'user',
    principalId: admin.user.id,
    role: 'viewer',
  });

  // An empty space offers a home page.
  await page.goto(`/pages?space=${spaceId}`);
  await expect(
    page.getByRole('heading', { name: new RegExp(`No pages in ${spaceName}`) }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Make a home page' }).click();
  const title = page.getByRole('textbox', { name: 'Title' });
  await expect(title).toHaveValue('Home');
  await title.fill('Choir handbook');
  await title.press('Enter');

  // Write: a paragraph, then a checklist.
  const content = page.locator('.page-content');
  await content.click();
  await page.keyboard.type('Rehearsals are on Tuesdays at 7.');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Checklist' }).click();
  await page.keyboard.type('Bring your folder');
  await expect(page.locator('.save-state')).toHaveText('Saved', { timeout: 10_000 });

  // A table, and the setlist file from the space.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(content.locator('table')).toBeVisible();
  await page.keyboard.type('Part');
  await page.getByRole('button', { name: 'Insert' }).click();
  await page.getByRole('dialog').getByRole('button', { name: fileName }).click();
  await expect(content.locator('.page-embed', { hasText: fileName })).toBeVisible();
  await expect(page.locator('.save-state')).toHaveText('Saved', { timeout: 10_000 });

  // It's all there after a reload, and the space now opens on it.
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Choir handbook');
  await expect(content).toContainText('Rehearsals are on Tuesdays at 7.');
  await expect(content.locator('ul[data-type="taskList"]')).toContainText('Bring your folder');
  await expect(content.locator('table')).toContainText('Part');
  await expect(content.locator('.page-embed', { hasText: fileName })).toBeVisible();
  await expect(page.locator('.page-meta')).toContainText('Home page');

  // The reader opens the space: its home page, read-only.
  const readerPage = await readerContext.newPage();
  await readerPage.goto(`/pages?space=${spaceId}`);
  await expect(readerPage.locator('h1.page-title')).toHaveText('Choir handbook');
  await expect(readerPage.getByRole('toolbar', { name: 'Formatting' })).toHaveCount(0);
  await expect(readerPage.locator('.page-content')).toHaveAttribute('contenteditable', 'false');

  // The writer adds a line; the reader sees it without reloading.
  await content.locator('p', { hasText: 'Rehearsals' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Doors open at 6:45.');
  await expect(page.locator('.save-state')).toHaveText('Saved', { timeout: 10_000 });
  await expect(readerPage.locator('.page-content')).toContainText('Doors open at 6:45.', {
    timeout: 10_000,
  });

  // A page inside it shows in the tree and at the bottom of the home page.
  await page.getByRole('button', { name: 'New page inside Choir handbook' }).click();
  const sub = page.getByRole('textbox', { name: 'Title' });
  await expect(sub).toHaveValue('Untitled');
  await sub.fill('Robes');
  await sub.press('Enter');
  await expect(page.getByRole('tree', { name: 'Pages' })).toContainText('Robes');
  await page
    .getByRole('navigation', { name: /Pages in/ })
    .getByRole('link', { name: 'Choir handbook' })
    .click();
  await expect(page.getByRole('region', { name: 'Pages inside this one' })).toContainText('Robes');

  await readerContext.close();
});
