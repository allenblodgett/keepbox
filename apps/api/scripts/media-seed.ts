/**
 * Seeds a large demo photo library (CLOUD-25), for trying the gallery and
 * checking it stays smooth at scale:
 *
 *   node --env-file=../../.env scripts/media-seed.ts [count=20000]
 *   node --env-file=../../.env scripts/media-seed.ts --remove
 *
 * It creates (or reuses) the account photos-demo@cloud.test, prints its
 * password, and fills its personal library with `count` photos spread over
 * ten years and a dozen places. Only a dozen distinct images are rendered
 * (each item points at one of them), so seeding 20 000 takes seconds.
 * Never touches any other account.
 */
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { loadConfig } from '@keepbox/config';
import { createDb, schema, withSystem } from '@keepbox/db';
import { createBlobStore, newBlobKey, storageConfigFromEnv } from '@keepbox/storage';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { createPersonalSpace } from '../src/modules/authz/spaces.ts';
import { hashPassword } from '../src/modules/identity/crypto.ts';

const EMAIL = 'photos-demo@cloud.test';
const remove = process.argv.includes('--remove');
const count = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 20_000);

const config = loadConfig();
const { db, close } = createDb(config.DATABASE_URL, { max: 2 });
const blobs = createBlobStore(storageConfigFromEnv(config));

const PLACES: [string, string, number, number][] = [
  ['Moab', 'United States', 38.57, -109.55],
  ['Boulder', 'United States', 40.01, -105.27],
  ['Seattle', 'United States', 47.61, -122.33],
  ['Appleton', 'United States', 44.26, -88.42],
  ['Lisbon', 'Portugal', 38.72, -9.14],
  ['Reykjavík', 'Iceland', 64.15, -21.94],
  ['Kyoto', 'Japan', 35.01, 135.77],
  ['Banff', 'Canada', 51.18, -115.57],
  ['Edinburgh', 'United Kingdom', 55.95, -3.19],
  ['Queenstown', 'New Zealand', -45.03, 168.66],
];

