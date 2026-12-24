import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

/** Webhooks (CLOUD-53). */
test.use({ storageState: STORAGE_STATE });

test('a webhook is created with a one-time secret, sends a test, logs it, and can be deleted', async ({
  page,
}) => {
  const name = `Hook ${randomBytes(2).toString('hex')}`;
  await page.goto('/account/webhooks');
  await page.getByRole('button', { name: 'Add a webhook' }).click();
  const form = page.getByRole('form', { name: 'New webhook' });
  await form.getByLabel('Name').fill(name);
  await form.getByLabel('Address').fill('https://hooks.example.test/cloud');
  await form.getByRole('checkbox', { name: 'Everything' }).uncheck();
  await form.getByRole('checkbox', { name: /^file\.created/ }).check();
  await form.getByRole('button', { name: 'Create webhook' }).click();

  const card = page.getByRole('listitem', { name });
  await expect(card.locator('input[aria-label="Signing secret"]')).toHaveValue(/^whsec_/);
  await expect(card).toContainText('file.created');

  await card.getByRole('button', { name: 'Send test' }).click();
  await card.getByText('Recent deliveries').click();
  // The worker sends within seconds; this address doesn't exist, so it's retried.
  await expect(card.locator('.delivery-table')).toContainText('ping');
  await expect(card.locator('.delivery-table')).toContainText(/Retrying|Waiting/, {
    timeout: 20_000,
  });

  await card.getByRole('button', { name: `Delete ${name}` }).click();
  await expect(page.getByRole('listitem', { name })).toHaveCount(0);
});
