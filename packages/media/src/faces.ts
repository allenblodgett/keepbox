import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';

/**
 * Face detection and recognition (CLOUD-44), all local:
 * - YuNet (face_detection_yunet_2023mar, MIT) finds faces and 5 landmarks.
 * - SFace (face_recognition_sface_2021dec, Apache-2.0) turns each aligned
 *   face into a 128-number vector; similar vectors mean the same person.
 *
 * This reimplements what OpenCV's FaceDetectorYN / FaceRecognizerSF do
 * (decoding, NMS, alignCrop, input formats), so the clustering thresholds
 * tuned on ocis-gallery carry over. Models come from `pnpm models:fetch`.
 */

export const FACE_MODEL_FILES = {
  detector: 'face_detection_yunet_2023mar.onnx',
  recognizer: 'face_recognition_sface_2021dec.onnx',
} as const;

export interface DetectedFace {
  /** Box relative to the image (0–1), so it maps onto any rendition. */
  box: { x: number; y: number; w: number; h: number };
  /** Right eye, left eye, nose tip, right and left mouth corners (relative, 0–1). */
  landmarks: [number, number][];
  /** Detector confidence (0–1). */
  score: number;
  /** L2-normalised 128-d vector: cosine similarity is a dot product. */
  embedding: Float32Array;
}

/** The thresholds ocis-gallery found reliable in production. */
export const FACE_SETTINGS = {
  /** Images are analysed at this long edge. */
  maxEdge: 1024,
  minScore: 0.85,
  nms: 0.3,
  /** Faces smaller than this share of the long edge are skipped. */
  minFaceShare: 0.04,
} as const;

const DETECT_SIZE = 640; // the model's fixed input
const STRIDES = [8, 16, 32] as const;

/** OpenCV's 112×112 ArcFace template for SFace alignment (face_recognize.cpp). */
const TEMPLATE: [number, number][] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

export function defaultModelsDir() {
  return resolve(process.env.KEEPBOX_MODELS_DIR ?? join(projectRoot(), 'models'));
}

function projectRoot(from = process.cwd()) {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const up = resolve(dir, '..');
    if (up === dir) return resolve(from);
    dir = up;
  }
}

export class FaceModelsMissingError extends Error {
  override name = 'FaceModelsMissingError';
}

interface Candidate {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
  kps: [number, number][];
}

const iou = (a: Candidate, b: Candidate) => {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
};

/** YuNet output decoding, as in OpenCV's face_detect.cpp (2023mar model). */
export function decodeYuNet(
  out: Record<string, { data: ArrayLike<number> }>,
  size: number,
  minScore: number,
  nmsThreshold: number,
): Candidate[] {
  const found: Candidate[] = [];
  for (const s of STRIDES) {
    const cols = size / s;
    const rows = size / s;
    const cls = out[`cls_${s}`]!.data;
    const obj = out[`obj_${s}`]!.data;
    const bbox = out[`bbox_${s}`]!.data;
    const kps = out[`kps_${s}`]!.data;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const clsScore = Math.min(Math.max(cls[i]!, 0), 1);
        const objScore = Math.min(Math.max(obj[i]!, 0), 1);
        const score = Math.sqrt(clsScore * objScore);
        if (score < minScore) continue;
        const cx = (c + bbox[i * 4]!) * s;
        const cy = (r + bbox[i * 4 + 1]!) * s;
        const w = Math.exp(bbox[i * 4 + 2]!) * s;
        const h = Math.exp(bbox[i * 4 + 3]!) * s;
        const points: [number, number][] = [];
        for (let n = 0; n < 5; n++)
          points.push([(kps[i * 10 + 2 * n]! + c) * s, (kps[i * 10 + 2 * n + 1]! + r) * s]);
        found.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, kps: points });
      }
    }
  }
  // Non-maximum suppression, highest score first.
  found.sort((a, b) => b.score - a.score);
  const kept: Candidate[] = [];
  for (const f of found) if (kept.every((k) => iou(k, f) <= nmsThreshold)) kept.push(f);
  return kept;
}

/**
 * Least-squares similarity transform (rotation, uniform scale, translation)
 * taking `src` points onto `dst`: the Umeyama solution without reflection,
 * which is what OpenCV's alignCrop computes. Returns [a, b, tx, ty] with
 * x' = a·x − b·y + tx, y' = b·x + a·y + ty.
 */
