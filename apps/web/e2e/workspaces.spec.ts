import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_STATE, CREDENTIALS_FILE, STORAGE_STATE } from './global-setup';

const MAILPIT = 'http://127.0.0.1:8025';
const toast = (page: Page, text: string | RegExp) => page.locator('.toast', { hasText: text });

test.describe('team spaces', () => {
  test.use({ storageState: STORAGE_STATE });

  test('anyone can create a team space, add members, rename and delete it', async ({
    page,
    browserName,
  }) => {
    const name = `E2E Studio ${browserName}`;
    await page.goto('/files');
    await page.getByRole('button', { name: 'New team space' }).click();
    await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name);
    await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('link', { name, exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );

    await page.getByRole('link', { name: `Settings for ${name}` }).click();
    await expect(page.getByRole('heading', { name: 'Space settings' })).toBeVisible();
    const members = page.locator('.member-list');
    await expect(members).toContainText('E2E Tester');
    await expect(members).toContainText('(you)');

    // Add the admin test user as an editor.
    // The search says when nobody matches, rather than staying silent.
    const search = page.getByLabel('Add people or groups');
    await search.fill('zq');
    await expect(page.getByText('No one on this installation matches “zq”.')).toBeVisible();
    // Then picks with the keyboard.
    await search.fill('E2E Admin');
    await expect(page.getByRole('option', { name: /E2E Admin/ })).toBeVisible();
    await search.press('ArrowDown');
    await search.press('Enter');
    await expect(page.locator('.share-search .chip')).toContainText('E2E Admin');
    await page.getByLabel('Role', { exact: true }).selectOption('editor');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(toast(page, 'Added E2E Admin')).toBeVisible();
    await expect(page.getByLabel('Role for E2E Admin')).toHaveValue('editor');

    await page.getByLabel('Space name').fill(`${name} 2`);
    await page.getByRole('button', { name: 'Rename' }).click();
    await expect(toast(page, 'Renamed')).toBeVisible();
    await expect(
      page.locator('.sidebar').getByRole('link', { name: `${name} 2`, exact: true }),
    ).toBeVisible();

    // Deleting needs the exact name typed.
    await page.getByRole('button', { name: 'Delete space…' }).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Delete space' });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel('Type the space’s name to confirm').fill(`${name} 2`);
    await confirm.click();
    await expect(page).toHaveURL(/\/files/);
    await expect(page.getByRole('link', { name: `${name} 2`, exact: true })).toHaveCount(0);
  });
});

