import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { schema, withSystem, type Database } from '@keepbox/db';
import type { FastifyInstance, FastifyReply, FastifyRequest, InjectOptions } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import pkg from '../../../package.json' with { type: 'json' };
import { INTERNAL_CALL_SECRET } from '../../auth.ts';
import { scopesAllow } from '../../scopes.ts';
import type { Authenticated, IdentityService } from '../identity/service.ts';
import { OAUTH_SCOPES } from '../identity/oauth.ts';

/**
 * The MCP server (CLOUD-54, ADR-0038): files, photos, comments and activity
 * as tools for AI assistants, over Streamable HTTP at /mcp.
 *
 * Stateless: every request is authenticated and gets a fresh server whose
 * tools are only those the token's scopes allow. Tools call the regular API
 * in-process with the caller's own token, so authorization, row-level
 * security, validation and the scope table are exactly the API's.
 */

const TEXT_MAX_BYTES = 200_000;
const IMAGE_MAX_BYTES = 5_000_000;
/** upload_file: 25 MB decoded, so at most this much base64. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_BASE64 = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 1024; // room for line breaks

/**
 * Strict base64: whitespace (line breaks) is ignored, anything else must be the
 * standard alphabet with correct padding. Node's decoder skips bad characters
 * silently, so a round trip is what proves the bytes are the ones meant.
 */
export function decodeBase64(text: string): Buffer {
  // A file reference arrives as is when the client didn't substitute it.
  if (/^sha256:[0-9a-f]{64}:/i.test(text.trim()))
    throw new ApiError(
      400,
      'contentBase64 is a file reference the client did not replace with the file’s bytes',
    );
  const clean = text.replace(/\s+/g, '');
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean))
    throw new ApiError(400, 'contentBase64 is not valid base64');
  const bytes = Buffer.from(clean, 'base64');
  if (bytes.toString('base64') !== clean)
    throw new ApiError(400, 'contentBase64 is not valid base64');
  if (bytes.length > MAX_UPLOAD_BYTES) throw new ApiError(413, 'The file is over 25 MB');
  return bytes;
}
const IMAGE_EXTENSIONS: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};
const TEXT_TYPES =
  /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|typescript|x-sh|sql|toml|csv|x-ndjson|ld\+json|graphql))/;
const TEXT_EXTENSIONS =
  /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|yaml|yml|toml|ini|cfg|conf|log|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|zsh|sql|tex|srt|vtt|ics|vcf|env|gitignore)$/i;

interface Node {
  id: string;
  spaceId: string;
  parentId: string | null;
  kind: 'file' | 'folder';
  name: string;
  size: number | null;
  mimeType: string | null;
  updatedAt: string;
}

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface McpDeps {
  db: Database;
  identity: IdentityService;
  publicUrl: string;
  instanceName: () => Promise<string>;
}

