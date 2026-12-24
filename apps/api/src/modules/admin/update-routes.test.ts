import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  type Harness,
} from '../../../test/harness.ts';
import { isNewer } from './update-routes.ts';

let h: Harness;
let plain: Harness;
let admin: string;
let dir: string;
const state = () => join(dir, 'state');
const inbox = () => join(dir, 'inbox');

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keepbox-updater-'));
  await mkdir(state());
  await mkdir(inbox());
  h = await createHarness({ updater: { state: state(), inbox: inbox() } });
  admin = (await createAdmin(h)).token;
  plain = await createHarness();
});
afterAll(async () => {
  await h.close();
  await plain.close();
  await rm(dir, { recursive: true, force: true });
});

describe('Admin → Updates', () => {
  it('compares release names by day, then by difference', () => {
    expect(isNewer('2026.12.25-aaaaaaa', '2026.12.24-bbbbbbb')).toBe(true);
    expect(isNewer('2026.12.24-aaaaaaa', '2026.12.24-bbbbbbb')).toBe(true);
    expect(isNewer('2026.12.23-aaaaaaa', '2026.12.24-bbbbbbb')).toBe(false);
    expect(isNewer('2026.12.24-bbbbbbb', '2026.12.24-bbbbbbb')).toBe(false);
    expect(isNewer(null, '2026.12.24-bbbbbbb')).toBe(false);
  });

  it('says when the server can’t update itself', async () => {
    const token = (await createAdmin(plain)).token;
    const res = await call(plain, 'GET', '/admin/updates', { token });
    expect(res.json()).toMatchObject({ supported: false, available: false });
    expect((await call(plain, 'POST', '/admin/updates/install', { token })).statusCode).toBe(409);
  });

  it('reads the updater’s status and leaves requests in the inbox', async () => {
    await writeFile(
      join(state(), 'status.json'),
      JSON.stringify({
        state: 'idle',
        message: 'Keepbox 2026.12.30-abcdef1 is available',
        current: '2026.12.24-e17683d',
        latest: '2026.12.30-abcdef1',
        latestPublished: '2026-12-30T10:00:00Z',
        checkedAt: '2026-12-30T11:00:00Z',
      }),
    );
    await writeFile(join(state(), 'update.log'), 'line 1\nline 2\n');
    const got = (await call(h, 'GET', '/admin/updates', { token: admin })).json<unknown>();
    expect(got).toMatchObject({
      supported: true,
      current: '2026.12.24-e17683d',
      latest: '2026.12.30-abcdef1',
      available: true,
      state: 'idle',
      pending: null,
      auto: false,
      log: 'line 1\nline 2\n',
    });

    const check = await call(h, 'POST', '/admin/updates/check', { token: admin });
    expect(check.statusCode).toBe(202);
    expect(check.json()).toMatchObject({ pending: 'check' });
    const now = await call(h, 'POST', '/admin/updates/install', { token: admin });
    expect(now.json()).toMatchObject({ pending: 'now' });
    expect(existsSync(join(inbox(), 'now'))).toBe(true);

    const on = await call(h, 'PUT', '/admin/updates/auto', {
      token: admin,
      body: { enabled: true },
    });
    expect(on.json()).toMatchObject({ auto: true });
    const off = await call(h, 'PUT', '/admin/updates/auto', {
      token: admin,
      body: { enabled: false },
    });
    expect(off.json()).toMatchObject({ auto: false });
  });

  it('refuses a second update while one runs', async () => {
    await writeFile(join(state(), 'status.json'), JSON.stringify({ state: 'updating' }));
    expect((await call(h, 'POST', '/admin/updates/install', { token: admin })).statusCode).toBe(
      409,
    );
  });

  it('is for administrators only', async () => {
    const user = await login(h, (await createUser(h, admin, 'updates-user')).email);
    const res = await call(h, 'GET', '/admin/updates', { token: user.token });
    expect(res.statusCode).toBe(403);
  });
});
