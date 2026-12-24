import postgres from 'postgres';
import { runMigrations } from './migrate.ts';

export interface TestDatabase {
  url: string;
  drop: () => Promise<void>;
}

/**
 * Creates a throwaway, fully migrated database for integration tests. Needs a
 * reachable Postgres whose role has CREATEDB and is *not* a superuser, since
 * superusers bypass row-level security (ADR-0013).
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUrl =
    process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://cloud:cloud@localhost:5432/postgres';
  const name = `cloud_test_${process.pid}_${Date.now()}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  await dropStaleTestDatabases(admin);

  try {
    await admin.unsafe(`create database "${name}"`);
  } catch (err) {
    await admin.end();
    throw new Error(
      `Could not create a test database via ${adminUrl.replace(/:[^:@/]+@/, ':***@')}. ` +
        'Is Postgres running (see README), and does the role have CREATEDB?',
      { cause: err },
    );
  }

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  await runMigrations(url.toString());

  return {
    url: url.toString(),
    drop: async () => {
      await dropWithRetry(admin, name);
      await admin.end();
    },
  };
}

/**
 * `DROP … WITH (FORCE)` can't terminate a background process (such as an
 * autovacuum worker) that our non-superuser role doesn't own, so a busy
 * database sometimes refuses briefly. Retry, then leave it for the next
 * run's sweep rather than failing the test run.
 */
async function dropWithRetry(admin: postgres.Sql, name: string) {
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
      return;
    } catch (err) {
      if (attempt === 10) {
        console.warn(`could not drop test database ${name}; the next run will clean it up`, err);
        return;
      }
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
}

/** Drops test databases left by test processes that are no longer running. */
async function dropStaleTestDatabases(admin: postgres.Sql) {
  const rows = await admin<{ datname: string }[]>`
    select datname from pg_database where datname like 'cloud_test_%'`;
  for (const { datname } of rows) {
    const pid = Number(/^cloud_test_(\d+)_/.exec(datname)?.[1]);
    if (!pid || pid === process.pid || isAlive(pid)) continue;
    await admin.unsafe(`drop database if exists "${datname}" with (force)`).catch(() => {});
  }
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
