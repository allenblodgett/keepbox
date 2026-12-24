import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_STATE, CREDENTIALS_FILE, STORAGE_STATE } from './global-setup';

/** Fixture copies with unique bytes (the library keeps one copy of identical content). */
function uniqueFixtures(count: number, tag: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-e2e-people-'));
  return Array.from({ length: count }, (_, i) => {
    const source = i % 2 ? 'mountain-morning.png' : 'desert-road.png';
    const path = join(dir, `face-${tag}-${i + 1}.png`);
    writeFileSync(
      path,
      Buffer.concat([readFileSync(join(import.meta.dirname, 'fixtures', source)), randomBytes(16)]),
    );
    return path;
  });
}

const toast = (page: Page, text: string | RegExp) => page.locator('.toast', { hasText: text });

/**
 * People (CLOUD-44), end to end. The fixtures have no real faces, so after
 * the library is scanned the test account's pictures are given synthetic
 * faces (one made-up person), then: the person appears, gets a name,
 * "Is this …?" is answered, faces show in the viewer, "Not them" works.
 * Also: Add to album from the viewer.
 *
 * The installation switch is shared with the dev stack: this test may turn
 * it on, never off (off forgets every face on the installation).
 */
test('people: recognise, name, confirm and correct', async ({ page, browser, browserName }) => {
  test.setTimeout(180_000);
  // Both browsers share one account: run the face journey once (Firefox).
  test.skip(browserName !== 'firefox', 'shares one test account; runs in Firefox');

  // An administrator allows face recognition on the installation (if it isn't already).
  const adminContext = await browser.newContext({ storageState: ADMIN_STATE });
  const admin = await adminContext.newPage();
  await admin.goto('/admin/photos');
  const allow = admin.getByLabel('Allow face recognition on this installation');
  await expect(allow).toBeVisible();
  if (!(await allow.isChecked())) {
    await allow.check();
    await expect(toast(admin, 'Face recognition allowed')).toBeVisible();
  }
  await adminContext.close();

  const context = await browser.newContext({ storageState: STORAGE_STATE });
  page = await context.newPage();

  // Pictures first, so their previews exist when the library is scanned.
  await page.goto('/photos');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await (await chooser).setFiles(uniqueFixtures(7, browserName));
  await expect(page.locator('.upload-panel')).toContainText('7 uploads complete');

  // Off by default; the owner turns it on, and the library is scanned.
  await page.getByRole('link', { name: 'People' }).click();
  await expect(page.getByRole('heading', { name: 'Find the people in your photos' })).toBeVisible();
  await page.getByRole('button', { name: 'Turn on face recognition' }).click();
  await expect(toast(page, 'Face recognition is on')).toBeVisible();
  await expect(async () => {
    await page.reload();
    await expect(page.getByText(/Looking for faces/)).toHaveCount(0, { timeout: 2_000 });
    await expect(page.getByRole('heading', { name: 'No people yet' })).toBeVisible({
      timeout: 2_000,
    });
  }).toPass({ timeout: 90_000 });

  // Synthetic faces (the fixtures are landscapes), grouped as the worker would.
  const { email } = JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8')) as { email: string };
  execFileSync('node', ['--env-file-if-exists=../../.env', 'scripts/e2e-user.ts', 'faces', email], {
    cwd: join(import.meta.dirname, '../../api'),
    stdio: 'inherit',
  });

  // One new (unnamed) person in six photos; give them a name.
  await page.reload();
  const people = page.getByRole('list', { name: 'People' });
  await expect(people.getByRole('link')).toHaveCount(1);
  await expect(people.getByRole('link')).toContainText('6 photos');
  await people.getByRole('link', { name: /Add a name/ }).click();
  await expect(page.locator('.ph-tile')).toHaveCount(6);
  await page.getByLabel('Name').fill('Jordan Example');
  await page.getByLabel('Name').press('Enter');
  await expect(page.getByLabel('Name')).toHaveValue('Jordan Example');

  // The less certain seventh face: "Is this Jordan Example?" Yes.
  await page.getByRole('link', { name: 'All people' }).click();
  const question = page.getByRole('region', { name: 'Is this the same person?' });
  await expect(question.getByRole('heading', { name: 'Is this Jordan Example?' })).toBeVisible();
  await question.getByRole('button', { name: 'Yes' }).click();
  await expect(question).toHaveCount(0);
  await expect(people.getByRole('link', { name: /Jordan Example/ })).toContainText('7 photos');

  // In the viewer: who's in the picture, and "Not them" takes a face out.
  await people.getByRole('link', { name: /Jordan Example/ }).click();
  await page.locator('.ph-tile').first().getByRole('button').first().click();
  const viewer = page.getByRole('dialog').filter({ has: page.locator('.viewer-stage') });
  if (!(await viewer.getByRole('complementary', { name: 'Details' }).isVisible())) {
    await viewer.getByRole('button', { name: 'Info' }).click();
  }
  const details = viewer.getByRole('complementary', { name: 'Details' });
  await expect(details.getByRole('link', { name: 'Jordan Example' })).toBeVisible();
  await expect(details.locator('.face-thumb')).toHaveJSProperty('naturalWidth', 96);
  await details.getByRole('link', { name: 'Jordan Example' }).hover();
  await expect(viewer.locator('.face-box')).toBeVisible();

  // Add to album, straight from the viewer: the dialog sits above it.
  const album = `E2E faces ${randomBytes(3).toString('hex')}`;
  await viewer.getByRole('button', { name: 'Add to album' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add 1 item to an album' });
  await dialog.getByLabel('New album name').fill(album);
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(toast(page, `Created “${album}”`)).toBeVisible();
  await expect(details.getByRole('link', { name: album })).toBeVisible();
  await expect(viewer).toBeVisible();

  await details.getByRole('button', { name: 'Not Jordan Example' }).click();
  await details.getByRole('button', { name: 'Add a name' }).click();

  // Naming a face offers the people already named: pick one from the list.
  await details.getByRole('combobox', { name: 'Who is this?' }).fill('jor');
  const option = details.getByRole('option', { name: /Jordan Example/ });
  await expect(option).toBeVisible();
  await expect(option.locator('img')).toHaveJSProperty('naturalWidth', 64);
  await option.click();
  await expect(details.getByRole('link', { name: 'Jordan Example' })).toBeVisible();

  // The name goes to that person's photos, closing the viewer.
  await details.getByRole('link', { name: 'Jordan Example' }).click();
  await expect(page).toHaveURL(/\/photos\/people\/[0-9a-f-]+$/);
  await expect(viewer).toBeHidden();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Jordan Example');

  // Turning it off forgets the library's faces.
  await page.goto('/photos/people');
  await page.getByRole('button', { name: 'Turn off face recognition for this library' }).click();
  await page.getByRole('button', { name: 'Turn off and forget faces' }).click();
  await expect(page.getByRole('heading', { name: 'Find the people in your photos' })).toBeVisible();
  await context.close();
});
