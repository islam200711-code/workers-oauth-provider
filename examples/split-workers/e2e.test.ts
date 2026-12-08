// End-to-end test of the real UNFADED Workers in workerd: unfaded-auth-server and unfaded-mcp-server,
// built from their production wrangler.jsonc files (names, KV/R2/service bindings, vars), joined by the
// real AUTH_SERVER Service Binding. Only Google's token/userinfo endpoints are replaced, through the auth
// server's optional GOOGLE binding, by a local stub that still enforces client credentials and PKCE.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, unstable_readConfig } from 'wrangler';

const DIR = './examples/split-workers';
// The production wrangler.jsonc files, read by wrangler itself.
const pick = (path: string) => {
  const c = unstable_readConfig({ config: path });
  return {
    name: c.name!,
    compatibility_date: c.compatibility_date!,
    compatibility_flags: c.compatibility_flags,
    kv_namespaces: c.kv_namespaces.map(({ binding, id }: { binding: string; id?: string }) => ({ binding, id: id! })),
    r2_buckets: c.r2_buckets.map(({ binding, bucket_name }: { binding: string; bucket_name?: string }) => ({
      binding,
      bucket_name: bucket_name!,
    })),
    services: (c.services ?? []).map(({ binding, service }: { binding: string; service: string }) => ({
      binding,
      service,
    })),
    vars: c.vars as Record<string, string>,
  };
};
const authConfig = pick(`${DIR}/auth-server/wrangler.jsonc`);
const mcpConfig = pick(`${DIR}/mcp-server/wrangler.jsonc`);

const ISSUER = 'https://unfaded-auth-server.theunfaded12.workers.dev';
const RESOURCE = 'https://unfaded-mcp-server.theunfaded12.workers.dev/mcp';
const GOOGLE_CALLBACK = `${ISSUER}/google/callback`;
const REDIRECT_URI = 'https://client.example/callback';
const OWNER = 'theunfaded12@gmail.com';
const TEST_SECRET = 'e2e-only-not-a-real-secret';
const GOOGLE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
  'https://www.googleapis.com/auth/youtube.force-ssl',
];
const READ_TOOLS = [
  'unfaded_whoami',
  'unfaded_list_channels',
  'unfaded_channel_analytics',
  'unfaded_video_analytics',
  'unfaded_content_growth_analyzer',
  'unfaded_video_performance_diagnoser',
  'unfaded_audience_retention',
  'unfaded_audience_breakdown',
  'unfaded_list_uploads',
  'unfaded_list_channel_comments',
  'unfaded_upload_status',
  'unfaded_trend_discovery',
  'unfaded_competitor_research',
  'unfaded_content_gap_finder',
  'unfaded_topic_opportunity_finder',
  'unfaded_story_angle_finder',
  'unfaded_hook_analyzer',
  'unfaded_title_optimizer',
  'unfaded_thumbnail_analyzer',
];
const WRITE_TOOLS = [
  'unfaded_upload_video',
  'unfaded_set_thumbnail',
  'unfaded_update_video_metadata',
  'unfaded_publish_video',
  'unfaded_schedule_video',
  'unfaded_reply_to_comment',
];

// Production configs, unchanged except: the GOOGLE stub binding, a test-only client secret, and the stub.
const harness = createTestHarness({
  workers: [
    {
      config: {
        ...authConfig,
        main: `${DIR}/auth-server/index.ts`,
        vars: { ...authConfig.vars, GOOGLE_CLIENT_SECRET: TEST_SECRET },
        services: [{ binding: 'GOOGLE', service: 'unfaded-google-stub' }],
      },
    },
    { config: { ...mcpConfig, main: `${DIR}/mcp-server/index.ts` } },
    {
      config: {
        name: 'unfaded-google-stub',
        main: `${DIR}/google-stub.e2e-worker.ts`,
        compatibility_date: authConfig.compatibility_date,
        vars: {
          EXPECTED_CLIENT_ID: authConfig.vars.GOOGLE_CLIENT_ID,
          EXPECTED_CLIENT_SECRET: TEST_SECRET,
          EXPECTED_REDIRECT_URI: GOOGLE_CALLBACK,
        },
      },
    },
    {
      config: {
        name: 'unfaded-e2e-mcp-client',
        main: `${DIR}/mcp-client.e2e-worker.ts`,
        compatibility_date: mcpConfig.compatibility_date,
        services: [{ binding: 'MCP', service: 'unfaded-mcp-server' }],
      },
    },
  ],
});
const auth = harness.getWorker('unfaded-auth-server');
const mcp = harness.getWorker('unfaded-mcp-server');
const client = harness.getWorker('unfaded-e2e-mcp-client');

