import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { contentTypeFor, type FilesService } from '@keepbox/files';
import type { MediaLibrary } from '@keepbox/media';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../auth.ts';
import { notFound } from '../../http-error.ts';
import { fileContent, openRange, parseRange, sendContent } from '../files/serve.ts';

/** How long a playback link works: long enough for a film, paused and resumed. */
const TTL_SECONDS = 12 * 60 * 60;

interface Ticket {
  /** m: a Photos item (its streamable copy, else the original); f: a file. */
  k: 'm' | 'f';
  id: string;
  /** Whose access it is: checked again on every request. */
  u: string;
  /** Expiry, seconds since the epoch. */
  e: number;
}

/**
 * Playback links (AirPlay): a video URL that works without the sign-in
 * header, for players that fetch it themselves (an Apple TV). Each link is
 * for one item, signed, and expires after 12 hours; every request is served
 * as the person who asked for it, so losing access stops it too.
 */
export function playbackRoutes(deps: {
  media: MediaLibrary;
  files: FilesService;
  appSecret: string;
  publicUrl: string;
}) {
  const key = Buffer.from(hkdfSync('sha256', deps.appSecret, 'keepbox', 'playback-links v1', 32));
  // 16 bytes of HMAC-SHA256: plenty against forgery, and the link stays short
  // (a path segment is at most 100 characters).
  const sign = (body: string) =>
    createHmac('sha256', key).update(body).digest().subarray(0, 16).toString('base64url');
  const uuidBytes = (id: string) => Buffer.from(id.replace(/-/g, ''), 'hex');
  const uuidOf = (b: Buffer) =>
    b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  /** kind (1 byte) · item (16) · person (16) · expiry (4), base64url. */
  const encode = (t: Ticket) => {
    const expiry = Buffer.alloc(4);
    expiry.writeUInt32BE(t.e);
    return Buffer.concat([Buffer.from(t.k), uuidBytes(t.id), uuidBytes(t.u), expiry]).toString(
      'base64url',
    );
  };
  const decode = (body: string): Ticket | null => {
    const b = Buffer.from(body, 'base64url');
    if (b.length !== 37) return null;
    const k = b.subarray(0, 1).toString();
    if (k !== 'm' && k !== 'f') return null;
    return {
      k,
      id: uuidOf(b.subarray(1, 17)),
      u: uuidOf(b.subarray(17, 33)),
      e: b.readUInt32BE(33),
    };
  };
  const issue = (t: Ticket, name: string) => {
    const body = encode(t);
    const safe = encodeURIComponent(name.replace(/[/\\]/g, '_'));
    return `${deps.publicUrl.replace(/\/+$/, '')}/api/v1/play/${body}.${sign(body)}/${safe}`;
  };
  const verify = (ticket: string): Ticket => {
    const [body, mac] = ticket.split('.');
    if (!body || !mac) throw notFound();
    const expected = Buffer.from(sign(body));
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw notFound();
    const t = decode(body);
    if (!t || t.e < Date.now() / 1000) throw notFound();
    return t;
  };

  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const uid = (r: FastifyRequest) => requireAuth(r).user.id;
    const Link = z.object({ url: z.string(), expiresAt: z.string() });
    const expiry = () => Math.floor(Date.now() / 1000) + TTL_SECONDS;

    app.get(
      '/media/assets/:id/playback-link',
      {
        config: { auth: 'user' },
        schema: {
          tags: ['media'],
          summary: 'A link to play this video without signing in (AirPlay), for 12 hours',
          params: z.object({ id: z.uuid() }),
          response: { 200: Link },
        },
      },
      async (request) => {
        const who = uid(request);
        // Only for something you can play now.
        const { asset, stream } = await deps.media.openOriginal(who, request.params.id, {
          start: 0,
          end: 0,
        });
        stream.body.destroy();
        const t: Ticket = { k: 'm', id: asset.id, u: who, e: expiry() };
        const base = (asset.originalName ?? asset.id).replace(/\.[^.]+$/, '');
        return { url: issue(t, `${base}.mp4`), expiresAt: new Date(t.e * 1000).toISOString() };
      },
    );

    app.get(
      '/files/:id/playback-link',
      {
        config: { auth: 'user' },
        schema: {
          tags: ['files'],
          summary: 'A link to play this file without signing in (AirPlay), for 12 hours',
          params: z.object({ id: z.uuid() }),
          response: { 200: Link },
        },
      },
      async (request) => {
        const who = uid(request);
        const opened = await deps.files.openContent(who, request.params.id, {
          range: { start: 0, end: 0 },
        });
        opened.stream.body.destroy();
        const t: Ticket = { k: 'f', id: opened.node.id, u: who, e: expiry() };
        return {
          url: issue(t, opened.node.name),
          expiresAt: new Date(t.e * 1000).toISOString(),
        };
      },
    );

    app.get(
      '/play/:ticket/:name',
      {
        config: { auth: 'public' },
        schema: {
          tags: ['media'],
          summary: 'Plays what a playback link points to (ranges supported)',
          params: z.object({ ticket: z.string().max(100), name: z.string().max(1000) }),
        },
      },
      async (request, reply) => {
        const t = verify(request.params.ticket);
        const range = parseRange(request.headers.range);
        if (t.k === 'f') {
          const opened = await openRange(() =>
            deps.files.openContent(t.u, t.id, { ...(range && { range }) }),
          );
          const content = fileContent(opened);
          return sendContent(
            reply,
            { ...content, mimeType: contentTypeFor(content.mimeType, content.name) },
            { inline: true, range },
          );
        }
        // The streamable copy when there is one, else the original.
        const copy = await deps.media
          .openRendition(t.u, t.id, 'video', range)
          .catch((err: unknown) => {
            if ((err as { statusCode?: number }).statusCode === 404) return null;
            throw err;
          });
        if (copy) {
          return sendContent(
            reply,
            {
              name: request.params.name,
              mimeType: copy.derivative.mimeType,
              sha256: copy.derivative.sha256,
              stream: copy.stream,
            },
            { inline: true, range },
          );
        }
        const { asset, stream } = await openRange(() => deps.media.openOriginal(t.u, t.id, range));
        return sendContent(
          reply,
          {
            name: asset.originalName ?? request.params.name,
            mimeType: contentTypeFor(asset.mimeType, asset.originalName ?? ''),
            sha256: asset.sha256,
            stream,
          },
          { inline: true, range },
        );
      },
    );
    done();
  };
}
