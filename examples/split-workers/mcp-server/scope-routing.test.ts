// Server-side enforcement of mcp:write at the Worker entry point (index.ts), using the real routing code.
import { describe, it, expect, vi } from 'vitest';

const factories: Array<() => any> = [];
let resourceConfig: any;
const tools = new Map<string, any>();

vi.mock('@modelcontextprotocol/server', () => ({
  McpServer: class {
    registerTool(name: string, _d: unknown, h: any) {
      tools.set(name, h);
    }
  },
}));
vi.mock('agents/mcp/server', () => ({
  getMcpAuthContext: () => ({ props: { email: 't@example.com', googleAccessToken: 'ya29.TEST' } }),
  createMcpHandler: (factory: () => any) => {
    const idx = factories.push(factory) - 1;
    return () => new Response(String(idx));
  },
}));
vi.mock('@cloudflare/workers-oauth-provider', () => ({
  OAuthResourceServer: class {
    constructor(cfg: any) {
      resourceConfig = cfg;
    }
  },
  insufficientScope: () => new Response('insufficient', { status: 403 }),
}));

await import('./index');

const route = async (scope: string[]) =>
  (await resourceConfig.handler.fetch(new Request('https://x/mcp'), {}, { auth: { scope } })) as Response;

const ORIGINAL = [
  'unfaded_whoami',
  'unfaded_list_channels',
  'unfaded_channel_analytics',
  'unfaded_video_analytics',
  'unfaded_video_performance_diagnoser',
  'unfaded_content_growth_analyzer',
  'unfaded_competitor_research',
  'unfaded_trend_discovery',
  'unfaded_topic_opportunity_finder',
  'unfaded_content_gap_finder',
  'unfaded_story_angle_finder',
  'unfaded_hook_analyzer',
  'unfaded_title_optimizer',
  'unfaded_thumbnail_analyzer',
];
const WRITE = [
  'unfaded_upload_video',
  'unfaded_set_thumbnail',
  'unfaded_update_video_metadata',
  'unfaded_schedule_video',
  'unfaded_publish_video',
];

describe('mcp:write enforcement (index.ts)', () => {
  it('requires mcp:read for any access', async () => {
    expect(resourceConfig.requiredScopes).toEqual(['mcp:read', 'mcp:write']);
    expect((await route([])).status).toBe(403);
  });
  it('routes read-only tokens to the read handler and write tokens to the write handler', async () => {
    expect(await (await route(['mcp:read'])).text()).toBe('0');
    expect(Number(await (await route(['mcp:read', 'mcp:write'])).text())).toBeGreaterThanOrEqual(1);
    expect(await (await route(['mcp:read', 'mcp:writer'])).text()).toBe('0'); // no prefix tricks
  });
  it('read handler: all 14 original tools + status + read-only analytics present; every write tool refuses before any network call', async () => {
    tools.clear();
    factories[0]();
    for (const t of [
      ...ORIGINAL,
      'unfaded_upload_status',
      'unfaded_audience_retention',
      'unfaded_audience_breakdown',
      ...WRITE,
    ])
      expect(tools.has(t), t).toBe(true);
    const spy = vi.spyOn(globalThis, 'fetch');
    for (const t of WRITE) {
      const r = await tools.get(t)({
        video_id: 'abcDEF12345',
        mode: 'execute',
        confirmation_token: '1.x',
        source_url: 'https://a.example/v.mp4',
      });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/mcp:write/);
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('write handler: write tools pass the scope gate', async () => {
    tools.clear();
    factories[factories.length - 1]();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"items":[]}', { status: 200 }));
    const r = await tools.get('unfaded_publish_video')({ video_id: 'abcDEF12345', mode: 'preview' });
    expect(r.content[0].text).not.toMatch(/mcp:write/);
    spy.mockRestore();
  });
});
