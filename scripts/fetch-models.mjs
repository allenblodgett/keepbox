#!/usr/bin/env node
/**
 * Downloads the face models (CLOUD-44) from OpenCV's model zoo into
 * ./models (or $KEEPBOX_MODELS_DIR), and refuses any file whose SHA-256
 * doesn't match. Existing files with the right hash are left alone.
 *
 *   pnpm models:fetch
 *
 * - YuNet face detection, 2023mar: MIT
 * - SFace face recognition, 2021dec: Apache-2.0
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = resolve(root, process.env.KEEPBOX_MODELS_DIR ?? 'models');
// The zoo stores these in Git LFS: the media host serves the real files.
const BASE = 'https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models';
const MODELS = [
  {
    file: 'face_detection_yunet_2023mar.onnx',
    url: `${BASE}/face_detection_yunet/face_detection_yunet_2023mar.onnx`,
    sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
  },
  {
    file: 'face_recognition_sface_2021dec.onnx',
    url: `${BASE}/face_recognition_sface/face_recognition_sface_2021dec.onnx`,
    sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
  },
];

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
mkdirSync(dir, { recursive: true });
let failed = false;
for (const m of MODELS) {
  const path = join(dir, m.file);
  if (existsSync(path) && sha(readFileSync(path)) === m.sha256) {
    console.log(`ok       ${m.file} (already present)`);
    continue;
  }
  const res = await fetch(m.url);
  if (!res.ok) {
    console.error(`FAILED   ${m.file}: HTTP ${res.status}`);
    failed = true;
    continue;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha(buf);
  if (got !== m.sha256) {
    console.error(`REFUSED  ${m.file}: SHA-256 ${got} does not match ${m.sha256}`);
    failed = true;
    continue;
  }
  writeFileSync(`${path}.part`, buf);
  renameSync(`${path}.part`, path);
  console.log(`fetched  ${m.file} (${(buf.length / 1024).toFixed(0)} KB, SHA-256 verified)`);
}
process.exit(failed ? 1 : 0);
