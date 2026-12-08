import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  estimateVideoFormat,
  isUnsupportedImpressionMetricError,
  parseGoogleApiError,
  parseIsoDurationToSeconds,
} from './video-format';

// ---- Mocks so the real tool handler in index.ts can be invoked ----
const TOKEN = 'ya29.SECRET-TEST-TOKEN';
const tools = new Map<string, (args: any) => Promise<any>>();
let serverFactory: (() => unknown) | null = null;

vi.mock('@modelcontextprotocol/server', () => ({
  McpServer: class {
    registerTool(name: string, _def: unknown, handler: any) {
      tools.set(name, handler);
    }
  },
}));
vi.mock('agents/mcp/server', () => ({
  getMcpAuthContext: () => ({
    props: { email: 'test@example.com', googleAccessToken: TOKEN },
  }),
  createMcpHandler: (factory: () => unknown) => {
    serverFactory = factory;
    return () => new Response('');
  },
}));
vi.mock('@cloudflare/workers-oauth-provider', () => ({
  OAuthResourceServer: class {},
  insufficientScope: () => new Response(''),
}));

// ---- Unit tests ----
describe('parseIsoDurationToSeconds', () => {
  it.each([
    ['PT37S', 37],
    ['PT1M', 60],
    ['PT1M5S', 65],
    ['PT3M', 180],
    ['PT3M1S', 181],
    ['PT1H2M3S', 3723],
    ['PT2H', 7200],
    ['P1DT1M', 86460],
    ['P1W', 604800],
    ['PT0S', 0],
    ['PT1.6S', 2],
    [' PT10S ', 10],
  ])('%s -> %d', (input, expected) => {
    expect(parseIsoDurationToSeconds(input)).toBe(expected);
  });

  it.each([['P'], ['PT'], ['P1DT'], ['37'], ['1:30'], [''], ['PT1X'], ['abc']])('invalid %j -> null', (input) => {
    expect(parseIsoDurationToSeconds(input)).toBeNull();
  });

  it('null/undefined -> null', () => {
    expect(parseIsoDurationToSeconds(null)).toBeNull();
    expect(parseIsoDurationToSeconds(undefined)).toBeNull();
  });
});

describe('estimateVideoFormat', () => {
  const after = '2026-11-21T21:00:27Z';
  const before = '2024-10-14T23:59:59Z';
  const ruleDay = '2024-10-15T00:00:00Z';

  it('no duration -> unknown/none', () => {
    expect(estimateVideoFormat(null, after)).toMatchObject({
      estimatedFormat: 'unknown',
      formatConfidence: 'none',
    });
  });
  it('<=60s any date -> short/medium (never high)', () => {
    expect(estimateVideoFormat(37, after)).toMatchObject({ estimatedFormat: 'short', formatConfidence: 'medium' });
    expect(estimateVideoFormat(60, before)).toMatchObject({ estimatedFormat: 'short', formatConfidence: 'medium' });
    expect(estimateVideoFormat(1, null)).toMatchObject({ estimatedFormat: 'short', formatConfidence: 'medium' });
  });
  it('0s (live/upcoming) -> unknown/none', () => {
    expect(estimateVideoFormat(0, after)).toMatchObject({ estimatedFormat: 'unknown', formatConfidence: 'none' });
  });
  it('61-180s after rule date -> short/low', () => {
    expect(estimateVideoFormat(61, after)).toMatchObject({ estimatedFormat: 'short', formatConfidence: 'low' });
    expect(estimateVideoFormat(180, ruleDay)).toMatchObject({ estimatedFormat: 'short', formatConfidence: 'low' });
  });
  it('61-180s before rule date -> long/medium', () => {
    expect(estimateVideoFormat(61, before)).toMatchObject({ estimatedFormat: 'long', formatConfidence: 'medium' });
    expect(estimateVideoFormat(180, '2023-01-01T00:00:00Z')).toMatchObject({
      estimatedFormat: 'long',
      formatConfidence: 'medium',
    });
  });
  it('61-180s with unknown or invalid date -> unknown/none', () => {
    expect(estimateVideoFormat(120, null)).toMatchObject({ estimatedFormat: 'unknown', formatConfidence: 'none' });
    expect(estimateVideoFormat(120, 'not-a-date')).toMatchObject({
      estimatedFormat: 'unknown',
      formatConfidence: 'none',
    });
  });
  it('>180s -> long/high regardless of date', () => {
    expect(estimateVideoFormat(181, after)).toMatchObject({ estimatedFormat: 'long', formatConfidence: 'high' });
    expect(estimateVideoFormat(600, null)).toMatchObject({ estimatedFormat: 'long', formatConfidence: 'high' });
  });
  it('never returns high confidence for short', () => {
    for (let s = 0; s <= 180; s++) {
      for (const d of [after, before, ruleDay, null]) {
        const r = estimateVideoFormat(s, d);
        if (r.estimatedFormat === 'short') expect(r.formatConfidence).not.toBe('high');
      }
    }
  });
});

