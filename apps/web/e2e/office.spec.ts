import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

/** Local Collabora CODE (see docs: `colima` + `collabora/code`); the test skips without it. */
const CODE = process.env.E2E_OFFICE_URL ?? 'http://127.0.0.1:9980';
/** Keepbox's API as CODE (in its container) reaches it. */
const WOPI = process.env.E2E_OFFICE_WOPI_URL ?? 'http://host.lima.internal:4000';

const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });

test.use({ storageState: STORAGE_STATE });

/**
 * Office documents through a real WOPI office server (CLOUD-28): an admin
 * connects Collabora; a .docx in Files opens in it, an edit is saved back as
 * a new version, and someone it's shared with read-only gets view mode.
 */
test('a Word document opens in the office server, saves as a version, and is read-only for viewers', async ({
  page,
  browser,
  browserName,
}) => {
  test.setTimeout(180_000);
  test.skip(browserName !== 'firefox', 'one office journey is enough (Firefox)');
  const up = await fetch(`${CODE}/hosting/discovery`).then(
    (r) => r.ok,
    () => false,
  );
  test.skip(!up, `no office server at ${CODE}`);

  // An admin connects the office server.
  const adminContext = await browser.newContext({ storageState: ADMIN_STATE });
  const admin = await adminContext.newPage();
  await admin.goto('/admin/office');
  await admin.getByLabel('Office server address').fill(CODE);
  await admin.getByText('Advanced').click();
  await admin.getByLabel('Keepbox’s address for the office server (optional)').fill(WOPI);
  await admin.getByRole('button', { name: /Connect|Save/ }).click();
  await expect(admin.getByRole('status').filter({ hasText: 'Connected to' })).toBeVisible();

  // Upload a .docx and open it: it opens in the editor, under Keepbox's header.
  const name = `Quarterly plan ${browserName}-${randomBytes(3).toString('hex')}.docx`;
  const path = join(mkdtempSync(join(tmpdir(), 'cloud-e2e-office-')), name);
  copyFileSync(join(import.meta.dirname, 'fixtures', 'quarterly-plan.docx'), path);
  await page.goto('/files');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles(path);
  await tile(page, name).click();
  const editor = page.getByRole('dialog', { name });
  await expect(editor).toBeVisible();
  await expect(editor.getByText('View only')).toHaveCount(0);
  const doc = editor.frameLocator('iframe');
  // Collabora draws the document on a canvas once loaded.
  await expect(
    doc.locator('#document-container canvas, .leaflet-canvas-container canvas').first(),
  ).toBeVisible({
    timeout: 60_000,
  });

  // Collabora's first-run tour, if it shows.
  const skip = doc.getByRole('button', { name: 'Skip' });
  await skip.waitFor({ timeout: 15_000 }).then(
    () => skip.click(),
    () => {},
  );

  // Type, save (Ctrl+S): Keepbox records a new version.
  await doc
    .locator('#document-container')
    .first()
    .click({ position: { x: 300, y: 160 } });
  await page.keyboard.type(' Edited in Keepbox.');
  await page.keyboard.press('ControlOrMeta+s');
  await page.waitForTimeout(3000);
  await editor.getByRole('button', { name: 'Close' }).click();
  await expect(editor).toHaveCount(0);
  // The save reaches Keepbox as version 2 (each check starts from a fresh page).
  await expect(async () => {
    await page.reload();
    await tile(page, name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Version history' }).click();
    const versions = page.getByRole('dialog', { name: 'Version history' });
    await expect(versions.getByRole('listitem')).toHaveCount(2, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await page.keyboard.press('Escape');

  // Shared read-only with the admin: they get the viewer, not the editor.
  await tile(page, name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Share…' }).click();
  const share = page.getByRole('dialog', { name: `Share “${name}”` });
  await share.getByLabel('Add people or groups').fill('E2E Admin');
  await share.getByRole('option', { name: /E2E Admin/ }).click();
  await share.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(share.locator('.share-list').first()).toContainText('E2E Admin');
  await page.keyboard.press('Escape');

  await admin.goto('/files?view=shared');
  await tile(admin, name).click();
  const adminEditor = admin.getByRole('dialog', { name });
  await expect(adminEditor.getByText('View only')).toBeVisible();
  await expect(
    adminEditor
      .frameLocator('iframe')
      .locator('#document-container canvas, .leaflet-canvas-container canvas')
      .first(),
  ).toBeVisible({ timeout: 60_000 });
  await adminContext.close();
});

/** One file from a zip (Office files are zips): enough to read word/document.xml. */
function unzipEntry(zip: Buffer, name: string): string | null {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return null;
  let p = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < zip.readUInt16LE(eocd + 10); i++) {
    const method = zip.readUInt16LE(p + 10);
    const size = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const local = zip.readUInt32LE(p + 42);
    const entry = zip.subarray(p + 46, p + 46 + nameLen).toString();
    if (entry === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString();
    }
    p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return null;
}

/** Waits for Collabora to draw the document, then dismisses its first-run tour. */
async function editorReady(page: Page, name: string) {
  const editor = page.getByRole('dialog', { name });
  const doc = editor.frameLocator('iframe');
  await expect(
    doc.locator('#document-container canvas, .leaflet-canvas-container canvas').first(),
  ).toBeVisible({
    timeout: 60_000,
  });
  const skip = doc.getByRole('button', { name: 'Skip' });
  await skip.waitFor({ timeout: 15_000 }).then(
    () => skip.click(),
    () => {},
  );
  return { editor, doc };
}

/**
 * New documents, templates and recent documents (CLOUD-29), and two people
 * editing one document at the same time (CLOUD-28): both edits end up in
 * the saved file.
 */
test('new documents and templates; two people edit one document together', async ({
  page,
  browser,
  browserName,
}) => {
  test.setTimeout(240_000);
  test.skip(browserName !== 'firefox', 'one office journey is enough (Firefox)');
  const up = await fetch(`${CODE}/hosting/discovery`).then(
    (r) => r.ok,
    () => false,
  );
  test.skip(!up, `no office server at ${CODE}`);
  const tag = randomBytes(3).toString('hex');

  // A blank document from New → Document opens in the editor.
  await page.goto('/files');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Document' }).click();
  const blank = page.getByRole('dialog', { name: /^New document( \(\d+\))?\.(docx|odt)$/ });
  await expect(blank).toBeVisible();
  await expect(
    blank
      .frameLocator('iframe')
      .locator('#document-container canvas, .leaflet-canvas-container canvas')
      .first(),
  ).toBeVisible({ timeout: 60_000 });
  await blank.getByRole('button', { name: 'Close' }).click();

  // A template: anything in a "Templates" folder at the top of My files.
  if (!(await tile(page, 'Templates').count())) {
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await page.getByRole('menuitem', { name: 'New folder' }).click();
    await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill('Templates');
    await page.getByRole('button', { name: 'Create' }).click();
  }
  await tile(page, 'Templates').click();
  const template = join(mkdtempSync(join(tmpdir(), 'cloud-e2e-tpl-')), `Plan template ${tag}.docx`);
  copyFileSync(join(import.meta.dirname, 'fixtures', 'quarterly-plan.docx'), template);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Upload files' }).click();
  await (await chooser).setFiles(template);
  await expect(tile(page, `Plan template ${tag}.docx`)).toBeVisible();
  await page.getByRole('link', { name: 'My files' }).click();

  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: 'From template…' }).click();
  const picker = page.getByRole('dialog', { name: 'New from a template' });
  await picker.getByRole('button', { name: `Plan template ${tag}.docx` }).click();
  const docName = `Team plan ${tag}`;
  await picker.getByLabel('Name').fill(docName);
  await picker.getByRole('button', { name: 'Create' }).click();
  const { editor: aliceEditor, doc: aliceDoc } = await editorReady(page, `${docName}.docx`);

  // Recent documents lists it.
  await aliceEditor.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('link', { name: 'Recent documents' }).click();
  await expect(tile(page, `${docName}.docx`)).toBeVisible();

  // Share it with the admin, who can edit too.
  await page.getByRole('link', { name: 'My files' }).click();
  await tile(page, `${docName}.docx`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Share…' }).click();
  const share = page.getByRole('dialog', { name: `Share “${docName}.docx”` });
  await share.getByLabel('Add people or groups').fill('E2E Admin');
  await share.getByRole('option', { name: /E2E Admin/ }).click();
  await share.getByLabel('Permission').selectOption('editor');
  await share.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(share.locator('.share-list').first()).toContainText('E2E Admin');
  await page.keyboard.press('Escape');

  // Both open it at the same time and type.
  await tile(page, `${docName}.docx`).click();
  const alice = await editorReady(page, `${docName}.docx`);
  const adminContext = await browser.newContext({ storageState: ADMIN_STATE });
  const admin = await adminContext.newPage();
  await admin.goto('/files?view=shared');
  await tile(admin, `${docName}.docx`).click();
  const other = await editorReady(admin, `${docName}.docx`);
  await expect(other.editor.getByText('View only')).toHaveCount(0);

  await alice.doc
    .locator('#document-container')
    .first()
    .click({ position: { x: 300, y: 160 } });
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(` Alpha-${tag}`);
  await other.doc
    .locator('#document-container')
    .first()
    .click({ position: { x: 300, y: 160 } });
  await admin.keyboard.press('ControlOrMeta+End');
  await admin.keyboard.press('Enter');
  await admin.keyboard.type(`Bravo-${tag}`);
  await page.keyboard.press('ControlOrMeta+s');

  // The saved file holds both people's words.
  await expect(async () => {
    await admin.keyboard.press('ControlOrMeta+s');
    const list = await page.request.get('/api/v1/office/recent');
    const node = ((await list.json()) as { id: string; name: string }[]).find(
      (n) => n.name === `${docName}.docx`,
    )!;
    const file = await page.request.get(`/api/v1/files/${node.id}/content`);
    const xml = unzipEntry(Buffer.from(await file.body()), 'word/document.xml') ?? '';
    expect(xml).toContain(`Alpha-${tag}`);
    expect(xml).toContain(`Bravo-${tag}`);
  }).toPass({ timeout: 60_000, intervals: [3_000] });
  void aliceDoc;
  await adminContext.close();
});
