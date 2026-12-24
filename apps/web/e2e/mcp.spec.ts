import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

/** The MCP server (CLOUD-54), through the web server like a real assistant. */
test.use({ storageState: STORAGE_STATE });
const REDIRECT = 'https://assistant.example.test/callback';

test('an AI assistant connects with OAuth and uses the tools', async ({
  page,
  request,
  baseURL,
}) => {
  const mcp = `${baseURL}/mcp`;
  const appName = `Assistant ${randomBytes(2).toString('hex')}`;
  const rpc = (token: string | null, method: string, params: object = {}) =>
    request.post('/mcp', {
      headers: {
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      data: { jsonrpc: '2.0', id: 1, method, params },
    });

  // Discovery, as a client does it: 401 → resource metadata → authorization server.
  const unauth = await rpc(null, 'tools/list');
  expect(unauth.status()).toBe(401);
  expect(unauth.headers()['www-authenticate']).toContain(
    '/.well-known/oauth-protected-resource/mcp',
  );
  const resource = (await (
    await request.get('/.well-known/oauth-protected-resource/mcp')
  ).json()) as {
    resource: string;
    authorization_servers: string[];
  };
  expect(resource.resource).toBe(mcp);

  const reg = await request.post('/api/v1/oauth/register', {
    data: { client_name: appName, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  let callback: URL | null = null;
  await page.route('https://assistant.example.test/**', (route) => {
    callback = new URL(route.request().url());
    return route.fulfill({ body: 'ok', contentType: 'text/plain' });
  });
  const params = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: REDIRECT,
    scope: 'files:read files:write',
    resource: mcp,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  await page.goto(`/oauth/authorize?${params.toString()}`);
  await expect(page.getByText('wants to connect an AI assistant to your account')).toBeVisible();
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect.poll(() => callback?.searchParams.get('code')).toBeTruthy();
  const token = await request.post('/api/v1/oauth/token', {
    form: {
      grant_type: 'authorization_code',
      client_id,
      code: callback!.searchParams.get('code')!,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      resource: mcp,
    },
  });
  const { access_token } = (await token.json()) as { access_token: string };

  const init = await rpc(access_token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '1' },
  });
  expect(init.status()).toBe(200);
  expect(
    ((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name,
  ).toBe('cloud');
  const list = (await (await rpc(access_token, 'tools/list')).json()) as {
    result: { tools: { name: string }[] };
  };
  expect(list.result.tools.map((t) => t.name)).toContain('write_text_file');
  const name = `mcp-${randomBytes(3).toString('hex')}.md`;
  const wrote = await rpc(access_token, 'tools/call', {
    name: 'write_text_file',
    arguments: { name, content: 'Written by an assistant' },
  });
  expect(((await wrote.json()) as { result: { isError?: boolean } }).result.isError).toBeFalsy();
  // A token for the MCP server doesn't open the API.
  expect(
    (
      await request.get('/api/v1/spaces', { headers: { authorization: `Bearer ${access_token}` } })
    ).status(),
  ).toBe(403);

  // The person sees the file, and the assistant under Connected apps.
  await page.goto('/files');
  await expect(page.getByText(name)).toBeVisible();
  await page.goto('/account/security');
  const section = page.getByRole('region', { name: 'Connected apps' });
  await expect(section.getByLabel('MCP server address')).toHaveValue(mcp);
  const row = section.getByRole('listitem', { name: appName });
  await expect(row).toContainText('AI assistant');
  await row.getByRole('button', { name: 'Disconnect' }).click();
  await expect(row).toHaveCount(0);
  expect((await rpc(access_token, 'tools/list')).status()).toBe(401);

  // Tidy up the file.
  const found = (await (await request.get(`/api/v1/files/search?q=${name}`)).json()) as {
    id: string;
  }[];
  const origin = new URL(page.url()).origin;
  for (const f of found) await request.post(`/api/v1/files/${f.id}/trash`, { headers: { origin } });
});