export function mcpRoutes(deps: McpDeps) {
  const publicUrl = deps.publicUrl.replace(/\/$/, '');
  const resource = `${publicUrl}/mcp`;
  const metadataUrl = `${publicUrl}/.well-known/oauth-protected-resource/mcp`;

  return (app: FastifyInstance, _options: unknown, done: () => void) => {
    const cors = (reply: FastifyReply) =>
      reply
        .header('access-control-allow-origin', '*')
        .header(
          'access-control-allow-headers',
          'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id',
        )
        .header('access-control-expose-headers', 'www-authenticate, mcp-session-id')
        .header('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');

    // RFC 9728: where clients learn how to get a token for /mcp.
    const protectedResource = async () => ({
      resource,
      authorization_servers: [publicUrl],
      scopes_supported: OAUTH_SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: `${await deps.instanceName()} (Keepbox)`,
      resource_documentation: `${publicUrl}/api/docs`,
    });
    for (const path of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource',
    ])
      app.get(
        path,
        {
          config: { auth: 'public' },
          schema: { tags: ['mcp'], summary: 'Protected resource metadata (RFC 9728)' },
        },
        async (_request, reply) => cors(reply).send(await protectedResource()),
      );

    app.options(
      '/mcp',
      { config: { auth: 'public', crossOrigin: true }, schema: { hide: true } },
      (_r, reply) => cors(reply).code(204).send(),
    );

    const challenge = (
      reply: FastifyReply,
      status: 401 | 403,
      error: string | null,
      description: string,
    ) =>
      cors(reply)
        .code(status)
        .header(
          'www-authenticate',
          `Bearer resource_metadata="${metadataUrl}"${error ? `, error="${error}", error_description="${description}"` : ''}`,
        )
        .send({ error: error ?? 'unauthorized', error_description: description });

    const handler = async (request: FastifyRequest, reply: FastifyReply) => {
      // Only bearer tokens: cookies would make /mcp reachable cross-site.
      const token = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
      if (!token) return challenge(reply, 401, null, 'Sign in to use this server');
      const auth = await deps.identity.authenticate(token);
      if (!auth || auth.session.aal < 1)
        return challenge(reply, 401, 'invalid_token', 'The token is invalid or expired');
      const { session } = auth;
      const usable =
        (session.kind === 'oauth' && session.resource === resource) ||
        (session.kind === 'token' && !session.resource);
      if (!usable)
        return challenge(
          reply,
          401,
          'invalid_token',
          'Use a token issued for this MCP server, or a personal access token',
        );

      const server = buildServer(app, deps, auth, token, request.ip, publicUrl);
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }); // no session IDs: stateless
      reply.hijack();
      for (const [k, v] of Object.entries(cors(reply).getHeaders()))
        if (v !== undefined) reply.raw.setHeader(k, v);
      reply.raw.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    };
    const config = {
      auth: 'public' as const,
      crossOrigin: true,
      rateLimit: { max: 300, timeWindow: '1 minute' },
    };
    app.post(
      '/mcp',
      {
        config,
        // upload_file carries up to 25 MB as base64, plus the JSON-RPC envelope.
        bodyLimit: MAX_UPLOAD_BASE64 + 1024 * 1024,
        schema: { tags: ['mcp'], summary: 'MCP over Streamable HTTP (JSON-RPC)' },
      },
      handler,
    );
    // Stateless: no server-initiated stream and no sessions to end (the transport answers 405).
    app.get('/mcp', { config, schema: { hide: true } }, handler);
    app.delete('/mcp', { config, schema: { hide: true } }, handler);
    done();
  };
}

