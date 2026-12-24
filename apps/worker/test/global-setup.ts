import { createTestDatabase } from '@keepbox/db/testing';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    valkeyUrl: string;
  }
}

export default async function setup(project: TestProject) {
  const database = await createTestDatabase();
  project.provide('databaseUrl', database.url);
  project.provide('valkeyUrl', process.env.TEST_VALKEY_URL ?? 'redis://localhost:6379');
  return database.drop;
}