describe('parseGoogleApiError / isUnsupportedImpressionMetricError', () => {
  const unknownMetric = JSON.stringify({
    error: {
      code: 400,
      message: 'Unknown identifier (impressions) given in field parameters.metrics.',
      errors: [
        { reason: 'badRequest', message: 'Unknown identifier (impressions) given in field parameters.metrics.' },
      ],
      status: 'INVALID_ARGUMENT',
    },
  });
  it('parses Google error JSON and keeps the raw body', () => {
    const e = parseGoogleApiError(400, unknownMetric);
    expect(e).toMatchObject({ httpStatus: 400, status: 'INVALID_ARGUMENT', reasons: ['badRequest'] });
    expect(e.message).toContain('impressions');
    expect(e.rawBody).toBe(unknownMetric);
    expect(isUnsupportedImpressionMetricError(e)).toBe(true);
  });
  it('non-JSON body is kept as raw text', () => {
    const e = parseGoogleApiError(502, '<html>Bad gateway</html>');
    expect(e).toMatchObject({ status: null, message: null, reasons: [], rawBody: '<html>Bad gateway</html>' });
    expect(isUnsupportedImpressionMetricError(e)).toBe(false);
  });
  it('other 400 errors are not classified as unsupported metrics', () => {
    const e = parseGoogleApiError(
      400,
      JSON.stringify({ error: { message: 'Invalid value for startDate', status: 'INVALID_ARGUMENT' } })
    );
    expect(isUnsupportedImpressionMetricError(e)).toBe(false);
  });
  it('403 is not classified as unsupported', () => {
    const e = parseGoogleApiError(
      403,
      JSON.stringify({ error: { message: 'Insufficient permission for impressions' } })
    );
    expect(isUnsupportedImpressionMetricError(e)).toBe(false);
  });
});

// ---- Handler tests with mocked fetch ----
const coreBody = {
  columnHeaders: [
    'views',
    'estimatedMinutesWatched',
    'averageViewDuration',
    'averageViewPercentage',
    'likes',
    'comments',
    'shares',
    'subscribersGained',
    'subscribersLost',
  ].map((name) => ({ name, type: 'METRIC' })),
  rows: [[1284, 284, 25, 68.13, 17, 1, 0, 1, 0]],
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Route = (url: URL) => Response | Promise<Response>;
function mockFetch(routes: { details: Route; core?: Route; impressions: Route }) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  globalThis.fetch = vi.fn(async (input: any, init?: any) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), auth: init?.headers?.Authorization ?? null });
    if (url.pathname === '/youtube/v3/videos') return routes.details(url);
    if (url.hostname === 'youtubeanalytics.googleapis.com') {
      return url.searchParams.get('metrics')!.includes('impressions')
        ? routes.impressions(url)
        : (routes.core ?? (() => json(coreBody)))(url);
    }
    throw new Error('unexpected url ' + url);
  }) as any;
  return calls;
}

