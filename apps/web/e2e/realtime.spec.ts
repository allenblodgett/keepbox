import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/**
 * Live updates (CLOUD-46): changes made elsewhere (another tab, another
 * person) reach open pages without a reload, and lost access is shown at once.
 * Every check below would fail if the page needed a reload: none of them reload.
 */

const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });
const unique = (label: string) => `${label} ${randomBytes(3).toString('hex')}`;

/** Same-origin API calls with the page's session (writes must carry Origin). */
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
    del: async (path: string) =>
      expect((await request.delete(`/api/v1${path}`, { headers })).ok()).toBe(true),
  };
}

test.use({ storageState: STORAGE_STATE });

test('another tab’s changes appear in an open folder without reloading', async ({
  context,
  baseURL,
}) => {
  const api = client(context.request, baseURL!);
  const [space] = (await api.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const name = unique('Live folder');
  const { id: folderId } = await api.post<{ id: string }>('/files/folders', {
    spaceId: space!.id,
    name,
  });

  const watching = await context.newPage();
  await watching.goto(`/files?folder=${folderId}`);
  await expect(watching.locator('.crumbs [aria-current="page"]')).toHaveText(name);
  await expect(watching.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();

  // Another tab adds a folder through the UI.
  const other = await context.newPage();
  await other.goto(`/files?folder=${folderId}`);
  await other.getByRole('button', { name: 'New', exact: true }).click();
  await other.getByRole('menuitem', { name: 'New folder' }).click();
  await other.getByRole('dialog').getByLabel('Name', { exact: true }).fill('From the other tab');
  await other.getByRole('button', { name: 'Create' }).click();
  await expect(tile(watching, 'From the other tab')).toBeVisible();

  // …renames the open folder itself: the breadcrumb follows.
  const renamed = `${name} (renamed)`;
  await api.patch(`/files/${folderId}`, { name: renamed });
  await expect(watching.locator('.crumbs [aria-current="page"]')).toHaveText(renamed);

  // …and trashes it: the open page says so instead of showing stale contents.
  await api.post(`/files/${folderId}/trash`, {});
  await expect(
    watching.getByRole('heading', { name: 'This folder is no longer available' }),
  ).toBeVisible();
});

test('a shared folder updates live for the recipient, and unsharing takes effect at once', async ({
  page,
  browser,
  baseURL,
}) => {
  // The owner is the e2e administrator; the recipient is the regular e2e user.
  const ownerContext = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const owner = client(ownerContext.request, baseURL!);
  const recipient = client(page.request, baseURL!);
  const me = await recipient.get<{ user: { id: string } }>('/auth/session');
  const [space] = (await owner.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const name = unique('Team plans');
  const { id: folderId } = await owner.post<{ id: string }>('/files/folders', {
    spaceId: space!.id,
    name,
  });

  // The recipient has "Shared with me" open when the share arrives.
  await page.goto('/files?view=shared');
  await expect(page.locator('.empty-state, .tile').first()).toBeVisible();
  const { grantId } = await owner.post<{ grantId: string }>(`/access/files.node/${folderId}`, {
    principalType: 'user',
    principalId: me.user.id,
    role: 'viewer',
  });
  await expect(tile(page, name)).toBeVisible();

  // They open it; the owner adds something.
  await tile(page, name).click();
  await expect(page.locator('.crumbs [aria-current="page"]')).toHaveText(name);
  await owner.post('/files/folders', { spaceId: space!.id, parentId: folderId, name: 'Q3 budget' });
  await expect(tile(page, 'Q3 budget')).toBeVisible();

  // The owner stops sharing: the open folder closes for the recipient right away.
  await owner.del(`/access/grants/${grantId}`);
  await expect(
    page.getByRole('heading', { name: 'This folder is no longer available' }),
  ).toBeVisible();
  await expect(tile(page, 'Q3 budget')).toBeHidden();

  await ownerContext.close();
});

test('photos uploaded elsewhere appear in an open library, thumbnails included', async ({
  page,
  context,
  baseURL,
  browserName,
}) => {
  test.setTimeout(90_000);
  const api = client(context.request, baseURL!);
  const [space] = (await api.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  await page.goto('/photos');
  await expect(page.locator('.timeline, .empty-state').first()).toBeVisible();

  // Another device uploads straight into the library.
  const name = `live-${browserName}-${randomBytes(3).toString('hex')}.png`;
  const bytes = Buffer.concat([
    readFileSync(join(import.meta.dirname, 'fixtures', 'desert-road.png')),
    randomBytes(16),
  ]);
  const qs = new URLSearchParams({ spaceId: space!.id, name });
  const res = await context.request.put(`/api/v1/media/upload?${qs.toString()}`, {
    data: bytes,
    headers: { 'content-type': 'image/png', origin: new URL(baseURL!).origin },
  });
  expect(res.ok(), await res.text()).toBe(true);

  const item = page.locator('.ph-tile', {
    has: page.getByRole('button', { name: new RegExp(`^${name}`) }),
  });
  await expect(item).toBeVisible({ timeout: 20_000 });
  // The worker renders the thumbnail; the open page picks it up by itself.
  await expect(item.locator('img')).toHaveAttribute('src', /rendition\/thumb\?v=/, {
    timeout: 60_000,
  });
});
