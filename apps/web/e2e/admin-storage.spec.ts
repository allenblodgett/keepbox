import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_STATE, STORAGE_STATE } from './global-setup';

// Garage credentials for a real connection test (see README: Garage via Homebrew).
const env = parseEnv(readFileSync(join(import.meta.dirname, '../../../.env'), 'utf8'));
const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);

test.describe('as a regular user', () => {
  test.use({ storageState: STORAGE_STATE });

  test('there is no administration menu, and the page is off limits', async ({ page }) => {
    await page.goto('/files');
    await expect(page.getByRole('link', { name: 'My files' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Storage' })).toHaveCount(0);
    await page.goto('/admin/storage');
    await expect(page).toHaveURL(/\/files/);
  });
});

test.describe('as an administrator', () => {
  test.use({ storageState: ADMIN_STATE });

  async function fillGarage(page: Page, secret: string) {
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Endpoint URL', { exact: true }).fill(env.S3_ENDPOINT!);
    await dialog
      .getByLabel('Bucket', { exact: true })
      .fill(env.TEST_S3_FILES_BUCKET ?? 'cloud-test-files');
    await dialog.getByLabel('Region', { exact: true }).fill(env.S3_REGION ?? 'garage');
    await dialog.getByLabel('Access key ID', { exact: true }).fill(env.S3_ACCESS_KEY_ID!);
    await dialog.getByLabel('Secret access key', { exact: true }).fill(secret);
  }

  test('adds an S3 pool only after its connection test passes, then routes a space to it', async ({
    page,
    browserName,
  }) => {
    test.skip(!env.S3_ENDPOINT || !env.S3_ACCESS_KEY_ID, 'needs Garage credentials in .env');
    const name = `E2E Garage ${browserName}`;
    const id = `e2e-garage-${browserName}`;

    await page.goto('/files');
    await page.getByRole('link', { name: 'Storage' }).click();
    await expect(page.getByRole('heading', { name: 'Storage', level: 1 })).toBeVisible();
    await expect(page.getByRole('article', { name: 'Built-in storage' })).toContainText('Default');

    await page.getByRole('button', { name: 'Add storage' }).click();
    await page.getByRole('button', { name: /^Garage/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name', { exact: true }).fill(name);
    await expect(dialog.getByLabel('ID', { exact: true })).toHaveValue(id);

    // A wrong secret: the test shows exactly where it failed, and nothing is saved.
    await fillGarage(page, 'definitely-wrong');
    await dialog.getByRole('button', { name: 'Add storage' }).click();
    await expect(dialog.locator('.probe li[data-state="failed"]')).toHaveCount(1);
    await expect(dialog.getByRole('alert')).toContainText('Connection test failed');

    // The right one: every step passes, then it's saved.
    await dialog.getByLabel('Secret access key', { exact: true }).fill(env.S3_SECRET_ACCESS_KEY!);
    await dialog.getByRole('button', { name: 'Test connection' }).click();
    await expect(dialog.locator('.probe li[data-state="ok"]')).toHaveCount(5);
    await dialog.getByRole('button', { name: 'Add storage' }).click();
    await expect(page.locator('.toast', { hasText: `Added “${name}”` })).toBeVisible();

    const card = page.getByRole('article', { name });
    await expect(card).toContainText('Connected');
    await expect(card).toContainText(`••••${env.S3_ACCESS_KEY_ID!.slice(-4)}`);
    await expect(page.locator('body')).not.toContainText(env.S3_SECRET_ACCESS_KEY!);

    // Route the admin's own space to it, then upload: the card counts the object.
    await page.getByRole('searchbox', { name: 'Find a person or space' }).fill('E2E Admin');
    const select = page.getByRole('combobox', { name: 'Storage for E2E Admin' });
    await select.selectOption({ label: name });
    await expect(page.locator('.toast', { hasText: `now go to ${name}` })).toBeVisible();

    await page.getByRole('link', { name: 'My files' }).click();
    await page.getByRole('button', { name: 'New', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Upload files' }).click();
    await (await chooser).setFiles(fixture('meeting-notes.txt'));
    await expect(page.locator('.tile', { hasText: 'meeting-notes.txt' })).toBeVisible();

    await page.getByRole('link', { name: 'Storage' }).click();
    await expect(card).toContainText('1 object');

    // Moving the space back affects new files only; the old one stays in the pool.
    await page.getByRole('searchbox', { name: 'Find a person or space' }).fill('E2E Admin');
    await select.selectOption({ label: 'Default (Built-in storage)' });
    await expect(page.locator('.toast', { hasText: 'now go to the default' })).toBeVisible();
    // So the pool still holds a file, and can't be removed (the teardown cleans it up).
    await card.getByRole('button', { name: `Actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Remove…' }).click();
    await expect(page.getByRole('dialog')).toContainText('won’t remove it');
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.locator('.alert.error')).toContainText('still holds');
  });

  test('adds a folder on this server, explaining what is wrong with a path first', async ({
    page,
    browserName,
  }) => {
    const name = `E2E Disk ${browserName}`;
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'keepbox-e2e-disk-')));

    await page.goto('/admin/storage');
    await page.getByRole('button', { name: 'Add storage' }).click();
    await page.getByRole('button', { name: /^Folder on this server/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: 'Add a folder on this server' }),
    ).toBeVisible();
    await dialog.getByLabel('Name', { exact: true }).fill(name);
    await expect(dialog.getByLabel('ID', { exact: true })).toHaveValue(`e2e-disk-${browserName}`);

    // A folder that isn't there: a plain explanation, and nothing is saved.
    await dialog.getByLabel('Folder', { exact: true }).fill(`${folder}-missing`);
    await dialog.getByRole('button', { name: 'Test folder' }).click();
    await expect(dialog.getByRole('alert')).toContainText('doesn’t exist on the server');

    await dialog.getByLabel('Folder', { exact: true }).fill(folder);
    await dialog.getByRole('button', { name: 'Test folder' }).click();
    await expect(dialog.locator('.probe li[data-state="ok"]')).toHaveCount(5);
    await expect(dialog.locator('.probe')).toContainText('Open the folder');
    await dialog.getByRole('button', { name: 'Add storage' }).click();
    await expect(page.locator('.toast', { hasText: `Added “${name}”` })).toBeVisible();

    const card = page.getByRole('article', { name });
    await expect(card).toContainText('Folder on this server');
    await expect(card).toContainText(folder);
    await expect(card).not.toContainText('Access key');

    // It holds nothing yet, so it can be removed; the folder itself stays.
    await card.getByRole('button', { name: `Actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Remove…' }).click();
    await expect(page.getByRole('dialog')).toContainText('Nothing in the folder is deleted');
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(card).toHaveCount(0);
  });
});
