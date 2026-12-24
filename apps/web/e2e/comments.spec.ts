import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/**
 * Comments and @mentions (CLOUD-47), between two people, live: the owner of a
 * folder (the e2e admin) and someone it's shared with (the e2e user).
 */

const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });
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

test('two people discuss a shared folder, with an @mention, live', async ({
  page,
  browser,
  baseURL,
}) => {
  const ownerContext = await browser.newContext({ storageState: ADMIN_STATE, baseURL: baseURL! });
  const ownerPage = await ownerContext.newPage();
  const owner = client(ownerContext.request, baseURL!);
  const me = await client(page.request, baseURL!).get<{ user: { id: string } }>('/auth/session');
  const [space] = (await owner.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const name = unique('Launch plan');
  const { id: folderId } = await owner.post<{ id: string }>('/files/folders', {
    spaceId: space!.id,
    name,
  });
  await owner.post(`/access/files.node/${folderId}`, {
    principalType: 'user',
    principalId: me.user.id,
    role: 'commenter',
  });

  // The owner has My files open; no comments yet, so no badge.
  await ownerPage.goto('/files');
  await expect(tile(ownerPage, name)).toBeVisible();
  await expect(tile(ownerPage, name).locator('.comment-badge')).toHaveCount(0);

  // The recipient opens the folder's comments from Shared with me and writes one.
  await page.goto('/files?view=shared');
  await tile(page, name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Comments' }).click();
  const panel = page.getByRole('complementary', { name: `Details of ${name}` });
  await expect(panel.getByText('No comments yet.')).toBeVisible();
  await panel.getByRole('combobox', { name: 'Write a comment' }).fill('Can we review this Friday?');
  await panel.getByRole('combobox', { name: 'Write a comment' }).press('Enter');
  await expect(panel.locator('.comment-body')).toHaveText(['Can we review this Friday?']);

  // The owner's listing shows an unread badge without reloading.
  const badge = tile(ownerPage, name).locator('.comment-badge.unread');
  await expect(badge).toHaveText('1');
  await badge.click();
  const ownerPanel = ownerPage.getByRole('complementary', { name: `Details of ${name}` });
  await expect(ownerPanel.locator('.comment-new-divider')).toBeVisible();
  await expect(ownerPanel.locator('.comment-body')).toHaveText(['Can we review this Friday?']);

  // The owner replies, mentioning the recipient picked from the suggestions.
  const box = ownerPanel.getByRole('combobox', { name: 'Write a comment' });
  await box.pressSequentially('Sure, @E2E');
  const suggestion = ownerPanel.getByRole('option', { name: /E2E Tester/ });
  await expect(suggestion).toBeVisible();
  // Only people who can see the folder are offered: never the owner themselves.
  await expect(ownerPanel.getByRole('option', { name: /E2E Admin/ })).toHaveCount(0);
  await box.press('Enter'); // picks the highlighted person
  await box.pressSequentially('see you then');
  await box.press('Enter'); // sends
  await expect(ownerPanel.locator('.comment-body').nth(1)).toHaveText(
    'Sure, @E2E Tester see you then',
  );

  // The recipient sees it arrive, with their own mention highlighted.
  await expect(panel.locator('.comment-body')).toHaveCount(2);
  await expect(panel.locator('.mention.me')).toHaveText('@E2E Tester');

  // The recipient edits their comment, then deletes it.
  const first = panel.locator('.comment').first();
  await first.getByRole('button', { name: /Actions for E2E Tester comment/ }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const edit = first.getByRole('combobox', { name: 'Edit comment' });
  await edit.fill('Can we review this Thursday instead?');
  await edit.press('Enter');
  await expect(first.locator('.comment-body')).toHaveText('Can we review this Thursday instead?');
  await expect(first.locator('.comment-edited')).toBeVisible();
  await expect(ownerPanel.locator('.comment-body').first()).toHaveText(
    'Can we review this Thursday instead?',
  );

  await first.getByRole('button', { name: /Actions for E2E Tester comment/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await first.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(panel.locator('.comment-body')).toHaveText(['Sure, @E2E Tester see you then']);
  await expect(ownerPanel.locator('.comment-body')).toHaveText(['Sure, @E2E Tester see you then']);

  await ownerContext.close();
});

test('photos can be discussed in the viewer', async ({ page, context, baseURL, browserName }) => {
  test.setTimeout(90_000);
  const api = client(context.request, baseURL!);
  const [space] = (await api.get<{ id: string; kind: string }[]>('/spaces')).filter(
    (s) => s.kind === 'personal',
  );
  const name = `comment-${browserName}-${randomBytes(3).toString('hex')}.png`;
  const qs = new URLSearchParams({ spaceId: space!.id, name });
  const res = await context.request.put(`/api/v1/media/upload?${qs.toString()}`, {
    data: Buffer.concat([
      readFileSync(join(import.meta.dirname, 'fixtures', 'mountain-morning.png')),
      randomBytes(16),
    ]),
    headers: { 'content-type': 'image/png', origin: new URL(baseURL!).origin },
  });
  expect(res.ok(), await res.text()).toBe(true);

  await page.goto('/photos');
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).click();
  const viewer = page.locator('.viewer');
  await expect(viewer).toBeVisible();
  if (!(await viewer.locator('.info-panel').isVisible()))
    await viewer.getByRole('button', { name: 'Info' }).click();
  const info = viewer.locator('.info-panel');
  const box = info.getByRole('combobox', { name: 'Write a comment' });
  await box.fill('The light on the ridge!');
  // Typing in the box doesn't step to the next photo.
  await box.press('ArrowRight');
  await box.press('Enter');
  await expect(info.locator('.comment-body')).toHaveText(['The light on the ridge!']);
});
