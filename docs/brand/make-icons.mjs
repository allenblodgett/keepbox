// Draws every Keepbox icon from one definition of the mark: a box whose lid
// tips open on its hinge ("Lifted lid", chosen 2026-12-24). Files is the plain
// box; Photos has a lens in the box's front.
//
//   node docs/brand/make-icons.mjs
//
// Writes the brand masters here, the web favicon, the iOS, macOS and Android
// app icons, the macOS menu bar icons and Finder sidebar symbol, and the
// Windows app and tray icons. The outputs are committed; run this only to
// change them. Needs sharp (installed for @keepbox/media).
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sharp = createRequire(join(root, 'packages/media/package.json'))('sharp');

// ---- The mark, in a 64-unit square ----
const LID = { x: 10, y: 19, w: 44, h: 8, r: 2.5, rot: -10, px: 10, py: 27 };
const BODY = { x: 13, y: 30, w: 38, h: 22, r: 3 };
const LENS = { cx: 32, cy: 41, r: 6.5 };
const LENS_CORE = { cx: 32, cy: 41, r: 3.2 };
/** The mark's bounds (lid corners after the tilt, body below). */
const BOUNDS = { x0: 8.6, y0: 11.5, x1: 53.3, y1: 52 };
const CX = (BOUNDS.x0 + BOUNDS.x1) / 2;
const CY = (BOUNDS.y0 + BOUNDS.y1) / 2;

const TEAL_LIGHT = '#14b8a6';
const TEAL_DARK = '#0f766e';
const WINDOWS_BLUE = '#0067c0';
const GREY = '#808080';
const ORANGE = '#f7630c';

const n = (v) => +v.toFixed(3);
/** An affine map: uniform scale k, then translate. */
const fit = (k, tx, ty) => ({ k, tx, ty, p: (x, y) => [n(k * x + tx), n(k * y + ty)] });
const rotate = (s, x, y) => {
  if (!s.rot) return [x, y];
  const a = (s.rot * Math.PI) / 180;
  const dx = x - s.px;
  const dy = y - s.py;
  return [s.px + dx * Math.cos(a) - dy * Math.sin(a), s.py + dx * Math.sin(a) + dy * Math.cos(a)];
};
/** A rounded rectangle (optionally tilted) as plain path data. */
function rrect(s, m, sep = ' ') {
  const { x, y, w, h, r } = s;
  const pt = (px, py) => m.p(...rotate(s, px, py)).join(sep === ' ' ? ' ' : ',');
  const R = n(r * m.k);
  const arc = (px, py) => `A${R}${sep}${R} 0 0${sep}1 ${pt(px, py)}`;
  return [
    `M${pt(x + r, y)}`,
    `L${pt(x + w - r, y)}`,
    arc(x + w, y + r),
    `L${pt(x + w, y + h - r)}`,
    arc(x + w - r, y + h),
    `L${pt(x + r, y + h)}`,
    arc(x, y + h - r),
    `L${pt(x, y + r)}`,
    arc(x + r, y),
    'Z',
  ].join(' ');
}
function circle(c, m, sep = ' ') {
  const [x0, y] = m.p(c.cx - c.r, c.cy);
  const [x1] = m.p(c.cx + c.r, c.cy);
  const R = n(c.r * m.k);
  const j = (a, b) => (sep === ' ' ? `${a} ${b}` : `${a},${b}`);
  return `M${j(x0, y)} A${R}${sep}${R} 0 1${sep}0 ${j(x1, y)} A${R}${sep}${R} 0 1${sep}0 ${j(x0, y)} Z`;
}
const ID = fit(1, 0, 0);

/** Cut-outs on the box's front for the menu bar and tray states. */
const STATE_CUTS = {
  normal: '',
  syncing:
    '<path d="M27 48.5V34.5M23.6 37.9 27 34.5l3.4 3.4M37 34.5v14M33.6 45.1 37 48.5l3.4-3.4" fill="none" stroke="#000" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>',
  paused:
    '<rect x="27" y="34.5" width="3.6" height="13" rx="1.2"/><rect x="33.4" y="34.5" width="3.6" height="13" rx="1.2"/>',
  error:
    '<rect x="30.3" y="33.5" width="3.4" height="9.5" rx="1.7"/><circle cx="32" cy="47.3" r="1.9"/>',
};

