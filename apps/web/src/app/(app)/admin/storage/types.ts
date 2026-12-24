export type Provider = 'aws' | 'r2' | 'b2' | 'minio' | 'garage' | 'generic';

export interface Preset {
  id: Provider;
  label: string;
  endpoint: 'none' | 'required';
  endpointHint?: string;
  defaultRegion: string;
  regionHint?: string;
  forcePathStyle: boolean;
  supportsSse: boolean;
  docs: string;
}

export interface Pool {
  id: string;
  name: string;
  provider: Provider | 'builtin' | 'local';
  builtin: boolean;
  /** Folder on the server (local pools, and the built-in pool when it is local). */
  path: string | null;
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  forcePathStyle: boolean;
  serverSideEncryption: boolean;
  accessKeyHint: string | null;
  acceptingWrites: boolean;
  isDefault: boolean;
  usage: { objects: number; bytes: number; spaces: number };
  lastCheck: { at: string; ok: boolean; error: string | null } | null;
}

export interface ProbeStep {
  step: 'list' | 'write' | 'read' | 'multipart' | 'delete';
  ok: boolean;
  ms: number;
  error?: string;
}

export interface SpaceRow {
  id: string;
  name: string;
  kind: 'personal' | 'team';
  owner: { name: string; email: string } | null;
  storagePool: string | null;
  usedBytes: number;
}

export const STEP_LABEL: Record<ProbeStep['step'], string> = {
  list: 'Reach the bucket',
  write: 'Write a test file',
  read: 'Read it back',
  multipart: 'Large-file (multipart) uploads',
  delete: 'Clean up',
};

export const LOCAL_STEP_LABEL: Record<ProbeStep['step'], string> = {
  ...STEP_LABEL,
  list: 'Open the folder',
  multipart: 'Large-file uploads',
};

export const providerLabel = (p: Pool['provider'], presets: Preset[]) =>
  p === 'builtin'
    ? 'Server configuration'
    : p === 'local'
      ? 'Folder on this server'
      : (presets.find((x) => x.id === p)?.label ?? p);
