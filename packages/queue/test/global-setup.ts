import { createTestDatabase } from '@keepbox/db/testing';
import { Redis } from 'ioredis';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    valkeyUrl: string;
  }
}

export default async function setup(project: TestProject) {
  const valkeyUrl = process.env.TEST_VALKEY_URL ?? 'redis://localhost:6379';
  const probe = new Redis(valkeyUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await probe.connect();
    await probe.ping();
  } catch (err) {
    throw new Error(`Valkey is not reachable at ${valkeyUrl}. Is it running (see README)?`, {
      cause: err,
    });
  } finally {
    probe.disconnect();
  }

  const database = await createTestDatabase();
  project.provide('databaseUrl', database.url);
  project.provide('valkeyUrl', valkeyUrl);
  return database.drop;
}