beforeAll(() => harness.listen());
afterAll(() => harness.close());

const b64url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** Minimal cookie jar: the consent and upstream steps bind state to cookies. */
function cookieJar() {
  const jar = new Map<string, string>();
  return {
    store(res: { headers: { getSetCookie(): string[] } }) {
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        jar.set(pair.slice(0, i).trim(), pair.slice(i + 1));
      }
    },
    header: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
  };
}

async function discover() {
  const challenge = await mcp.fetch(RESOURCE);
  expect(challenge.status).toBe(401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get('WWW-Authenticate')!)![1];
  const prm = (await (await mcp.fetch(metadataUrl)).json()) as { resource: string; authorization_servers: string[] };
  expect(prm.resource).toBe(RESOURCE);
  expect(prm.authorization_servers).toEqual([ISSUER]);
  return (await (await auth.fetch(`${ISSUER}/.well-known/oauth-authorization-server`)).json()) as Record<string, any>;
}

/**
 * Runs the real UNFADED flow: register client → /authorize (consent page) → approve → redirect to
 * Google (asserted) → /google/callback with a Google code → redirect back to the client → token.
 */
async function signIn(as: Record<string, any>, scope: string, email = OWNER) {
  const client = (await (
    await auth.fetch(as.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
    })
  ).json()) as { client_id: string };
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const url = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    scope,
    state: 'client-state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  }))
    url.searchParams.set(k, v);

  const jar = cookieJar();
  const consent = await auth.fetch(url, { redirect: 'manual' });
  expect(consent.status).toBe(200);
  jar.store(consent);
  const page = await consent.text();
  expect(page).toContain('UNFADED');
  expect(page).toContain(OWNER);
  const handle = /name="handle" value="([^"]+)"/.exec(page)![1];

  const approved = await auth.fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: jar.header() },
    body: new URLSearchParams({ handle, decision: 'approve' }),
  });
  expect(approved.status).toBe(302);
  jar.store(approved);
  const google = new URL(approved.headers.get('Location')!);
  expect(google.origin + google.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(google.searchParams.get('client_id')).toBe(authConfig.vars.GOOGLE_CLIENT_ID);
  expect(google.searchParams.get('redirect_uri')).toBe(GOOGLE_CALLBACK);
  expect(google.searchParams.get('scope')!.split(' ')).toEqual(GOOGLE_SCOPES);
  expect(google.searchParams.get('access_type')).toBe('offline');
  expect(google.searchParams.get('prompt')).toBe('consent');
  expect(google.searchParams.get('code_challenge_method')).toBe('S256');

  const callback = new URL(GOOGLE_CALLBACK);
  callback.searchParams.set('state', google.searchParams.get('state')!);
  callback.searchParams.set('code', `${google.searchParams.get('code_challenge')}|${email}`);
  const done = await auth.fetch(callback, { redirect: 'manual', headers: { Cookie: jar.header() } });
  if (done.status !== 302) return { done };
  const back = new URL(done.headers.get('Location')!);
  expect(back.origin + back.pathname).toBe(REDIRECT_URI);
  expect(back.searchParams.get('state')).toBe('client-state');

  const tokens = (await (
    await auth.fetch(as.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        redirect_uri: REDIRECT_URI,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: RESOURCE,
      }),
    })
  ).json()) as { access_token: string; refresh_token?: string; scope: string };
  expect(tokens.access_token).toBeTruthy();
  return { done, tokens, clientId: client.client_id };
}