async function runTool(args: Record<string, unknown>) {
  const result = await tools.get('unfaded_video_performance_diagnoser')!(args);
  return {
    result,
    data: result.isError ? null : JSON.parse(result.content[0].text),
    text: result.content[0].text as string,
  };
}

const unsupportedImpressions = () =>
  json(
    {
      error: {
        code: 400,
        message: 'Unknown identifier (impressions) given in field parameters.metrics.',
        errors: [{ reason: 'badRequest' }],
        status: 'INVALID_ARGUMENT',
      },
    },
    400
  );
const shortDetails = () =>
  json({
    items: [
      { snippet: { title: 'Liquid', publishedAt: '2026-11-21T21:00:27Z' }, contentDetails: { duration: 'PT37S' } },
    ],
  });

describe('unfaded_video_performance_diagnoser handler', () => {
  const realFetch = globalThis.fetch;
  beforeEach(async () => {
    if (!serverFactory) await import('./index');
    tools.clear();
    serverFactory!();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('only registers each tool once and includes the diagnoser', () => {
    expect(tools.has('unfaded_video_performance_diagnoser')).toBe(true);
    // 14 original read-only tools + 6 YouTube write/status tools.
    const original = [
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
    const added = [
      'unfaded_upload_video',
      'unfaded_set_thumbnail',
      'unfaded_update_video_metadata',
      'unfaded_schedule_video',
      'unfaded_publish_video',
      'unfaded_upload_status',
      'unfaded_audience_retention',
      'unfaded_audience_breakdown',
    ];
    for (const t of [...original, ...added]) expect(tools.has(t)).toBe(true);
    // The temporary R2 staging diagnostic has been removed.
    expect(tools.has('unfaded_verify_staging_sources')).toBe(false);
    expect(tools.size).toBe(25); // 22 + list_uploads, list_channel_comments, reply_to_comment (v1.4.0)
  });

  it('estimates short format from duration, keeps all core metrics, reports Google error without token', async () => {
    const calls = mockFetch({ details: shortDetails, impressions: unsupportedImpressions });
    const { data, text } = await runTool({ videoId: '5D3zABrgf9E', startDate: '2026-11-04', endDate: '2026-12-01' });

    expect(data.format).toBe('short');
    expect(data.formatSource).toBe('estimated');
    expect(data.formatConfidence).toBe('medium');
    expect(data.formatEstimate.note).toContain('aspect ratio');
    expect(data.videoDetails).toEqual({
      title: 'Liquid',
      publishedAt: '2026-11-21T21:00:27Z',
      duration: 'PT37S',
      durationSeconds: 37,
    });
    expect(data.coreAnalytics[0]).toEqual({
      views: 1284,
      estimatedMinutesWatched: 284,
      averageViewDuration: 25,
      averageViewPercentage: 68.13,
      likes: 17,
      comments: 1,
      shares: 0,
      subscribersGained: 1,
      subscribersLost: 0,
    });

    expect(data.impressionMetrics).toBeNull();
    expect(data.impressionMetricsStatus).toMatch(/^Not supported/);
    expect(data.impressionMetricsError.message).toBe(
      'Unknown identifier (impressions) given in field parameters.metrics.'
    );
    expect(data.impressionMetricsError.rawBody).toContain('INVALID_ARGUMENT');
    expect(data.impressionMetricsAlternative).toContain('Recommendation only (not integrated');
    for (const name of [
      'channel_reach_basic_a1',
      'video_thumbnail_impressions',
      'video_thumbnail_impressions_ctr',
      'separate integration',
      'daily',
    ]) {
      expect(data.impressionMetricsAlternative).toContain(name);
    }
    expect(['long', 'short', 'unknown']).toContain(data.format);
    expect(data.impressionMetricsRequest.query).toEqual({
      ids: 'channel==MINE',
      startDate: '2026-11-04',
      endDate: '2026-12-01',
      filters: 'video==5D3zABrgf9E',
      metrics: 'impressions,impressionClickThroughRate',
    });

    // Existing fields preserved
    for (const key of [
      'tool',
      'account',
      'videoId',
      'period',
      'units',
      'analysisInstructions',
      'requiredOutput',
      'limitations',
    ])
      expect(data).toHaveProperty(key);

    // Token never leaks into the output, but is sent to Google
    expect(text).not.toContain(TOKEN);
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls.find((c) => c.url.includes('/youtube/v3/videos'))!.url).toContain('part=contentDetails%2Csnippet');
  });

  it('user-supplied format overrides the estimate', async () => {
    mockFetch({ details: shortDetails, impressions: unsupportedImpressions });
    const { data } = await runTool({ videoId: '5D3zABrgf9E', format: 'long' });
    expect(data.format).toBe('long');
    expect(data.formatSource).toBe('user');
    expect(data.formatConfidence).toBe('user_provided');
    expect(data.formatEstimate.estimatedFormat).toBe('short');
  });

  it('long video > 180s', async () => {
    mockFetch({
      details: () =>
        json({ items: [{ snippet: { publishedAt: '2026-11-25T21:00:05Z' }, contentDetails: { duration: 'PT8M3S' } }] }),
      impressions: unsupportedImpressions,
    });
    const { data } = await runTool({ videoId: '8wSQhTFLaAc' });
    expect(data).toMatchObject({ format: 'long', formatSource: 'estimated', formatConfidence: 'high' });
  });

  it('2-minute video before 2024-10-15 -> long; after -> short/low', async () => {
    mockFetch({
      details: () =>
        json({ items: [{ snippet: { publishedAt: '2024-06-01T00:00:00Z' }, contentDetails: { duration: 'PT2M' } }] }),
      impressions: unsupportedImpressions,
    });
    expect((await runTool({ videoId: 'oldvid1' })).data).toMatchObject({ format: 'long', formatConfidence: 'medium' });
    mockFetch({
      details: () =>
        json({ items: [{ snippet: { publishedAt: '2025-01-01T00:00:00Z' }, contentDetails: { duration: 'PT2M' } }] }),
      impressions: unsupportedImpressions,
    });
    expect((await runTool({ videoId: 'newvid1' })).data).toMatchObject({ format: 'short', formatConfidence: 'low' });
  });

  it('video not found -> format unknown, analytics still returned', async () => {
    mockFetch({ details: () => json({ items: [] }), impressions: unsupportedImpressions });
    const { data, result } = await runTool({ videoId: 'missing1' });
    expect(result.isError).toBeUndefined();
    expect(data).toMatchObject({
      format: 'unknown',
      formatSource: 'unavailable',
      formatConfidence: 'none',
      videoDetails: null,
      videoDetailsError: null,
    });
    expect(data.videoDetailsStatus).toContain('returned no video');
    expect(data.coreAnalytics).toHaveLength(1);
  });

  it('Data API HTTP error -> full Google error kept, diagnosis continues', async () => {
    const body = {
      error: {
        code: 403,
        message: 'The request cannot be completed because you have exceeded your quota.',
        errors: [{ reason: 'quotaExceeded' }],
        status: 'PERMISSION_DENIED',
      },
    };
    mockFetch({ details: () => json(body, 403), impressions: unsupportedImpressions });
    const { data, text } = await runTool({ videoId: '5D3zABrgf9E' });
    expect(data.format).toBe('unknown');
    expect(data.videoDetailsStatus).toBe('YouTube Data API error (403)');
    expect(data.videoDetailsError).toMatchObject({
      httpStatus: 403,
      status: 'PERMISSION_DENIED',
      reasons: ['quotaExceeded'],
    });
    expect(data.videoDetailsError.rawBody).toBe(JSON.stringify(body));
    expect(text).not.toContain(TOKEN);
  });

  it('Data API network failure -> diagnosis continues', async () => {
    mockFetch({
      details: () => {
        throw new Error('network down');
      },
      impressions: unsupportedImpressions,
    });
    const { data } = await runTool({ videoId: '5D3zABrgf9E' });
    expect(data.format).toBe('unknown');
    expect(data.videoDetailsStatus).toBe('Request to YouTube Data API failed: network down');
    expect(data.coreAnalytics).toHaveLength(1);
  });

  it('unparseable duration -> unknown format', async () => {
    mockFetch({
      details: () =>
        json({
          items: [{ snippet: { publishedAt: '2026-11-21T21:00:27Z' }, contentDetails: { duration: 'garbage' } }],
        }),
      impressions: unsupportedImpressions,
    });
    const { data } = await runTool({ videoId: 'badvid1' });
    expect(data.videoDetails.durationSeconds).toBeNull();
    expect(data.videoDetailsStatus).toContain('could not be parsed');
    expect(data.format).toBe('unknown');
  });

  it('live/upcoming P0D -> 0s, format unknown', async () => {
    mockFetch({
      details: () =>
        json({ items: [{ snippet: { publishedAt: '2026-11-21T21:00:27Z' }, contentDetails: { duration: 'P0D' } }] }),
      impressions: unsupportedImpressions,
    });
    const { data } = await runTool({ videoId: 'livevid' });
    expect(data.videoDetails.durationSeconds).toBe(0);
    expect(data).toMatchObject({ format: 'unknown', formatConfidence: 'none' });
  });

  it('impressions returned -> values passed through unchanged', async () => {
    mockFetch({
      details: shortDetails,
      impressions: () =>
        json({
          columnHeaders: [{ name: 'impressions' }, { name: 'impressionClickThroughRate' }],
          rows: [[5000, 0.042]],
        }),
    });
    const { data } = await runTool({ videoId: '5D3zABrgf9E' });
    expect(data.impressionMetrics).toEqual({ impressions: 5000, impressionClickThroughRate: 0.042 });
    expect(data.impressionMetricsStatus).toBe('Returned by YouTube Analytics');
    expect(data.impressionMetricsError).toBeNull();
    expect(data.impressionMetricsAlternative).toBeNull();
  });

  it('impressions 200 with no rows', async () => {
    mockFetch({
      details: shortDetails,
      impressions: () => json({ columnHeaders: [{ name: 'impressions' }], rows: [] }),
    });
    const { data } = await runTool({ videoId: '5D3zABrgf9E' });
    expect(data.impressionMetrics).toBeNull();
    expect(data.impressionMetricsStatus).toBe('The API returned no impression metric rows for this period');
  });

  it('impressions other 400 error -> generic status with Google message, no alternative', async () => {
    mockFetch({
      details: shortDetails,
      impressions: () =>
        json({ error: { code: 400, message: 'Could not parse filters', status: 'INVALID_ARGUMENT' } }, 400),
    });
    const { data } = await runTool({ videoId: '5D3zABrgf9E' });
    expect(data.impressionMetricsStatus).toMatch(/^YouTube Analytics API error \(400\)/);
    expect(data.impressionMetricsError.message).toBe('Could not parse filters');
    expect(data.impressionMetricsAlternative).toBeNull();
  });

  it('impressions network failure -> clear status, no values', async () => {
    mockFetch({
      details: shortDetails,
      impressions: () => {
        throw new Error('socket hang up');
      },
    });
    const { data } = await runTool({ videoId: '5D3zABrgf9E' });
    expect(data.impressionMetrics).toBeNull();
    expect(data.impressionMetricsStatus).toBe('Request to YouTube Analytics failed: socket hang up');
  });

  it('core analytics error still returns isError as before', async () => {
    mockFetch({
      details: shortDetails,
      core: () => json({ error: { message: 'Forbidden' } }, 403),
      impressions: unsupportedImpressions,
    });
    const { result } = await runTool({ videoId: '5D3zABrgf9E' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('YouTube Analytics API error (403)');
  });

  it('existing validation unchanged: one-sided date range', async () => {
    const calls = mockFetch({ details: shortDetails, impressions: unsupportedImpressions });
    const { result } = await runTool({ videoId: '5D3zABrgf9E', startDate: '2026-11-04' });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