/** A simple landscape: sky gradient, sun, hills, in one of a dozen palettes. */
function scene(i: number, portrait: boolean) {
  const [w, h] = portrait ? [1066, 1600] : [1600, 1066];
  const hue = (i * 37) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="hsl(${hue},70%,62%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},80%,85%)"/>
    </linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#s)"/>
    <circle cx="${w * (0.2 + (i % 5) * 0.15)}" cy="${h * 0.3}" r="${w * 0.07}" fill="hsl(45,100%,88%)"/>
    <path d="M0 ${h * 0.7} Q ${w * 0.25} ${h * 0.5} ${w * 0.5} ${h * 0.68} T ${w} ${h * 0.62} V ${h} H 0 Z" fill="hsl(${(hue + 160) % 360},35%,32%)"/>
    <path d="M0 ${h * 0.82} Q ${w * 0.35} ${h * 0.7} ${w * 0.7} ${h * 0.84} T ${w} ${h * 0.8} V ${h} H 0 Z" fill="hsl(${(hue + 180) % 360},30%,22%)"/>
  </svg>`;
  return { w, h, img: sharp(Buffer.from(svg)) };
}

async function store(bytes: Buffer, contentType: string) {
  const key = newBlobKey();
  const put = await blobs.put(key, Readable.from([bytes]), { contentType });
  await withSystem(db, (tx) =>
    tx.insert(schema.blobs).values({ key, sizeBytes: put.size, sha256: put.sha256, contentType }),
  );
  return { key, size: put.size, sha256: put.sha256 };
}

try {
  const [existing] = await withSystem(db, (tx) =>
    tx.select().from(schema.users).where(eq(schema.users.email, EMAIL)),
  );
  if (remove) {
    if (existing) {
      await withSystem(db, async (tx) => {
        await tx.delete(schema.spaces).where(eq(schema.spaces.ownerUserId, existing.id));
        await tx.delete(schema.users).where(eq(schema.users.id, existing.id));
      });
    }
    console.log(
      `removed ${EMAIL} and its library (stored images are reclaimed by garbage collection)`,
    );
  } else {
    const password = randomBytes(12).toString('base64url');
    const user =
      existing ??
      (await withSystem(db, async (tx) => {
        const [u] = await tx
          .insert(schema.users)
          .values({ email: EMAIL, displayName: 'Photo Demo' })
          .returning();
        await createPersonalSpace(tx, u!.id, 'Photo Demo');
        return u!;
      }));
    await withSystem(db, (tx) =>
      tx
        .insert(schema.passwordCredentials)
        .values({ userId: user.id, hash: '' })
        .onConflictDoNothing()
        .then(async () =>
          tx
            .update(schema.passwordCredentials)
            .set({ hash: await hashPassword(password) })
            .where(eq(schema.passwordCredentials.userId, user.id)),
        ),
    );
    const [space] = await withSystem(db, (tx) =>
      tx.select().from(schema.spaces).where(eq(schema.spaces.ownerUserId, user.id)),
    );

    // A dozen distinct images, each with its original, thumbnail and preview.
    const images = [];
    for (let i = 0; i < 12; i++) {
      const portrait = i % 4 === 3;
      const { w, h, img } = scene(i, portrait);
      const jpeg = await img.clone().jpeg({ quality: 80 }).toBuffer();
      const thumb = await img
        .clone()
        .resize(512, 512, { fit: 'inside' })
        .webp({ quality: 75 })
        .toBuffer({ resolveWithObject: true });
      const preview = await img
        .clone()
        .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true });
      images.push({
        w,
        h,
        original: await store(jpeg, 'image/jpeg'),
        thumb: {
          ...(await store(thumb.data, 'image/webp')),
          w: thumb.info.width,
          h: thumb.info.height,
        },
        preview: {
          ...(await store(preview.data, 'image/webp')),
          w: preview.info.width,
          h: preview.info.height,
        },
      });
    }

    const json = JSON.stringify(images);
    const places = JSON.stringify(PLACES);
    await withSystem(db, async (tx) => {
      // Items spread over ten years, newest first in time; fake but unique content hashes.
      await tx.execute(sql`
        with img as (select (value)::jsonb as v, (ordinality - 1)::int as i from jsonb_array_elements(${json}::jsonb) with ordinality),
        plc as (select value as p, (ordinality - 1)::int as i from jsonb_array_elements(${places}::jsonb) with ordinality),
        gen as (
          select g, (g * 7919) % 12 as img_i, (g * 104729) % 10 as plc_i,
            now() - (g::double precision / ${count} * interval '3650 days') - ((g * 13) % 600) * interval '1 minute' as taken
          from generate_series(1, ${count}) g
        )
        insert into media.assets (space_id, kind, blob_key, size_bytes, sha256, mime_type, original_name,
          taken_at, width, height, city, country, latitude, longitude, camera_make, camera_model,
          metadata_extracted_at, derivatives_at)
        select ${space!.id}::uuid, 'photo', img.v->'original'->>'key', (img.v->'original'->>'size')::bigint,
          encode(sha256(convert_to('cloud-seed-' || gen.g, 'UTF8')), 'hex'), 'image/jpeg',
          'IMG_' || lpad(gen.g::text, 5, '0') || '.jpg', gen.taken, (img.v->>'w')::int, (img.v->>'h')::int,
          plc.p->>0, plc.p->>1, (plc.p->>2)::double precision, (plc.p->>3)::double precision,
          'Demo', 'Seed Camera', now(), now()
        from gen join img on img.i = gen.img_i join plc on plc.i = gen.plc_i
        on conflict do nothing`);
      for (const kind of ['thumb', 'preview'] as const) {
        await tx.execute(sql`
          with img as (select (value)::jsonb as v from jsonb_array_elements(${json}::jsonb))
          insert into media.derivatives (asset_id, kind, recipe, storage_pool, blob_key, mime_type, width, height, size_bytes, sha256)
          select a.id, ${kind}, 1, 'default', img.v->${kind}->>'key', 'image/webp', (img.v->${kind}->>'w')::int,
            (img.v->${kind}->>'h')::int, (img.v->${kind}->>'size')::bigint, img.v->${kind}->>'sha256'
          from media.assets a join img on img.v->'original'->>'key' = a.blob_key
          where a.space_id = ${space!.id}::uuid
          on conflict do nothing`);
      }
    });
    const [{ n } = { n: 0 }] = await withSystem(db, (tx) =>
      tx.execute<{ n: number }>(
        sql`select count(*)::int as n from media.assets where space_id = ${space!.id}::uuid`,
      ),
    );
    console.log(`${EMAIL} now has ${n} photos. Password: ${password}`);
  }
} finally {
  await close();
}
