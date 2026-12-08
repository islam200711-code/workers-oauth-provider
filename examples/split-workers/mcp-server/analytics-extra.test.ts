import { describe, it, expect } from 'vitest';
import { registerAnalyticsExtraTools, resolvePeriod, mergeRetention, RETENTION_METRICS } from './analytics-extra';

function harness(respond: (url: URL) => Response) {
  const tools = new Map<string, any>();
  const calls: URL[] = [];
  registerAnalyticsExtraTools(
    { registerTool: (n: string, _d: unknown, h: any) => tools.set(n, h) },
    {
      token: 'ya29.TEST',
      email: 't@example.com',
      now: () => Date.parse('2026-12-07T10:00:00Z'),
      fetch: async (u: string, init?: RequestInit) => {
        expect((init?.headers as any).Authorization).toBe('Bearer ya29.TEST');
        expect(init?.method ?? 'GET').toBe('GET');
        const url = new URL(u);
        calls.push(url);
        return respond(url);
      },
    }
  );
  return { tools, calls };
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

describe('resolvePeriod', () => {
  it('defaults to 28 complete days ending 2 days ago', () => {
    expect(resolvePeriod(Date.parse('2026-12-07T10:00:00Z'))).toEqual({ from: '2026-11-08', to: '2026-12-05' });
  });
  it('rejects half-specified or inverted ranges', () => {
    expect(resolvePeriod(0, '2026-12-01')).toHaveProperty('error');
    expect(resolvePeriod(0, '2026-12-05', '2026-12-01')).toHaveProperty('error');
  });
});

describe('unfaded_audience_retention', () => {
  it('queries each metric separately with the retention dimension and video filter, and merges points', async () => {
    const { tools, calls } = harness((u) => {
      const m = u.searchParams.get('metrics')!;
      return json({
        columnHeaders: [{ name: 'elapsedVideoTimeRatio' }, { name: m }],
        rows: [
          [0.01, 1.0],
          [0.02, 0.8],
        ],
      });
    });
    const r = await tools.get('unfaded_audience_retention')({ videoId: 'abcDEF12345' });
    expect(calls).toHaveLength(RETENTION_METRICS.length);
    for (const c of calls) {
      expect(c.origin + c.pathname).toBe('https://youtubeanalytics.googleapis.com/v2/reports');
      expect(c.searchParams.get('dimensions')).toBe('elapsedVideoTimeRatio');
      expect(c.searchParams.get('filters')).toBe('video==abcDEF12345');
      expect(c.searchParams.get('ids')).toBe('channel==MINE');
    }
    const out = JSON.parse(r.content[0].text);
    expect(r.isError).toBeUndefined();
    expect(out.pointCount).toBe(2);
    expect(out.points[0]).toMatchObject({ elapsedVideoTimeRatio: 0.01, audienceWatchRatio: 1, stoppedWatching: 1 });
  });
  it("reports a failing metric with Google's exact error without hiding the others", async () => {
    const { tools } = harness((u) =>
      u.searchParams.get('metrics') === 'relativeRetentionPerformance'
        ? json({ error: { code: 400, message: 'Unknown identifier' } }, 400)
        : json({
            columnHeaders: [{ name: 'elapsedVideoTimeRatio' }, { name: u.searchParams.get('metrics') }],
            rows: [[0.5, 0.4]],
          })
    );
    const out = JSON.parse((await tools.get('unfaded_audience_retention')({ videoId: 'abcDEF12345' })).content[0].text);
    expect(out.metricStatus.relativeRetentionPerformance).toBe('error 400');
    expect(out.errors.relativeRetentionPerformance.error.message).toBe('Unknown identifier');
    expect(out.points[0].audienceWatchRatio).toBe(0.4);
  });
  it('adds audienceType to the filter and errors without a token', async () => {
    const { tools, calls } = harness(() => json({ rows: [] }));
    await tools.get('unfaded_audience_retention')({
      videoId: 'abcDEF12345',
      audienceType: 'ORGANIC',
      metrics: ['audienceWatchRatio'],
    });
    expect(calls[0].searchParams.get('filters')).toBe('video==abcDEF12345;audienceType==ORGANIC');
    const t2 = new Map<string, any>();
    registerAnalyticsExtraTools(
      { registerTool: (n: string, _d: unknown, h: any) => t2.set(n, h) },
      { fetch: async () => json({}), now: Date.now }
    );
    expect((await t2.get('unfaded_audience_retention')({ videoId: 'abcDEF12345' })).isError).toBe(true);
  });
});

describe('mergeRetention', () => {
  it('ignores failed results and sorts by position', () => {
    const pts = mergeRetention({
      audienceWatchRatio: {
        ok: true,
        status: 200,
        request: {},
        headers: [{ name: 'elapsedVideoTimeRatio' }, { name: 'audienceWatchRatio' }],
        rows: [
          [0.2, 0.5],
          [0.1, 0.9],
        ],
      },
      startedWatching: { ok: false, status: 400, request: {} },
    });
    expect(pts.map((p) => p.elapsedVideoTimeRatio)).toEqual([0.1, 0.2]);
  });
});

describe('unfaded_audience_breakdown', () => {
  it('builds one GET per breakdown with the right dimensions/filters and is read-only', async () => {
    const { tools, calls } = harness(() => json({ columnHeaders: [{ name: 'x' }], rows: [['A', 1]] }));
    const r = await tools.get('unfaded_audience_breakdown')({
      breakdowns: ['trafficSourceType', 'youtubeSearchTerms', 'ageGender'],
      videoId: 'abcDEF12345',
    });
    expect(calls).toHaveLength(3);
    expect(calls[0].searchParams.get('dimensions')).toBe('insightTrafficSourceType');
    expect(calls[1].searchParams.get('filters')).toBe('video==abcDEF12345;insightTrafficSourceType==YT_SEARCH');
    expect(calls[1].searchParams.get('maxResults')).toBe('25');
    expect(calls[2].searchParams.get('metrics')).toBe('viewerPercentage');
    const out = JSON.parse(r.content[0].text);
    expect(out.breakdowns.trafficSourceType.status).toBe('ok');
    expect(out.notAvailableHere.thumbnailImpressionsAndCTR).toMatch(/Studio/);
  });
  it('channel-wide queries carry no video filter; per-breakdown errors are surfaced', async () => {
    const { tools, calls } = harness((u) =>
      u.searchParams.get('dimensions') === 'country' ? json({ error: { message: 'nope' } }, 403) : json({ rows: [] })
    );
    const out = JSON.parse(
      (await tools.get('unfaded_audience_breakdown')({ breakdowns: ['deviceType', 'country'] })).content[0].text
    );
    expect(calls[0].searchParams.has('filters')).toBe(false);
    expect(out.breakdowns.country.status).toBe('error 403');
    expect(out.breakdowns.deviceType.status).toBe('ok');
  });
});