/** The mark as SVG elements in 64-space: fill, with cut-outs through it. */
function markSvg({ fill, app = 'files', state = 'normal', id = 'k' }) {
  const cuts =
    (app === 'photos' ? `<circle cx="${LENS.cx}" cy="${LENS.cy}" r="${LENS.r}"/>` : '') +
    STATE_CUTS[state];
  const core =
    app === 'photos'
      ? `<circle cx="${LENS_CORE.cx}" cy="${LENS_CORE.cy}" r="${LENS_CORE.r}" fill="${fill}"/>`
      : '';
  const shapes = `<path d="${rrect(LID, ID)}"/><path d="${rrect(BODY, ID)}"/>`;
  if (!cuts) return `<g fill="${fill}">${shapes}</g>`;
  return (
    `<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">` +
    `<rect width="64" height="64" fill="#fff"/><g fill="#000">${cuts}</g></mask>` +
    `<g fill="${fill}" mask="url(#${id})">${shapes}</g>${core}`
  );
}

/** A square app tile, `size` px: the mark in white on the teal gradient. */
function tileSvg({ size, app, inset = 0, radius = 0, markScale = 0.6 }) {
  const side = size - inset * 2;
  const k = (side * markScale) / (BOUNDS.x1 - BOUNDS.x0);
  const tx = size / 2 - CX * k;
  const ty = size / 2 - CY * k;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${TEAL_LIGHT}"/><stop offset="1" stop-color="${TEAL_DARK}"/></linearGradient></defs>` +
    `<rect x="${inset}" y="${inset}" width="${side}" height="${side}" rx="${radius}" fill="url(#g)"/>` +
    `<g transform="translate(${n(tx)} ${n(ty)}) scale(${n(k)})">${markSvg({ fill: '#fff', app })}</g></svg>`
  );
}

/** The bare mark on a transparent square, `size` px, with a little margin. */
function bareSvg({ size, fill, app = 'files', state = 'normal', margin = 0.04 }) {
  const k = (size * (1 - margin * 2)) / Math.max(BOUNDS.x1 - BOUNDS.x0, BOUNDS.y1 - BOUNDS.y0);
  const tx = size / 2 - CX * k;
  const ty = size / 2 - CY * k;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<g transform="translate(${n(tx)} ${n(ty)}) scale(${n(k)})">${markSvg({ fill, app, state })}</g></svg>`
  );
}

const out = (rel, data) => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  console.log(rel);
};
const png = (svg, size, { flatten = false } = {}) => {
  let img = sharp(Buffer.from(svg), { density: 72 }).resize(size, size);
  if (flatten) img = img.flatten({ background: TEAL_DARK });
  return img.png().toBuffer();
};

// ---- Brand masters and the web ----
out(
  'docs/brand/keepbox-mark.svg',
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${BOUNDS.x0} ${BOUNDS.y0} ${n(BOUNDS.x1 - BOUNDS.x0)} ${n(BOUNDS.y1 - BOUNDS.y0)}">${markSvg({ fill: '#0d9488' })}</svg>\n`,
);
out('docs/brand/keepbox-files.svg', tileSvg({ size: 1024, app: 'files', radius: 230 }) + '\n');
out('docs/brand/keepbox-photos.svg', tileSvg({ size: 1024, app: 'photos', radius: 230 }) + '\n');
out(
  'apps/web/src/app/icon.svg',
  tileSvg({ size: 100, app: 'files', radius: 22, markScale: 0.66 }) + '\n',
);

// ---- iOS: one 1024 px icon per app, square and opaque (the system rounds it) ----
for (const app of ['files', 'photos']) {
  const dir = app === 'files' ? 'KeepboxFiles' : 'KeepboxPhotos';
  out(
    `apps/ios/${dir}/Assets.xcassets/AppIcon.appiconset/AppIcon.png`,
    await png(tileSvg({ size: 1024, app }), 1024, { flatten: true }),
  );
}

