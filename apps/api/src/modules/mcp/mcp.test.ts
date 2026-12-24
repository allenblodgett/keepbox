import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { schema, withSystem } from '@keepbox/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createAdmin,
  createHarness,
  createUser,
  login,
  randomIp,
  type Harness,
} from '../../../test/harness.ts';

/** The MCP server (CLOUD-54), driven by the official MCP client over real HTTP. */
let h: Harness;
let base: string;
let me: { token: string; id: string; space: string };
let bob: { token: string; space: string };
const RESOURCE = 'http://cloud.test/mcp';
const REDIRECT = 'https://assistant.example.test/callback';

type Text = { type: 'text'; text: string };
type Result = {
  content: (Text | { type: 'image'; data: string; mimeType: string })[];
  isError?: boolean;
};

/** Connects an app to Olive's account through OAuth, for the MCP server. */
async function mcpToken(scope: string, resource = RESOURCE) {
  const reg = await h.app.inject({
    method: 'POST',
    url: '/api/v1/oauth/register',
    headers: { 'x-forwarded-for': randomIp() },
    payload: {
      client_name: 'Assistant',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
    },
  });
  const { client_id } = reg.json<{ client_id: string }>();
  const verifier = randomBytes(32).toString('base64url');
  const params = {
    response_type: 'code',
    client_id,
    redirect_uri: REDIRECT,
    scope,
    resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  };
  const decided = await call(h, 'POST', '/auth/oauth/decide', {
    token: me.token,
    body: { params, approve: true },
  });
  const code = new URL(decided.json<{ redirectTo: string }>().redirectTo).searchParams.get('code')!;
  const res = await h.app.inject({
    method: 'POST',
    url: '/api/v1/oauth/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': randomIp() },
    payload: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      resource,
    }).toString(),
  });
  return res.json<{ access_token: string }>().access_token;
}

async function connect(token: string) {
  const client = new Client({ name: 'cloud-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
const callTool = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as Result;
const parsed = <T>(r: Result) => JSON.parse((r.content[0] as Text).text) as T;

beforeAll(async () => {
  h = await createHarness();
  base = await h.app.listen({ port: 0, host: '127.0.0.1' });
  const a = await createAdmin(h);
  const people = await Promise.all(
    ['Olive', 'Bob'].map(async (name) => {
      const { email, id } = await createUser(h, a.token, name);
      const auth = await login(h, email);
      const spaces = (await call(h, 'GET', '/spaces', { token: auth.token })).json<
        { id: string; kind: string }[]
      >();
      return { token: auth.token, id, space: spaces.find((s) => s.kind === 'personal')!.id };
    }),
  );
  me = people[0]!;
  bob = people[1]!;
});
afterAll(async () => {
  // The client's kept-alive connections would hold the server open.
  h.app.server.closeAllConnections();
  await h.close();
});

describe('finding the server and signing in', () => {
  it('publishes protected resource metadata and challenges unauthenticated clients', async () => {
    const meta = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(await meta.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: ['http://cloud.test'],
    });
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      'resource_metadata="http://cloud.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it('accepts only tokens meant for it', async () => {
    const reject = async (token: string) =>
      (
        await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        })
      ).status;
    expect(await reject(me.token)).toBe(401); // a browser session
    expect(await reject(await mcpToken('files:read', 'http://cloud.test'))).toBe(401); // a token for the API
    expect(await reject('cloud_oat_nonsense')).toBe(401);
  });
});