test.describe('administration', () => {
  test.use({ storageState: ADMIN_STATE });

  test('adds a person with a temporary password; they must choose their own, then the admin removes them', async ({
    page,
    browser,
    browserName,
    baseURL,
  }) => {
    const email = `e2e-person-${browserName}-${randomBytes(3).toString('hex')}@cloud.test`;
    await page.goto('/files');
    await page.getByRole('link', { name: 'People' }).click();
    await page.getByRole('button', { name: 'Add person' }).click();
    const add = page.getByRole('dialog');
    await add.getByLabel('Name', { exact: true }).fill('Pat Newcomer');
    await add.getByLabel('Email', { exact: true }).fill(email);
    await add.getByLabel(/temporary password/).check();
    await add.getByRole('button', { name: 'Add person' }).click();
    const password = await page.getByLabel('Temporary password', { exact: true }).inputValue();
    expect(password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.locator('tr', { hasText: email })).toContainText('Temporary password');

    // The newcomer signs in and can't go anywhere until they pick a password.
    const pat = await (
      await browser.newContext({ baseURL: baseURL!, storageState: { cookies: [], origins: [] } })
    ).newPage();
    await pat.goto('/sign-in');
    await pat.getByLabel('Email').fill(email);
    await pat.getByLabel('Password').fill(password);
    await pat.getByRole('button', { name: 'Sign in' }).click();
    await expect(pat.getByRole('heading', { name: 'Choose your password' })).toBeVisible();
    await pat.goto('/files');
    await expect(pat).toHaveURL(/\/change-password/);
    await pat.getByLabel('Temporary password', { exact: true }).fill(password);
    await pat.getByLabel('New password', { exact: true }).fill('a calm green lighthouse');
    await pat.getByLabel('Confirm new password').fill('a calm green lighthouse');
    await pat.getByRole('button', { name: 'Save and continue' }).click();
    await expect(pat.getByRole('link', { name: 'My files' })).toBeVisible();
    await pat.context().close();

    // The admin disables, then deletes them (email typed to confirm).
    await page.reload();
    const row = page.locator('tr', { hasText: email });
    await expect(row).not.toContainText('Temporary password');
    await row.getByRole('button', { name: 'Actions for Pat Newcomer' }).click();
    await page.getByRole('menuitem', { name: 'Disable account' }).click();
    await expect(row).toContainText('Disabled');
    await row.getByRole('button', { name: 'Actions for Pat Newcomer' }).click();
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    await page.getByRole('dialog').getByLabel('Type their email to confirm').fill(email);
    await page.getByRole('dialog').getByRole('button', { name: 'Delete account' }).click();
    await expect(toast(page, 'Deleted Pat Newcomer')).toBeVisible();
    await expect(page.locator('tr', { hasText: email })).toHaveCount(0);

    // It's all on the record.
    await page.getByRole('link', { name: 'Audit log' }).click();
    await page.getByLabel('Show').selectOption('people');
    await expect(page.locator('.activity-list')).toContainText('deleted Pat Newcomer');
  });

  test('creates a group, adds a member as manager, and deletes it', async ({
    page,
    browserName,
  }) => {
    const name = `E2E Crew ${browserName}`;
    await page.goto('/admin/groups');
    await page.getByRole('button', { name: 'New group' }).click();
    await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name);
    await page.getByRole('dialog').getByRole('button', { name: 'Create group' }).click();

    const dialog = page.getByRole('dialog', { name });
    // Other test suites make people named "E2E Tester" too, so pick ours by email.
    const { email } = JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8')) as { email: string };
    await dialog.getByLabel('Add a person').fill(email);
    await dialog.getByRole('option', { name: new RegExp(email.replace(/[.+]/g, '\\$&')) }).click();
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog.locator('.member-list')).toContainText('E2E Tester');
    await dialog.getByLabel('Role for E2E Tester').selectOption('manager');
    await expect(toast(page, 'can now manage the group')).toBeVisible();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByRole('button', { name: new RegExp(`${name}.*1 person`) })).toBeVisible();

    await page.getByRole('button', { name: new RegExp(name) }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete group…' }).click();
    await page
      .getByRole('dialog', { name: `Delete “${name}”?` })
      .getByRole('button', { name: 'Delete group' })
      .click();
    await expect(toast(page, `Deleted “${name}”`)).toBeVisible();
  });

  test('sets up email over SMTP and sends a real test message', async ({ page, browserName }) => {
    const mailpit = await fetch(`${MAILPIT}/api/v1/info`).then(
      (r) => r.ok,
      () => false,
    );
    test.skip(!mailpit, 'needs Mailpit (brew install mailpit)');
    await page.goto('/admin/email');
    const wasOn = await page.getByText(/^Sending through/).isVisible();
    test.skip(wasOn, 'email is already configured on this installation; leaving it alone');

    await page.getByLabel('SMTP server').check();
    await page.getByLabel('Sender address').fill('cloud@example.test');
    await page.getByLabel('Server', { exact: true }).fill('127.0.0.1');
    await page.getByLabel('Security').selectOption('none');
    await page.getByLabel('Port').fill('1025');
    const to = `e2e-mail-${browserName}-${randomBytes(3).toString('hex')}@example.test`;
    await page.getByLabel('Send a test email to').fill(to);
    await page.getByRole('button', { name: 'Send test' }).click();
    await expect(page.locator('.status-banner.ok', { hasText: 'Sent in' })).toBeVisible();
    const found = (await (
      await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)
    ).json()) as {
      messages: { Subject: string }[];
    };
    expect(found.messages[0]?.Subject).toMatch(/^Test email from /);

    await page.getByRole('button', { name: 'Save' }).click();
    await expect(
      page.getByText(/^Sending through SMTP server as cloud@example.test/),
    ).toBeVisible();

    // Leave the installation as we found it.
    await page.getByRole('button', { name: 'Turn off' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
    await expect(page.getByText('Email is off.')).toBeVisible();
  });
});