// ---- macOS: the app icon on the standard rounded tile with margin ----
for (const size of [16, 32, 64, 128, 256, 512, 1024]) {
  const svg = tileSvg({ size: 1024, app: 'files', inset: 100, radius: 185 });
  out(
    `apps/macos/KeepboxDesktop/Assets.xcassets/AppIcon.appiconset/icon_${size}.png`,
    await png(svg, size),
  );
}
// Menu bar: template images (black, the system tints them), one per state.
const MENU = {
  normal: 'MenuIcon',
  syncing: 'MenuIconSyncing',
  paused: 'MenuIconPaused',
  error: 'MenuIconError',
};
for (const [state, name] of Object.entries(MENU)) {
  const vb = `${BOUNDS.x0 - 1} ${BOUNDS.y0 - 1} ${n(BOUNDS.x1 - BOUNDS.x0 + 2)} ${n(BOUNDS.y1 - BOUNDS.y0 + 2)}`;
  out(
    `apps/macos/KeepboxDesktop/Assets.xcassets/${name}.imageset/${name}.svg`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="16" viewBox="${vb}">${markSvg({ fill: '#000', state })}</svg>\n`,
  );
}
// Finder sidebar and in-app glyph: a custom SF Symbol (Regular-M only; the
// system scales it). Baseline at y=0 in the template, cap height about 70.
{
  const k = 54 / (BOUNDS.y1 - BOUNDS.y0);
  const m = fit(k, 50.4 - CX * k, 6 - BOUNDS.y1 * k);
  const d = `${rrect(LID, m)} ${rrect(BODY, m)}`;
  const symbol = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="3300" height="2200">
 <g id="Notes">
  <text id="template-version" x="0" y="0">Template v.3.0</text>
  <text id="descriptive-name" x="0" y="0">keepbox</text>
 </g>
 <g id="Guides">
  <line id="Baseline-S" fill="none" stroke="#27aae1" opacity="1" stroke-width="0.5" x1="263" x2="3036" y1="696" y2="696"/>
  <line id="Capline-S" fill="none" stroke="#27aae1" opacity="1" stroke-width="0.5" x1="263" x2="3036" y1="625.541" y2="625.541"/>
  <line id="Baseline-M" fill="none" stroke="#27aae1" opacity="1" stroke-width="0.5" x1="263" x2="3036" y1="1126" y2="1126"/>
  <line id="Capline-M" fill="none" stroke="#27aae1" opacity="1" stroke-width="0.5" x1="263" x2="3036" y1="1055.54" y2="1055.54"/>
  <line id="Baseline-L" fill="none" stroke="#27aae1" opacity="1" stroke-width="0.5" x1="263" x2="3036" y1="1556" y2="1556"/>
  <line id="Capline-L" fill="none" stroke="#27aae1" opacity="1" stroke-width="0.5" x1="263" x2="3036" y1="1485.54" y2="1485.54"/>
  <line id="left-margin-Regular-M" fill="none" stroke="#00aeef" stroke-width="0.5" opacity="1.0" x1="1391.3" x2="1391.3" y1="1030.79" y2="1150.12"/>
  <line id="right-margin-Regular-M" fill="none" stroke="#00aeef" stroke-width="0.5" opacity="1.0" x1="1492.05" x2="1492.05" y1="1030.79" y2="1150.12"/>
 </g>
 <g id="Symbols">
  <g id="Regular-M" transform="matrix(1 0 0 1 1391.3 1126)">
   <path d="${d}"/>
  </g>
 </g>
</svg>
`;
  for (const target of [
    'apps/macos/KeepboxDesktop',
    'apps/macos/KeepboxDesktopProvider',
    'apps/ios/KeepboxFiles',
  ]) {
    out(`${target}/Assets.xcassets/keepbox.symbolset/keepbox.svg`, symbol);
    out(
      `${target}/Assets.xcassets/keepbox.symbolset/Contents.json`,
      JSON.stringify(
        {
          info: { author: 'xcode', version: 1 },
          symbols: [{ filename: 'keepbox.svg', idiom: 'universal' }],
        },
        null,
        2,
      ) + '\n',
    );
  }
}

// ---- Android: adaptive icon layers (108 dp, 66 dp safe zone) and the account icon ----
{
  const k = 58 / (BOUNDS.x1 - BOUNDS.x0);
  const m = fit(k, 54 - CX * k, 54 - CY * k);
  const c = ',';
  const box = `${rrect(LID, m, c)} ${rrect(BODY, m, c)}`;
  const layer = (app, color, note) => {
    const body = app === 'photos' ? `${box} ${circle(LENS, m, c)}` : box;
    const core =
      app === 'photos'
        ? `\n    <path android:fillColor="${color}" android:pathData="${circle(LENS_CORE, m, c)}" />`
        : '';
    return `<?xml version="1.0" encoding="utf-8"?>
<!-- ${note} Drawn by docs/brand/make-icons.mjs. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">
    <path android:fillColor="${color}" android:fillType="evenOdd" android:pathData="${body}" />${core}
</vector>
`;
  };
  for (const app of ['files', 'photos']) {
    const label =
      app === 'files'
        ? 'The Keepbox mark: a box with its lid lifted'
        : 'The Keepbox Photos mark: the box with a lens';
    out(
      `apps/android/${app}/src/main/res/drawable/ic_launcher_foreground.xml`,
      layer(app, '#FFFFFF', `${label}, in the safe zone.`),
    );
    out(
      `apps/android/${app}/src/main/res/drawable/ic_launcher_monochrome.xml`,
      layer(app, '#000000', `${label} (themed icon).`),
    );
  }
  const a = fit(100 / 64, 50 - CX * (100 / 64), 50 - CY * (100 / 64));
  out(
    'apps/android/core/src/main/res/drawable/keepbox_account.xml',
    `<?xml version="1.0" encoding="utf-8"?>
<!-- The Keepbox mark, for the account in Settings. Drawn by docs/brand/make-icons.mjs. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp" android:height="24dp" android:viewportWidth="100" android:viewportHeight="100">
    <path android:fillColor="#0D9488" android:pathData="${rrect(LID, a, c)} ${rrect(BODY, a, c)}" />
</vector>
`,
  );
}

// ---- Windows: app and tray icons, multi-size .ico ----
// PNG for 256 px; classic 32-bit bitmaps (with an empty AND mask) below, which every loader reads.
async function ico(states) {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
  const frames = [];
  for (const s of sizes) {
    const svg = bareSvg({ size: s * 4, ...states });
    if (s >= 256) {
      frames.push(await png(svg, s));
      continue;
    }
    const { data } = await sharp(Buffer.from(svg))
      .resize(s, s)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const maskRow = Math.ceil(s / 32) * 4;
    const bmp = Buffer.alloc(40 + s * s * 4 + maskRow * s);
    bmp.writeUInt32LE(40, 0);
    bmp.writeInt32LE(s, 4);
    bmp.writeInt32LE(s * 2, 8);
    bmp.writeUInt16LE(1, 12);
    bmp.writeUInt16LE(32, 14);
    bmp.writeUInt32LE(s * s * 4 + maskRow * s, 20);
    let o = 40;
    for (let y = s - 1; y >= 0; y--)
      for (let x = 0; x < s; x++) {
        const i = (y * s + x) * 4;
        bmp[o++] = data[i + 2];
        bmp[o++] = data[i + 1];
        bmp[o++] = data[i];
        bmp[o++] = data[i + 3];
      }
    frames.push(bmp);
  }
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((s, i) => {
    const e = 6 + 16 * i;
    head[e] = s >= 256 ? 0 : s;
    head[e + 1] = s >= 256 ? 0 : s;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(frames[i].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += frames[i].length;
  });
  return Buffer.concat([head, ...frames]);
}
const WIN = 'apps/windows/src/Keepbox.Windows/Assets';
out(`${WIN}/Keepbox.ico`, await ico({ fill: WINDOWS_BLUE }));
out(`${WIN}/TraySyncing.ico`, await ico({ fill: WINDOWS_BLUE, state: 'syncing' }));
out(`${WIN}/TrayPaused.ico`, await ico({ fill: GREY, state: 'paused' }));
out(`${WIN}/TrayError.ico`, await ico({ fill: ORANGE, state: 'error' }));