describe('tools', () => {
  it('offers only what the token’s scopes allow', async () => {
    const client = await connect(await mcpToken('files:read'));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'get_file_info',
      'list_folder',
      'list_spaces',
      'read_file',
      'search_files',
    ]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    await client.close();
  });

  it('works with files, folders and comments as the person', async () => {
    const client = await connect(await mcpToken('files:write comments:write'));
    const folder = parsed<{ id: string }>(
      await callTool(client, 'create_folder', { name: 'Assistant notes' }),
    );
    const written = parsed<{ id: string; created: boolean }>(
      await callTool(client, 'write_text_file', {
        name: 'plan.md',
        content: '# Plan\n\nShip it.',
        parentId: folder.id,
      }),
    );
    expect(written.created).toBe(true);

    const read = await callTool(client, 'read_file', { id: written.id });
    expect((read.content[0] as Text).text).toBe('# Plan\n\nShip it.');
    const again = await callTool(client, 'write_text_file', {
      name: 'plan.md',
      content: 'v2',
      parentId: folder.id,
    });
    expect((again.content[0] as Text).text).toMatch(/exist/i);
    expect(again.isError).toBe(true);
    await callTool(client, 'write_text_file', {
      name: 'plan.md',
      content: 'v2',
      parentId: folder.id,
      ifExists: 'version',
    });
    expect((await callTool(client, 'read_file', { id: written.id })).content[0]).toMatchObject({
      text: 'v2',
    });

    const found = parsed<{ id: string; link: string }[]>(
      await callTool(client, 'search_files', { query: 'PLAN' }),
    );
    expect(found.map((f) => f.id)).toContain(written.id);
    expect(found[0]!.link).toMatch(/^http:\/\/cloud\.test\/files\?open=/);
    const listed = parsed<{ name: string }[]>(
      await callTool(client, 'list_folder', { folderId: folder.id }),
    );
    expect(listed.map((n) => n.name)).toEqual(['plan.md']);
    const info = parsed<{ path: string }>(
      await callTool(client, 'get_file_info', { id: written.id }),
    );
    expect(info.path).toBe('/Assistant notes/plan.md');

    await callTool(client, 'add_comment', { id: written.id, text: 'Drafted by the assistant' });
    const comments = parsed<{ author: string; text: string }[]>(
      await callTool(client, 'list_comments', { id: written.id }),
    );
    expect(comments).toMatchObject([{ author: 'Olive', text: 'Drafted by the assistant' }]);

    await callTool(client, 'move_or_rename', { id: written.id, name: 'final-plan.md' });
    await callTool(client, 'move_to_trash', { id: written.id });
    expect(
      parsed<unknown[]>(await callTool(client, 'list_folder', { folderId: folder.id })),
    ).toEqual([]);

    // Every call is in the audit log, with ids but not contents.
    const audited = await withSystem(h.db.db, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'mcp.tool_called'),
            eq(schema.auditEvents.actorUserId, me.id),
          ),
        ),
    );
    expect(audited.length).toBeGreaterThanOrEqual(10);
    expect(JSON.stringify(audited.map((a) => a.details))).not.toContain('Ship it');
    await client.close();
  });

  it('shows images, and never what the person can’t see', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const up = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${me.space}&name=dot.png`,
      headers: {
        authorization: `Bearer ${me.token}`,
        'content-type': 'application/octet-stream',
        'x-forwarded-for': randomIp(),
      },
      payload: png,
    });
    const imageId = up.json<{ node: { id: string } }>().node.id;
    const secret = await call(h, 'POST', '/files/folders', {
      token: bob.token,
      body: { spaceId: bob.space, name: 'Bob private' },
    });
    const bobsId = secret.json<{ id: string }>().id;

    const client = await connect(await mcpToken('files:read'));
    const image = await callTool(client, 'read_file', { id: imageId });
    expect(image.content[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      data: png.toString('base64'),
    });
    const hidden = await callTool(client, 'get_file_info', { id: bobsId });
    expect(hidden).toMatchObject({
      isError: true,
      content: [{ text: 'Not found, or you can’t see it' }],
    });
    const searched = parsed<{ name: string }[]>(
      await callTool(client, 'search_files', { query: 'Bob private' }),
    );
    expect(searched).toEqual([]);
    // A read-only token can't write, even by calling a tool it wasn't offered.
    const sneaky = await callTool(client, 'create_folder', { name: 'x' }).catch((err: Error) => ({
      error: err.message,
    }));
    expect(JSON.stringify(sneaky)).toMatch(/not found|Tool create_folder/i);
    await client.close();
  });

  it('uploads binary files byte for byte', async () => {
    const client = await connect(await mcpToken('files:read files:write'));
    // A PDF-like payload with every byte value, plus some past 1 MiB (the old body limit).
    const pdf = Buffer.concat([
      Buffer.from('%PDF-1.7\n'),
      Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      randomBytes(1_500_000),
    ]);
    const sha = createHash('sha256').update(pdf).digest('hex');
    const up = parsed<{
      id: string;
      kind: string;
      size: number;
      sha256: string;
      mimeType: string;
      link: string;
    }>(
      await callTool(client, 'upload_file', {
        name: 'front-page.pdf',
        contentBase64: pdf.toString('base64').replace(/(.{76})/g, '$1\n'), // MIME line breaks are fine
      }),
    );
    expect(up).toMatchObject({
      kind: 'file',
      size: pdf.length,
      sha256: sha,
      mimeType: 'application/pdf',
    });
    expect(up.link).toMatch(/files\?open=/);
    const stored = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files/${up.id}/content`,
      headers: { authorization: `Bearer ${me.token}`, 'x-forwarded-for': randomIp() },
    });
    expect(stored.rawPayload.equals(pdf)).toBe(true);
    expect(stored.headers.etag).toBe(`"${sha}"`);
    // A script polling the folder over REST sees the hash without downloading.
    const listing = await h.app.inject({
      method: 'GET',
      url: `/api/v1/files?spaceId=${me.space}`,
      headers: { authorization: `Bearer ${me.token}`, 'x-forwarded-for': randomIp() },
    });
    expect(
      listing.json<{ id: string; sha256: string }[]>().find((n) => n.id === up.id),
    ).toMatchObject({ sha256: sha, size: pdf.length });

    const taken = await callTool(client, 'upload_file', {
      name: 'front-page.pdf',
      contentBase64: 'AAAA',
    });
    expect(taken.isError).toBe(true);
    expect((taken.content[0] as Text).text).toMatch(/exist/i);
    const renamed = parsed<{ name: string; mimeType: string }>(
      await callTool(client, 'upload_file', {
        name: 'front-page.pdf',
        contentBase64: 'AAAA',
        ifExists: 'rename',
        mimeType: 'application/x-test',
      }),
    );
    expect(renamed.name).not.toBe('front-page.pdf');
    expect(renamed.mimeType).toBe('application/x-test');

    for (const bad of ['not base64!', 'AAA', 'AAB=', '====']) {
      const res = await callTool(client, 'upload_file', { name: 'bad.bin', contentBase64: bad });
      expect(res, bad).toMatchObject({
        isError: true,
        content: [{ text: 'contentBase64 is not valid base64' }],
      });
    }
    await client.close();
  });

  it('says so when a file reference arrives unreplaced', async () => {
    const client = await connect(await mcpToken('files:write'));
    const res = await callTool(client, 'upload_file', {
      name: 'x.pdf',
      contentBase64: `sha256:${'a'.repeat(64)}:/tmp/outputs/x.pdf`,
    });
    expect(res.isError).toBe(true);
    expect((res.content[0] as Text).text).toMatch(/file reference the client did not replace/);
    const tools = await client.listTools();
    expect(tools.tools.find((t) => t.name === 'upload_file')?.description).toMatch(
      /^FILE REFERENCES: contentBase64 accepts a file reference of the form sha256:<hash>:<path>;/,
    );
    await client.close();
  });

  it('lets a script pull new files from one folder with a read-only token', async () => {
    const client = await connect(await mcpToken('files:write'));
    const folder = parsed<{ id: string }>(
      await callTool(client, 'create_folder', { name: 'Threat Ledger' }),
    );
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(70_000)]);
    const sha = createHash('sha256').update(pdf).digest('hex');
    const up = parsed<{ id: string }>(
      await callTool(client, 'upload_file', {
        name: '2026-12-23.pdf',
        contentBase64: pdf.toString('base64'),
        parentId: folder.id,
      }),
    );
    await client.close();

    const t = await call(h, 'POST', '/auth/tokens', {
      token: me.token,
      body: { name: 'Ledger printer', scopes: ['files:read'], expiresInDays: 366 },
    });
    const pat = t.json<{ token: string }>().token;
    const get = (url: string) =>
      h.app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${pat}`, 'x-forwarded-for': randomIp() },
      });

    const children = await get(`/api/v1/folders/${folder.id}/children`);
    expect(children.statusCode).toBe(200);
    expect(children.json()).toEqual([
      {
        id: up.id,
        name: '2026-12-23.pdf',
        kind: 'file',
        size: pdf.length,
        mimeType: 'application/pdf',
        sha256: sha,
        updatedAt: expect.any(String) as unknown,
        modifiedAt: expect.any(String) as unknown,
      },
    ]);
    const content = await get(`/api/v1/files/${up.id}/content`);
    expect(content.statusCode).toBe(200);
    expect(content.headers['content-type']).toBe('application/pdf');
    expect(content.rawPayload.equals(pdf)).toBe(true);

    expect((await get(`/api/v1/folders/${up.id}/children`)).statusCode).toBe(400);
    // Read-only: the token can't upload.
    const write = await h.app.inject({
      method: 'PUT',
      url: `/api/v1/files/content?spaceId=${me.space}&parentId=${folder.id}&name=x.pdf`,
      headers: {
        authorization: `Bearer ${pat}`,
        'content-type': 'application/octet-stream',
        'x-forwarded-for': randomIp(),
      },
      payload: Buffer.from('x'),
    });
    expect(write.statusCode).toBe(403);
  });

  it('works with a personal access token too', async () => {
    const t = await call(h, 'POST', '/auth/tokens', {
      token: me.token,
      body: { name: 'Claude Code', scopes: ['files:read'] },
    });
    const client = await connect(t.json<{ token: string }>().token);
    const spaces = parsed<{ kind: string }[]>(await callTool(client, 'list_spaces'));
    expect(spaces.map((s) => s.kind)).toContain('personal');
    await client.close();
  });
});