export function similarityTransform(src: [number, number][], dst: [number, number][]) {
  const n = src.length;
  const mean = (pts: [number, number][]) =>
    pts.reduce((m, p) => [m[0] + p[0] / n, m[1] + p[1] / n], [0, 0] as [number, number]);
  const [sx, sy] = mean(src);
  const [dx, dy] = mean(dst);
  let num1 = 0;
  let num2 = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const xc = src[i]![0] - sx;
    const yc = src[i]![1] - sy;
    const uc = dst[i]![0] - dx;
    const vc = dst[i]![1] - dy;
    num1 += xc * uc + yc * vc;
    num2 += xc * vc - yc * uc;
    den += xc * xc + yc * yc;
  }
  const a = num1 / den;
  const b = num2 / den;
  return [a, b, dx - (a * sx - b * sy), dy - (b * sx + a * sy)] as const;
}

/** Warps the face to 112×112 (bilinear), output as SFace's input: RGB, 0–255, CHW. */
export function alignCrop(
  rgb: Buffer,
  width: number,
  height: number,
  landmarks: [number, number][],
) {
  const [a, b, tx, ty] = similarityTransform(landmarks, TEMPLATE);
  // Invert the transform to sample the source for each output pixel.
  const det = a * a + b * b;
  const ia = a / det;
  const ib = -b / det;
  const out = new Float32Array(3 * 112 * 112);
  const plane = 112 * 112;
  for (let v = 0; v < 112; v++) {
    for (let u = 0; u < 112; u++) {
      const px = u - tx;
      const py = v - ty;
      const x = ia * px - ib * py;
      const y = ib * px + ia * py;
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fx = x - x0;
      const fy = y - y0;
      for (let ch = 0; ch < 3; ch++) {
        const at = (xx: number, yy: number) =>
          xx < 0 || yy < 0 || xx >= width || yy >= height ? 0 : rgb[(yy * width + xx) * 3 + ch]!;
        const value =
          at(x0, y0) * (1 - fx) * (1 - fy) +
          at(x0 + 1, y0) * fx * (1 - fy) +
          at(x0, y0 + 1) * (1 - fx) * fy +
          at(x0 + 1, y0 + 1) * fx * fy;
        out[ch * plane + v * 112 + u] = value;
      }
    }
  }
  return out;
}

const normalize = (v: Float32Array) => {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
};

export const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

/**
 * Finds and describes the faces in a picture. One instance per worker:
 * the ONNX sessions are created once and run single-threaded, so resource
 * use stays bounded and predictable.
 */
export class FaceAnalyzer {
  readonly #dir: string;
  #sessions: Promise<{ detector: ort.InferenceSession; recognizer: ort.InferenceSession }> | null =
    null;

  constructor(options: { modelsDir?: string } = {}) {
    this.#dir = options.modelsDir ?? defaultModelsDir();
  }

