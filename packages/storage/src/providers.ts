import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { S3Options } from './s3.ts';
import type { BlobStore } from './types.ts';

export const S3_PROVIDERS = ['aws', 'r2', 'b2', 'minio', 'garage', 'generic'] as const;
export type S3Provider = (typeof S3_PROVIDERS)[number];

export interface ProviderPreset {
  id: S3Provider;
  label: string;
  /** What the admin has to fill in, and how the form should look. */
  endpoint: 'none' | 'required';
  endpointHint?: string;
  defaultRegion: string;
  regionHint?: string;
  forcePathStyle: boolean;
  /** Whether SSE-S3 (`AES256`) is accepted by the provider. */
  supportsSse: boolean;
  docs: string;
}

/**
 * Presets for the providers we test against. "Generic" covers anything else
 * that speaks the S3 API (Ceph RGW, SeaweedFS, Wasabi, DigitalOcean Spaces…).
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'aws',
    label: 'Amazon S3',
    endpoint: 'none',
    defaultRegion: 'us-east-1',
    regionHint: 'The bucket’s region, e.g. us-east-1 or eu-central-1',
    forcePathStyle: false,
    supportsSse: true,
    docs: 'Create an IAM user limited to this bucket (s3:GetObject, PutObject, DeleteObject, ListBucket, multipart actions).',
  },
  {
    id: 'r2',
    label: 'Cloudflare R2',
    endpoint: 'required',
    endpointHint: 'https://<account-id>.r2.cloudflarestorage.com',
    defaultRegion: 'auto',
    forcePathStyle: false,
    supportsSse: false,
    docs: 'Create an R2 API token with “Object Read & Write” for this bucket. R2 always encrypts at rest.',
  },
  {
    id: 'b2',
    label: 'Backblaze B2',
    endpoint: 'required',
    endpointHint: 'https://s3.<region>.backblazeb2.com',
    defaultRegion: 'us-west-004',
    regionHint: 'The region in the endpoint, e.g. us-west-004',
    forcePathStyle: false,
    supportsSse: true,
    docs: 'Create an application key restricted to this bucket. Use its keyID as the access key.',
  },
  {
    id: 'minio',
    label: 'MinIO',
    endpoint: 'required',
    endpointHint: 'https://minio.example.com:9000',
    defaultRegion: 'us-east-1',
    forcePathStyle: true,
    supportsSse: false,
    docs: 'Create a user or service account with a policy limited to this bucket.',
  },
  {
    id: 'garage',
    label: 'Garage',
    endpoint: 'required',
    endpointHint: 'http://garage.example.com:3900',
    defaultRegion: 'garage',
    regionHint: 'The s3_region in garage.toml (usually “garage”)',
    forcePathStyle: true,
    supportsSse: false,
    docs: 'garage key create cloud && garage bucket allow --read --write <bucket> --key cloud',
  },
  {
    id: 'generic',
    label: 'Other S3-compatible',
    endpoint: 'required',
    endpointHint: 'https://s3.example.com',
    defaultRegion: 'us-east-1',
    forcePathStyle: true,
    supportsSse: false,
    docs: 'Any service that implements the S3 API, including multipart uploads.',
  },
];

export const presetFor = (id: S3Provider) => PROVIDER_PRESETS.find((p) => p.id === id)!;

/** Settings an admin enters for an S3 pool (credentials are kept separately, sealed). */
export interface S3PoolSettings {
  endpoint?: string | undefined;
  region: string;
  bucket: string;
  forcePathStyle: boolean;
  serverSideEncryption: boolean;
}

export function s3Options(
  settings: S3PoolSettings,
  credentials: { accessKeyId: string; secretAccessKey: string },
): S3Options {
  return {
    ...(settings.endpoint && { endpoint: settings.endpoint }),
    region: settings.region,
    bucket: settings.bucket,
    forcePathStyle: settings.forcePathStyle,
    serverSideEncryption: settings.serverSideEncryption,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
  };
}

export interface ProbeStep {
  step: 'list' | 'write' | 'read' | 'multipart' | 'delete';
  ok: boolean;
  ms: number;
  error?: string;
}

export interface ProbeResult {
  ok: boolean;
  steps: ProbeStep[];
}

const describe = (err: unknown) => {
  const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  const name = e.name && e.name !== 'Error' ? e.name : '';
  return [name, e.message, status ? `(HTTP ${status})` : '']
    .filter(Boolean)
    .join(': ')
    .slice(0, 300);
};

/**
 * End-to-end connection test: list, write a small object, read it back
 * and compare, start and abort a multipart upload, then delete the object.
 * Stops at the first failing step. Leaves nothing behind on success.
 */
export async function probeStore(store: BlobStore): Promise<ProbeResult> {
  const steps: ProbeStep[] = [];
  const key = `cloud-probe/${randomUUID()}`;
  const payload = Buffer.from(`cloud connection test ${new Date().toISOString()}`);
  const run = async (step: ProbeStep['step'], fn: () => Promise<void>) => {
    const t = performance.now();
    try {
      await fn();
      steps.push({ step, ok: true, ms: Math.round(performance.now() - t) });
      return true;
    } catch (err) {
      steps.push({ step, ok: false, ms: Math.round(performance.now() - t), error: describe(err) });
      return false;
    }
  };
  let wrote = false;
  const ok =
    (await run('list', () => store.check())) &&
    (await run('write', async () => {
      await store.put(key, Readable.from([payload]), {
        contentType: 'text/plain',
        expectedSize: payload.length,
      });
      wrote = true;
    })) &&
    (await run('read', async () => {
      const { body } = await store.get(key);
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(c as Buffer);
      if (!Buffer.concat(chunks).equals(payload))
        throw new Error('Read back different bytes than were written');
    })) &&
    (await run('multipart', async () => {
      const id = await store.createMultipart(`${key}-mp`, {});
      await store.abortMultipart(`${key}-mp`, id);
    })) &&
    (await run('delete', async () => {
      await store.delete(key);
      wrote = false;
    }));
  if (wrote) await store.delete(key).catch(() => {});
  return { ok, steps };
}