/** One MCP JSON-RPC call over Streamable HTTP (JSON or SSE response). */
async function rpc(token: string, method: string, params: unknown = {}, id = 1) {
  // Through the client Worker so the MCP DNS-rebinding guard sees the real workers.dev Host.
  const res = await client.fetch(RESOURCE, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = await res.text();
  expect(res.status, `${method}: ${body.slice(0, 300)} ${res.headers.get('WWW-Authenticate')}`).toBe(200);
  const data = body.trimStart().startsWith('{')
    ? body
    : body
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .find((l) => l.includes(`"id":${id}`))!;
  return JSON.parse(data);
}

async function mcpSession(token: string) {
  const init = await rpc(token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'unfaded-e2e', version: '1.0.0' },
  });
  expect(init.result.serverInfo).toMatchObject({ name: 'UNFADED Channel Manager', version: '1.4.0' });
  const list = await rpc(token, 'tools/list', {}, 2);
  return (list.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
}

describe('UNFADED auth + MCP servers (workerd, real bindings)', () => {
  it('advertises the real issuer, resource and scopes', async () => {
    const challenge = await mcp.fetch(RESOURCE);
    expect(challenge.headers.get('WWW-Authenticate')).toContain('scope="mcp:read mcp:write"');
    const as = await discover();
    expect(as.issuer).toBe(ISSUER);
    expect(as.scopes_supported).toEqual(['mcp:read', 'mcp:write', 'offline_access']);
  });

  it('signs the owner in through Google and serves all 25 tools to a read+write token', async () => {
    const as = await discover();
    const { tokens } = (await signIn(as, 'mcp:read mcp:write offline_access')) as any;
    const tools = await mcpSession(tokens.access_token);
    expect(tools).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect(tools).toHaveLength(25);
    expect(tools.some((t) => /delete|remove|moderat|caption|edit_comment/.test(t))).toBe(false);

    const who = await rpc(tokens.access_token, 'tools/call', { name: 'unfaded_whoami', arguments: {} }, 3);
    expect(JSON.parse(who.result.content[0].text)).toEqual({
      application: 'UNFADED',
      email: OWNER,
      displayName: 'E2E User',
      authenticated: true,
    });
  });

  it('keeps write tools inert for a read-only token (server-side mcp:write check)', async () => {
    const as = await discover();
    const { tokens } = (await signIn(as, 'mcp:read')) as any;
    expect(await mcpSession(tokens.access_token)).toHaveLength(25);
    const reply = await rpc(
      tokens.access_token,
      'tools/call',
      {
        name: 'unfaded_reply_to_comment',
        arguments: { parentCommentId: 'UgxE2E0000000', text: 'hi there', policyCategory: 'appreciation' },
      },
      4
    );
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain('mcp:write');
  });

  it('refuses a write-only token (mcp:read is the baseline)', async () => {
    const as = await discover();
    const { tokens } = (await signIn(as, 'mcp:write')) as any;
    const res = await mcp.fetch(RESOURCE, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    expect(res.status).toBe(403);
  });

  it('rejects any Google account other than the channel owner', async () => {
    const as = await discover();
    const { done } = await signIn(as, 'mcp:read', 'someone.else@gmail.com');
    expect(done.status).toBe(403);
    expect(await done.text()).toContain('not authorized to access UNFADED');
  });

  it('refreshes through Google and keeps serving tools', async () => {
    const as = await discover();
    const { tokens, clientId } = (await signIn(as, 'mcp:read offline_access')) as any;
    expect(tokens.refresh_token).toBeTruthy();
    const refreshed = (await (
      await auth.fetch(as.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: clientId,
          resource: RESOURCE,
        }),
      })
    ).json()) as { access_token: string };
    expect(refreshed.access_token).toBeTruthy();
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    expect(await mcpSession(refreshed.access_token)).toHaveLength(25);
    const unauth = await mcp.fetch(RESOURCE, { headers: { Authorization: 'Bearer not-a-token' } });
    expect(unauth.status).toBe(401);
  });
});
