import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/** Extensions (CLOUD-55), with the example in examples/extensions/word-count. */
const here = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = join(here, '../../../examples/extensions/word-count');
const SDK = join(here, '../public/extensions/sdk/v1.js');
const TYPES: Record<string, string> = {
  html: 'text/html',
  js: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
};

// Each browser's run installs its own copy, so names are tagged.
const tag = randomBytes(2).toString('hex');
let server: Server;
let base: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const name = (req.url ?? '/').split('?')[0]!.slice(1);
    try {
      let body: string = readFileSync(
        name === 'sdk-v1.js' ? SDK : join(EXAMPLE, name.replace(/\.\./g, '')),
        'utf8',
      );
      if (name === 'manifest.json') {
        const m = JSON.parse(body) as Record<string, unknown> & {
          contributes: Record<string, { title: string }[]>;
        };
        m.id = `org.cloud.examples.wordcount${tag}`;
        m.name = `Word count ${tag}`;
        for (const list of Object.values(m.contributes))
          for (const c of list) c.title = `${c.title} ${tag}`;
        body = JSON.stringify(m);
      }
      res
        .writeHead(200, { 'content-type': TYPES[name.split('.').pop()!] ?? 'text/plain' })
        .end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.afterAll(async ({ playwright, baseURL }) => {
  server.close();
  // Remove this run's copy even if the test failed halfway.
  const admin = await playwright.request.newContext({
    storageState: ADMIN_STATE,
    baseURL: baseURL!,
  });
  const installed = (await (await admin.get('/api/v1/admin/extensions')).json()) as {
    id: string;
    extensionId: string;
  }[];
  for (const e of installed.filter((x) => x.extensionId === `org.cloud.examples.wordcount${tag}`))
    await admin.delete(`/api/v1/admin/extensions/${e.id}`, {
      headers: { origin: new URL(baseURL!).origin },
    });
  await admin.dispose();
});

test.use({ storageState: STORAGE_STATE });

test('an administrator installs an extension; people approve it once and use all three extension points', async ({
  page,
  browser,
}) => {
  // ---- install ----
  const adminContext = await browser.newContext({ storageState: ADMIN_STATE });
  const admin = await adminContext.newPage();
  await admin.goto('/admin/extensions');
  await admin.getByRole('button', { name: 'Add an extension' }).click();
  const form = admin.getByRole('form', { name: 'Add an extension' });
  await form.getByLabel('Manifest address').fill(`${base}/manifest.json`);
  await form.getByRole('checkbox', { name: /own network/ }).check();
  await form.getByRole('button', { name: 'Review' }).click();
  const review = admin.getByRole('region', { name: `Install Word count ${tag}` });
  await expect(review).toContainText('Read files and folders');
  await expect(review).toContainText(`Open with: Word count ${tag}`);
  await review.getByRole('button', { name: 'Install' }).click();
  await expect(admin.getByRole('region', { name: `Word count ${tag}` })).toBeVisible();

  // ---- a text file to work with ----
  const origin = new URL(page.url() === 'about:blank' ? 'http://localhost:3000' : page.url())
    .origin;
  const [space] = (
    (await (await page.request.get('/api/v1/spaces')).json()) as { id: string; kind: string }[]
  ).filter((s) => s.kind === 'personal');
  const { id: folderId } = (await (
    await page.request.post('/api/v1/files/folders', {
      data: { spaceId: space!.id, name: `Extension test ${tag}` },
      headers: { origin },
    })
  ).json()) as { id: string };
  await page.request.put(
    `/api/v1/files/content?spaceId=${space!.id}&parentId=${folderId}&name=notes.txt`,
    {
      data: 'one two three four five\nsix',
      headers: { origin, 'content-type': 'text/plain' },
    },
  );
  await page.goto(`/files?folder=${folderId}`);
  const tile = page.locator('.tile', { hasText: 'notes.txt' });

  // ---- Open with…: approve once, then the extension reads the file ----
  await tile.click({ button: 'right' });
  await page.getByRole('menuitem', { name: `Open with Word count ${tag}` }).click();
  const view = page.getByRole('dialog', { name: `Word count ${tag}: notes.txt` });
  const consent = view.getByRole('dialog', { name: `Allow Word count ${tag}?` });
  await expect(consent).toContainText('Read files and folders');
  await consent.getByRole('button', { name: 'Allow', exact: true }).click();
  const viewFrame = view.frameLocator('iframe');
  await expect(viewFrame.locator('.stats')).toContainText('6words');
  await expect(viewFrame.locator('pre')).toHaveText('one two three four five\nsix');
  await view.getByRole('button', { name: 'Close' }).click();
  await expect(view).toHaveCount(0);

  // ---- a sidebar panel: no second approval ----
  await tile.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Comments' }).click();
  const details = page.getByRole('complementary', { name: 'Details of notes.txt' });
  await details.getByRole('tab', { name: `Stats ${tag}` }).click();
  await expect(details.frameLocator('iframe').locator('.stats')).toContainText('2lines');
  await details.getByRole('button', { name: 'Close details' }).click();

  // ---- an item action, which closes itself and shows a message ----
  await tile.click({ button: 'right' });
  await page.getByRole('menuitem', { name: `Count words ${tag}` }).click();
  const dialog = page.getByRole('dialog', { name: `Count words ${tag} · Word count ${tag}` });
  const actionFrame = dialog.frameLocator('iframe');
  await expect(actionFrame.locator('#out')).toContainText('6 words in 1 file(s)');
  await actionFrame.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(`Word count ${tag}: 6 words`)).toBeVisible();

  // ---- it shows under Connected apps; removing it takes it away ----
  await page.goto('/account/security');
  await expect(page.getByRole('region', { name: 'Connected apps' })).toContainText(
    `Word count ${tag}`,
  );
  const installed = (await (await admin.request.get('/api/v1/admin/extensions')).json()) as {
    id: string;
    extensionId: string;
  }[];
  const mine = installed.find((e) => e.extensionId === `org.cloud.examples.wordcount${tag}`)!;
  const adminOrigin = new URL(admin.url()).origin;
  expect(
    (
      await admin.request.delete(`/api/v1/admin/extensions/${mine.id}`, {
        headers: { origin: adminOrigin },
      })
    ).ok(),
  ).toBe(true);
  await page.goto(`/files?folder=${folderId}`);
  await tile.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: `Open with Word count ${tag}` })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.request.post(`/api/v1/files/${folderId}/trash`, { headers: { origin } });
  await adminContext.close();
});
