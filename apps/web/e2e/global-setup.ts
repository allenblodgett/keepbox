import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { firefox, type FullConfig } from '@playwright/test';

const API_DIR = join(import.meta.dirname, '../../api');
export const CREDENTIALS_FILE = join(import.meta.dirname, '.e2e-user.json');
/** Signed-in browser state, shared by all tests (one sign-in per run, well under the rate limit). */
export const STORAGE_STATE = join(import.meta.dirname, '.e2e-state.json');
/** A second throwaway user who is an administrator (admin pages). */
export const ADMIN_STATE = join(import.meta.dirname, '.e2e-admin-state.json');

function userScript(...args: string[]) {
  execFileSync('node', ['--env-file-if-exists=../../.env', 'scripts/e2e-user.ts', ...args], {
    cwd: API_DIR,
    stdio: 'inherit',
  });
}

async function signIn(baseURL: string, email: string, password: string, path: string) {
  const browser = await firefox.launch();
  const page = await browser.newPage({ baseURL });
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/files/);
  await page.context().storageState({ path });
  await browser.close();
}

/**
 * Creates the throwaway users, signs each in once through the real sign-in
 * page, and saves the sessions for every test. Returns the teardown that
 * deletes them (and anything they stored).
 */
export default async function globalSetup(config: FullConfig) {
  const tag = randomBytes(4).toString('hex');
  const email = `e2e-${tag}@cloud.test`;
  const adminEmail = `e2e-admin-${tag}@cloud.test`;
  const password = randomBytes(18).toString('base64url');
  userScript('create', email, password);
  userScript('create', adminEmail, password, '--admin');
  writeFileSync(CREDENTIALS_FILE, JSON.stringify({ email, password }), { mode: 0o600 });

  const baseURL = config.projects[0]?.use.baseURL ?? 'http://localhost:3000';
  await signIn(baseURL, email, password, STORAGE_STATE);
  await signIn(baseURL, adminEmail, password, ADMIN_STATE);

  return () => {
    userScript('sweep');
    userScript('delete', email);
    userScript('delete', adminEmail);
  };
}
