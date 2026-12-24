import { LocalBlobStore } from './local.ts';
import { S3BlobStore, type S3Options } from './s3.ts';
import type { BlobStore } from './types.ts';

export * from './types.ts';
export { FORMER_INTERNAL_DIRS, INTERNAL_DIR, LocalBlobStore } from './local.ts';
export { checkLocalRoot, LocalPathError } from './local-path.ts';
export { S3BlobStore, type S3Options } from './s3.ts';
export { newBlobKey, assertValidKey } from './util.ts';
export { sealSecret, openSecret, SecretDecryptionError } from './credentials.ts';
export {
  PROVIDER_PRESETS,
  S3_PROVIDERS,
  presetFor,
  probeStore,
  s3Options,
  type ProbeResult,
  type ProbeStep,
  type ProviderPreset,
  type S3PoolSettings,
  type S3Provider,
} from './providers.ts';

export type StorageConfig = { driver: 'local'; root: string } | ({ driver: 's3' } & S3Options);

export function createBlobStore(config: StorageConfig): BlobStore {
  return config.driver === 'local' ? new LocalBlobStore(config.root) : new S3BlobStore(config);
}

/** Builds the storage config from the validated environment (see @keepbox/config). */
export function storageConfigFromEnv(c: {
  STORAGE_DRIVER: 'local' | 's3';
  STORAGE_LOCAL_ROOT: string;
  S3_ENDPOINT?: string | undefined;
  S3_REGION: string;
  S3_BUCKET?: string | undefined;
  S3_ACCESS_KEY_ID?: string | undefined;
  S3_SECRET_ACCESS_KEY?: string | undefined;
  S3_FORCE_PATH_STYLE: boolean;
  S3_SERVER_SIDE_ENCRYPTION: boolean;
}): StorageConfig {
  if (c.STORAGE_DRIVER === 'local') return { driver: 'local', root: c.STORAGE_LOCAL_ROOT };
  return {
    driver: 's3',
    ...(c.S3_ENDPOINT && { endpoint: c.S3_ENDPOINT }),
    region: c.S3_REGION,
    bucket: c.S3_BUCKET!,
    accessKeyId: c.S3_ACCESS_KEY_ID!,
    secretAccessKey: c.S3_SECRET_ACCESS_KEY!,
    forcePathStyle: c.S3_FORCE_PATH_STYLE,
    serverSideEncryption: c.S3_SERVER_SIDE_ENCRYPTION,
  };
}