  /** Whether the model files are present (`pnpm models:fetch`). */
  available() {
    return Object.values(FACE_MODEL_FILES).every((f) => existsSync(join(this.#dir, f)));
  }

  #load() {
    if (!this.available()) {
      throw new FaceModelsMissingError(
        `Face models not found in ${this.#dir}: run “pnpm models:fetch”`,
      );
    }
    const options: ort.InferenceSession.SessionOptions = {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      logSeverityLevel: 3,
    };
    this.#sessions ??= Promise.all([
      ort.InferenceSession.create(join(this.#dir, FACE_MODEL_FILES.detector), options),
      ort.InferenceSession.create(join(this.#dir, FACE_MODEL_FILES.recognizer), options),
    ]).then(([detector, recognizer]) => ({ detector, recognizer }));
    return this.#sessions;
  }

  /** Detects faces in an image file (already the right way up) and describes each. */
  async analyze(path: string): Promise<DetectedFace[]> {
    const { detector, recognizer } = await this.#load();
    // Work at a 1024 px long edge, like ocis-gallery.
    const { data: rgb, info } = await sharp(path, { limitInputPixels: 200_000_000 })
      .resize(FACE_SETTINGS.maxEdge, FACE_SETTINGS.maxEdge, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const W = info.width;
    const H = info.height;

    // The detector takes 640×640: scale to fit, pad bottom/right, BGR 0–255 CHW.
    const scale = DETECT_SIZE / Math.max(W, H);
    const dw = Math.round(W * scale);
    const dh = Math.round(H * scale);
    const small = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } })
      .resize(dw, dh)
      .raw()
      .toBuffer();
    const plane = DETECT_SIZE * DETECT_SIZE;
    const input = new Float32Array(3 * plane);
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const i = (y * dw + x) * 3;
        const o = y * DETECT_SIZE + x;
        input[o] = small[i + 2]!; // B
        input[plane + o] = small[i + 1]!; // G
        input[2 * plane + o] = small[i]!; // R
      }
    }
    const out = await detector.run({
      input: new ort.Tensor('float32', input, [1, 3, DETECT_SIZE, DETECT_SIZE]),
    });
    const candidates = decodeYuNet(
      out as unknown as Record<string, { data: Float32Array }>,
      DETECT_SIZE,
      FACE_SETTINGS.minScore,
      FACE_SETTINGS.nms,
    );

    const faces: DetectedFace[] = [];
    const longEdge = Math.max(W, H);
    for (const c of candidates) {
      // Back to the 1024 px image.
      const x = c.x / scale;
      const y = c.y / scale;
      const w = c.w / scale;
      const h = c.h / scale;
      // Too small to recognise reliably, or cut off by the frame: skip.
      if (Math.max(w, h) < FACE_SETTINGS.minFaceShare * longEdge) continue;
      if (x < 0 || y < 0 || x + w > W || y + h > H) continue;

      // Landmarks from a second look at the face itself: the model's fixed
      // 640 px input is coarser than the 1024 px image OpenCV analyses, and
      // alignment (so the vector) depends on precise eyes, nose and mouth.
      const kps =
        (await this.#refine(detector, rgb, W, H, { x, y, w, h })) ??
        c.kps.map(([px, py]) => [px / scale, py / scale] as [number, number]);

      const aligned = alignCrop(rgb, W, H, kps);
      const feat = await recognizer.run({
        data: new ort.Tensor('float32', aligned, [1, 3, 112, 112]),
      });
      const embedding = normalize(Float32Array.from((feat.fc1 as ort.Tensor).data as Float32Array));
      faces.push({
        box: { x: x / W, y: y / H, w: w / W, h: h / H },
        landmarks: kps.map(([px, py]) => [px / W, py / H] as [number, number]),
        score: c.score,
        embedding,
      });
    }
    return faces;
  }

  /**
   * Re-detects one face through a 640×640 window of the 1024 px image at its
   * own scale (no resizing), centred on the face: the same pixel scale
   * OpenCV's detector works at, so the landmarks (and the vector) match
   * what the clustering thresholds were tuned on. Faces too big for the
   * window keep their first-pass landmarks. Returns null if not found.
   */
  async #refine(
    detector: ort.InferenceSession,
    rgb: Buffer,
    W: number,
    H: number,
    box: { x: number; y: number; w: number; h: number },
  ) {
    if (Math.max(box.w, box.h) > DETECT_SIZE * 0.8) return null;
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    const left = Math.round(
      Math.min(Math.max(cx - DETECT_SIZE / 2, 0), Math.max(W - DETECT_SIZE, 0)),
    );
    const top = Math.round(
      Math.min(Math.max(cy - DETECT_SIZE / 2, 0), Math.max(H - DETECT_SIZE, 0)),
    );
    const plane = DETECT_SIZE * DETECT_SIZE;
    const input = new Float32Array(3 * plane); // zero padding where the window passes the edge
    for (let y = 0; y < DETECT_SIZE && top + y < H; y++) {
      for (let x = 0; x < DETECT_SIZE && left + x < W; x++) {
        const i = ((top + y) * W + left + x) * 3;
        const o = y * DETECT_SIZE + x;
        input[o] = rgb[i + 2]!;
        input[plane + o] = rgb[i + 1]!;
        input[2 * plane + o] = rgb[i]!;
      }
    }
    const out = await detector.run({
      input: new ort.Tensor('float32', input, [1, 3, DETECT_SIZE, DETECT_SIZE]),
    });
    const found = decodeYuNet(
      out as unknown as Record<string, { data: Float32Array }>,
      DETECT_SIZE,
      0.5,
      FACE_SETTINGS.nms,
    );
    let best: { kps: [number, number][]; d: number } | null = null;
    for (const f of found) {
      const fx = f.x + left + f.w / 2;
      const fy = f.y + top + f.h / 2;
      const d = Math.hypot(fx - cx, fy - cy);
      if (d < Math.max(box.w, box.h) / 3 && (!best || d < best.d)) {
        best = { kps: f.kps.map(([px, py]) => [px + left, py + top] as [number, number]), d };
      }
    }
    return best?.kps ?? null;
  }

  async close() {
    const s = await this.#sessions;
    await s?.detector.release();
    await s?.recognizer.release();
  }
}