function buildServer(
  app: FastifyInstance,
  deps: McpDeps,
  auth: Authenticated,
  token: string,
  ip: string,
  publicUrl: string,
) {
  const scopes = auth.session.scopes ?? [];
  const server = new McpServer(
    { name: 'cloud', title: 'Keepbox', version: pkg.version },
    {
      instructions:
        'Files, photos, comments and activity in a private Keepbox installation, as the signed-in person. ' +
        'IDs are UUIDs. Use search_files or list_folder to find things, then read_file. ' +
        'Links in results open the item in the Keepbox web app.',
    },
  );

  /** The regular API, in-process, as this token. */
  async function api<T>(
    method: NonNullable<InjectOptions['method']>,
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const options: InjectOptions = {
      method,
      url: `/api/v1${url}`,
      headers: {
        authorization: `Bearer ${token}`,
        'x-cloud-internal': INTERNAL_CALL_SECRET,
        'x-forwarded-for': ip,
        ...((typeof body === 'string' || Buffer.isBuffer(body)) && {
          'content-type': 'application/octet-stream',
        }),
        ...headers,
      },
    };
    if (body !== undefined) options.payload = body as NonNullable<InjectOptions['payload']>;
    const res = await app.inject(options);
    if (res.statusCode >= 400) {
      let message = res.statusMessage;
      try {
        message = res.json<{ title?: string; detail?: string }>().title ?? message;
      } catch {
        /* not JSON */
      }
      throw new ApiError(res.statusCode, message);
    }
    if (res.headers['content-type']?.toString().startsWith('application/json'))
      return res.json<T>();
    return res.rawPayload as T;
  }

  const audit = (tool: string, args: Record<string, unknown>, ok: boolean) =>
    withSystem(deps.db, (tx) =>
      tx.insert(schema.auditEvents).values({
        action: 'mcp.tool_called',
        actorUserId: auth.user.id,
        resourceType: 'identity.user',
        resourceId: auth.user.id,
        // Which item, never what was written.
        details: {
          tool,
          ok,
          client: auth.session.clientName,
          ids: Object.fromEntries(
            Object.entries(args).filter(([k, v]) => /id$/i.test(k) && typeof v === 'string'),
          ),
        },
        ip,
      }),
    ).catch(() => undefined);

  const json = (value: unknown): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  });
  const fileLink = (id: string) => `${publicUrl}/files?open=${id}`;
  const node = (n: Node) => ({
    id: n.id,
    name: n.name,
    kind: n.kind,
    spaceId: n.spaceId,
    parentId: n.parentId,
    ...(n.kind === 'file' && { size: n.size, mimeType: n.mimeType }),
    updatedAt: n.updatedAt,
    link: fileLink(n.id),
  });
  let personalSpace: string | undefined;
  const mySpace = async () =>
    (personalSpace ??= (await api<{ id: string; kind: string }[]>('GET', '/spaces')).find(
      (s) => s.kind === 'personal',
    )?.id);
  /** Where a new item goes: inside a folder, or a space's top level (default: your own). */
  const location = async (spaceId?: string, parentId?: string) => {
    if (parentId) {
      const info = await api<{ node: Node }>('GET', `/files/${parentId}`);
      if (info.node.kind !== 'folder') throw new ApiError(400, 'parentId must be a folder');
      return { spaceId: info.node.spaceId, parentId };
    }
    const space = spaceId ?? (await mySpace());
    if (!space) throw new ApiError(400, 'Give a spaceId (list_spaces shows them)');
    return { spaceId: space, parentId: undefined };
  };

  type Annotations = {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  function tool<S extends z.ZodRawShape>(
    name: string,
    needs: Parameters<typeof scopesAllow>[1],
    config: { title: string; description: string; input: S; annotations: Annotations },
    run: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
  ) {
    // Tools the token can't use aren't offered at all.
    if (!scopesAllow(scopes, needs)) return;
    server.registerTool(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema: config.input,
        annotations: { openWorldHint: false, ...config.annotations },
      },
      (async (args: z.infer<z.ZodObject<S>>) => {
        try {
          const result = await run(args);
          void audit(name, args, true);
          return result;
        } catch (err) {
          void audit(name, args, false);
          const message =
            err instanceof ApiError
              ? err.status === 404
                ? 'Not found, or you can’t see it'
                : err.status === 403
                  ? `Not allowed: ${err.message}`
                  : err.message
              : 'Something went wrong';
          return { content: [{ type: 'text', text: message }], isError: true };
        }
      }) as never,
    );
  }

  const id = z.uuid();
  const read = { readOnlyHint: true };

  // ---- files ----
  tool(
    'list_spaces',
    'files:read',
    {
      title: 'List spaces',
      description: 'Your personal space and the team spaces you belong to.',
      input: {},
      annotations: read,
    },
    async () => json(await api('GET', '/spaces')),
  );

  tool(
    'list_folder',
    'files:read',
    {
      title: 'List a folder',
      description:
        'What is inside a folder, or at the top of a space. With neither folderId nor spaceId, lists the top of your personal space.',
      input: { folderId: id.optional(), spaceId: id.optional() },
      annotations: read,
    },
    async ({ folderId, spaceId }) => {
      const loc = await location(spaceId, folderId);
      const q = new URLSearchParams({
        spaceId: loc.spaceId,
        ...(loc.parentId && { parentId: loc.parentId }),
      });
      const items = await api<Node[]>('GET', `/files?${q.toString()}`);
      return json(items.map(node));
    },
  );

  tool(
    'search_files',
    'files:read',
    {
      title: 'Search files',
      description:
        'Find files and folders by name (part of the name is enough), anywhere you can see them.',
      input: {
        query: z.string().min(1).max(200),
        kind: z.enum(['file', 'folder']).optional(),
        limit: z.number().int().min(1).max(100).default(25),
      },
      annotations: read,
    },
    async ({ query, kind, limit }) => {
      const q = new URLSearchParams({ q: query, limit: String(limit), ...(kind && { kind }) });
      return json((await api<Node[]>('GET', `/files/search?${q.toString()}`)).map(node));
    },
  );

  tool(
    'get_file_info',
    'files:read',
    {
      title: 'File details',
      description: 'Details of a file or folder, including the folders it is in.',
      input: { id },
      annotations: read,
    },
    async ({ id: nodeId }) => {
      const info = await api<{ node: Node; ancestors: { id: string; name: string }[] }>(
        'GET',
        `/files/${nodeId}`,
      );
      return json({
        ...node(info.node),
        path: `/${[...info.ancestors.map((a) => a.name), info.node.name].join('/')}`,
      });
    },
  );

  tool(
    'read_file',
    'files:read',
    {
      title: 'Read a file',
      description:
        'The contents of a text file (up to 200 KB) or an image (up to 5 MB). Other files return their details and a link.',
      input: { id },
      annotations: read,
    },
    async ({ id: nodeId }) => {
      const { node: n } = await api<{ node: Node }>('GET', `/files/${nodeId}`);
      if (n.kind === 'folder') throw new ApiError(400, 'That’s a folder: use list_folder');
      // Uploads sometimes arrive as generic bytes: go by the name then.
      const ext = /\.([a-z0-9]+)$/i.exec(n.name)?.[1]?.toLowerCase() ?? '';
      const mime =
        n.mimeType && n.mimeType !== 'application/octet-stream'
          ? n.mimeType
          : (IMAGE_EXTENSIONS[ext] ?? n.mimeType ?? '');
      if (Object.values(IMAGE_EXTENSIONS).includes(mime)) {
        if ((n.size ?? 0) > IMAGE_MAX_BYTES)
          return json({ ...node(n), note: 'Too large to show here; open the link.' });
        const bytes = await api<Buffer>('GET', `/files/${nodeId}/content`);
        return { content: [{ type: 'image', data: bytes.toString('base64'), mimeType: mime }] };
      }
      if (TEXT_TYPES.test(mime) || TEXT_EXTENSIONS.test(n.name)) {
        const bytes = await api<Buffer>('GET', `/files/${nodeId}/content`);
        const text = bytes.subarray(0, TEXT_MAX_BYTES).toString('utf8');
        const cut = bytes.length > TEXT_MAX_BYTES;
        return {
          content: [
            { type: 'text', text },
            ...(cut
              ? [
                  {
                    type: 'text' as const,
                    text: `[Only the first 200 KB of ${bytes.length} bytes are shown.]`,
                  },
                ]
              : []),
          ],
        };
      }
      return json({ ...node(n), note: 'This kind of file can’t be read here yet; open the link.' });
    },
  );

  tool(
    'create_folder',
    'files:write',
    {
      title: 'Create a folder',
      description:
        'A new folder inside parentId, or at the top of a space (default: your personal space).',
      input: { name: z.string().min(1).max(255), parentId: id.optional(), spaceId: id.optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ name, parentId, spaceId }) => {
      const loc = await location(spaceId, parentId);
      return json(node(await api<Node>('POST', '/files/folders', { name, ...loc })));
    },
  );

  tool(
    'write_text_file',
    'files:write',
    {
      title: 'Write a text file',
      description:
        'Creates a text file, inside parentId or at the top of a space (default: your personal space). ' +
        'If a file with that name exists: "version" saves a new version of it (older ones stay restorable), ' +
        '"rename" keeps both, "fail" stops.',
      input: {
        name: z.string().min(1).max(255),
        content: z.string().max(5_000_000),
        parentId: id.optional(),
        spaceId: id.optional(),
        ifExists: z.enum(['version', 'rename', 'fail']).default('fail'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ name, content, parentId, spaceId, ifExists }) => {
      const loc = await location(spaceId, parentId);
      const q = new URLSearchParams({
        name,
        spaceId: loc.spaceId,
        onConflict: ifExists,
        ...(loc.parentId && { parentId: loc.parentId }),
      });
      const res = await api<{ node: Node; created: boolean }>(
        'PUT',
        `/files/content?${q.toString()}`,
        content,
      );
      return json({ ...node(res.node), created: res.created });
    },
  );

  tool(
    'upload_file',
    'files:write',
    {
      title: 'Upload a file',
      description:
        'FILE REFERENCES: contentBase64 accepts a file reference of the form sha256:<hash>:<path>; ' +
        "the client replaces it with the file's base64 bytes before sending. " +
        'Uploads any file (PDF, image, document, archive) from its bytes, stored exactly as given. ' +
        'Same placement as write_text_file: inside parentId or at the top of a space (default: your personal space). ' +
        'If a file with that name exists: "version" saves a new version of it (older ones stay restorable), ' +
        '"rename" keeps both, "fail" stops. Up to 25 MB. ' +
        'Returns size and sha256 of the stored bytes, to check against the local file.',
      input: {
        name: z.string().min(1).max(255).describe('File name, with its extension'),
        contentBase64: z
          .string()
          .min(1)
          .max(MAX_UPLOAD_BASE64)
          .describe('base64-encoded file content'),
        mimeType: z
          .string()
          .regex(/^[\w.+-]+\/[\w.+-]+$/)
          .optional()
          .describe('Default: from the extension (application/pdf for .pdf)'),
        parentId: id.optional(),
        spaceId: id.optional(),
        ifExists: z.enum(['version', 'rename', 'fail']).default('fail'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ name, contentBase64, mimeType, parentId, spaceId, ifExists }) => {
      const bytes = decodeBase64(contentBase64);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const loc = await location(spaceId, parentId);
      const q = new URLSearchParams({
        name,
        spaceId: loc.spaceId,
        onConflict: ifExists,
        ...(loc.parentId && { parentId: loc.parentId }),
      });
      // The API checks the hash too, so what's stored is exactly what was sent.
      const res = await api<{
        node: Node;
        version: { size: number; sha256: string };
        created: boolean;
      }>('PUT', `/files/content?${q.toString()}`, bytes, {
        'x-content-sha256': sha256,
        ...(mimeType && { 'content-type': mimeType }),
      });
      return json({
        ...node(res.node),
        size: res.version.size,
        sha256: res.version.sha256,
        created: res.created,
      });
    },
  );

  tool(
    'move_or_rename',
    'files:write',
    {
      title: 'Move or rename',
      description: 'Renames a file or folder, moves it into another folder (same space), or both.',
      input: { id, name: z.string().min(1).max(255).optional(), parentId: id.optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ id: nodeId, name, parentId }) => {
      if (!name && !parentId) throw new ApiError(400, 'Give a new name, a new parentId, or both');
      return json(
        node(
          await api<Node>('PATCH', `/files/${nodeId}`, {
            ...(name && { name }),
            ...(parentId && { parentId }),
          }),
        ),
      );
    },
  );

  tool(
    'move_to_trash',
    'files:write',
    {
      title: 'Move to trash',
      description:
        'Moves a file or folder to the trash. It can be restored from the trash in the web app.',
      input: { id },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id: nodeId }) => {
      await api('POST', `/files/${nodeId}/trash`, {});
      return json({ trashed: nodeId });
    },
  );

  // ---- photos ----
  tool(
    'search_photos',
    'photos:read',
    {
      title: 'Search photos',
      description:
        'Photos and videos in your libraries, newest first. Filter by words (titles, places, tags, people), dates (ISO 8601) or favorites.',
      input: {
        query: z.string().max(200).optional(),
        from: z.iso.datetime({ offset: true }).optional(),
        to: z.iso.datetime({ offset: true }).optional(),
        favorites: z.boolean().optional(),
        kind: z.enum(['photo', 'video']).optional(),
        limit: z.number().int().min(1).max(100).default(25),
      },
      annotations: read,
    },
    async ({ query, from, to, favorites, kind, limit }) => {
      const q = new URLSearchParams({
        limit: String(limit),
        ...(query && { q: query }),
        ...(from && { from: new Date(from).toISOString() }),
        ...(to && { to: new Date(to).toISOString() }),
        ...(favorites && { favorites: 'true' }),
        ...(kind && { kind }),
      });
      const page = await api<{
        items: {
          id: string;
          kind: string;
          title: string | null;
          originalName: string | null;
          takenAt: string | null;
          width: number | null;
          height: number | null;
          favorite: boolean;
        }[];
      }>('GET', `/media/timeline?${q.toString()}`);
      return json(
        page.items.map((a) => ({
          id: a.id,
          kind: a.kind,
          title: a.title ?? a.originalName,
          takenAt: a.takenAt,
          size: a.width && a.height ? `${a.width}×${a.height}` : null,
          favorite: a.favorite,
          link: `${publicUrl}/photos?open=${a.id}`,
        })),
      );
    },
  );

  tool(
    'view_photo',
    'photos:read',
    {
      title: 'View a photo',
      description: 'Shows a photo (or a video’s poster frame) as an image, at preview size.',
      input: { id },
      annotations: read,
    },
    async ({ id: assetId }) => {
      const asset = await api<{ kind: string; renditions: { preview?: string; poster?: string } }>(
        'GET',
        `/media/assets/${assetId}`,
      );
      const kind = asset.kind === 'video' ? 'poster' : 'preview';
      if (!asset.renditions[kind])
        throw new ApiError(409, 'Its preview isn’t ready yet; try again in a moment');
      const bytes = await api<Buffer>('GET', `/media/assets/${assetId}/rendition/${kind}`);
      return {
        content: [{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/webp' }],
      };
    },
  );

  // ---- comments ----
  const target = z.enum(['file', 'photo']).default('file');
  const typeOf = (t: 'file' | 'photo') => (t === 'file' ? 'files.node' : 'media.asset');
  tool(
    'list_comments',
    'comments:read',
    {
      title: 'Read comments',
      description: 'The comments on a file, folder or photo.',
      input: { id, on: target },
      annotations: read,
    },
    async ({ id: itemId, on }) => {
      const res = await api<{
        comments: { author: { name: string } | null; body: string; createdAt: string }[];
        people: Record<string, string>;
      }>('GET', `/comments/${typeOf(on)}/${itemId}`);
      // Mentions are stored as @{id}; show names.
      const named = (body: string) =>
        body.replace(
          /@\{([0-9a-f-]{36})\}/g,
          (_m, uid: string) => `@${res.people[uid] ?? 'someone'}`,
        );
      return json(
        res.comments.map((c) => ({
          author: c.author?.name ?? 'Deleted account',
          at: c.createdAt,
          text: named(c.body),
        })),
      );
    },
  );

  tool(
    'add_comment',
    'comments:write',
    {
      title: 'Comment',
      description:
        'Adds a comment to a file, folder or photo, as you. People who follow it are notified.',
      input: { id, on: target, text: z.string().min(1).max(5000) },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ id: itemId, on, text }) => {
      await api('POST', `/comments/${typeOf(on)}/${itemId}`, { body: text });
      return json({ commented: itemId });
    },
  );

  // ---- activity ----
  tool(
    'recent_activity',
    'activity:read',
    {
      title: 'Recent activity',
      description:
        'What happened recently to files you can see: uploads, changes, shares, comments.',
      input: { limit: z.number().int().min(1).max(100).default(30) },
      annotations: read,
    },
    async ({ limit }) => {
      const res = await api<{
        items: {
          action: string;
          at: string;
          count: number;
          actor: { name?: string | null; you?: boolean } | null;
          item: { id: string; name: string; kind: string };
        }[];
      }>('GET', `/activity?limit=${limit}`);
      return json(
        res.items.map((e) => ({
          at: e.at,
          who: e.actor?.you ? 'you' : (e.actor?.name ?? 'someone'),
          action: e.action,
          ...(e.count > 1 && { times: e.count }),
          item: { id: e.item.id, name: e.item.name, kind: e.item.kind, link: fileLink(e.item.id) },
        })),
      );
    },
  );

  return server;
}
