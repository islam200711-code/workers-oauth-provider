// Read-only YouTube Analytics tools added 2026-12-07 for UNFADED:
//   unfaded_audience_retention   – retention curve (dimension elapsedVideoTimeRatio) for ONE video
//   unfaded_audience_breakdown   – traffic sources, search terms, countries, devices, age/gender,
//                                  Shorts-vs-long split and subscribed status, one query per breakdown
// Both use only the existing yt-analytics.readonly grant (GET youtubeanalytics/v2/reports).
// No writes, no new scopes, no new OAuth app. Every Google error is returned verbatim per query.
import { z } from 'zod';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
interface Ctx {
  token?: string;
  email?: string;
  fetch: Fetch;
  now: () => number;
}
interface ToolServer {
  registerTool(name: string, def: unknown, handler: (args: any) => Promise<any>): unknown;
}

const API = 'https://youtubeanalytics.googleapis.com/v2/reports';
const text = (obj: unknown, isError = false) => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
});

const validDate = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/** Default window: the 28 complete days ending 2 days ago (same rule as unfaded_video_analytics). */
export function resolvePeriod(now: number, startDate?: string, endDate?: string, defaultDays = 28) {
  if (Boolean(startDate) !== Boolean(endDate)) return { error: 'Provide both startDate and endDate, or neither.' };
  const end = new Date(now);
  end.setUTCDate(end.getUTCDate() - 2);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (defaultDays - 1));
  const from = startDate ?? start.toISOString().slice(0, 10);
  const to = endDate ?? end.toISOString().slice(0, 10);
  if (!validDate(from) || !validDate(to) || from > to)
    return { error: 'Invalid date range (YYYY-MM-DD, start <= end).' };
  return { from, to };
}

interface QueryResult {
  ok: boolean;
  status: number;
  request: Record<string, string>;
  headers?: Array<{ name: string; columnType?: string; dataType?: string }>;
  rows?: Array<Array<string | number>>;
  error?: unknown;
}

async function runQuery(ctx: Ctx, query: Record<string, string>): Promise<QueryResult> {
  const res = await ctx.fetch(`${API}?${new URLSearchParams(query)}`, {
    headers: { Authorization: `Bearer ${ctx.token}` },
  });
  const raw = await res.text();
  let body: any = raw;
  try {
    body = JSON.parse(raw);
  } catch {
    /* keep raw text */
  }
  if (!res.ok) return { ok: false, status: res.status, request: query, error: body?.error ?? body };
  return { ok: true, status: res.status, request: query, headers: body.columnHeaders ?? [], rows: body.rows ?? [] };
}

export const RETENTION_METRICS = [
  'audienceWatchRatio',
  'relativeRetentionPerformance',
  'startedWatching',
  'stoppedWatching',
  'totalSegmentImpressions',
] as const;

/** Merge per-metric result sets into points keyed by elapsedVideoTimeRatio. */
export function mergeRetention(results: Record<string, QueryResult>) {
  const points = new Map<number, Record<string, number>>();
  for (const [metric, r] of Object.entries(results)) {
    if (!r.ok || !r.rows) continue;
    const hdr = (r.headers ?? []).map((h) => h.name);
    const xi = hdr.indexOf('elapsedVideoTimeRatio');
    const mi = hdr.indexOf(metric);
    if (xi < 0 || mi < 0) continue;
    for (const row of r.rows) {
      const x = Number(row[xi]);
      const p = points.get(x) ?? { elapsedVideoTimeRatio: x };
      p[metric] = Number(row[mi]);
      points.set(x, p);
    }
  }
  return [...points.values()].sort((a, b) => a.elapsedVideoTimeRatio - b.elapsedVideoTimeRatio);
}

export const BREAKDOWNS: Record<
  string,
  { dims: string; metrics: string; sort?: string; maxResults?: string; filter?: string; note?: string }
> = {
  trafficSourceType: { dims: 'insightTrafficSourceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' },
  youtubeSearchTerms: {
    dims: 'insightTrafficSourceDetail',
    metrics: 'views,estimatedMinutesWatched',
    sort: '-views',
    maxResults: '25',
    filter: 'insightTrafficSourceType==YT_SEARCH',
    note: 'Search terms that led viewers to the video(s) via YouTube search.',
  },
  suggestedVideos: {
    dims: 'insightTrafficSourceDetail',
    metrics: 'views,estimatedMinutesWatched',
    sort: '-views',
    maxResults: '25',
    filter: 'insightTrafficSourceType==RELATED_VIDEO',
    note: 'Video IDs whose suggestions sent viewers here.',
  },
  externalSources: {
    dims: 'insightTrafficSourceDetail',
    metrics: 'views,estimatedMinutesWatched',
    sort: '-views',
    maxResults: '25',
    filter: 'insightTrafficSourceType==EXT_URL',
  },
  country: {
    dims: 'country',
    metrics: 'views,estimatedMinutesWatched,averageViewDuration',
    sort: '-views',
    maxResults: '25',
  },
  deviceType: { dims: 'deviceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' },
  ageGender: {
    dims: 'ageGroup,gender',
    metrics: 'viewerPercentage',
    note: 'Signed-in viewers only; percentages of the period audience.',
  },
  contentType: {
    dims: 'creatorContentType',
    metrics: 'views,estimatedMinutesWatched,averageViewDuration',
    sort: '-views',
    note: 'Shorts vs long-form (VIDEO_ON_DEMAND) vs live, as YouTube classifies them.',
  },
  subscribedStatus: {
    dims: 'subscribedStatus',
    metrics: 'views,estimatedMinutesWatched,averageViewDuration',
    note: 'Subscribed vs not-subscribed viewers. New vs returning viewers are a YouTube Studio metric; no Analytics API v2 dimension was verified for them.',
  },
};

export function registerAnalyticsExtraTools(server: ToolServer, ctx: Ctx) {
  server.registerTool(
    'unfaded_audience_retention',
    {
      description:
        "READ-ONLY. Audience-retention curve for ONE video owned by the connected UNFADED channel, from the YouTube Analytics API (dimension elapsedVideoTimeRatio, up to 100 points). Each metric (audienceWatchRatio, relativeRetentionPerformance, startedWatching, stoppedWatching, totalSegmentImpressions) is queried separately, so one unsupported metric does not hide the others; failures are returned with Google's exact error.",
      inputSchema: {
        videoId: z.string().min(6).describe('YouTube video ID'),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('YYYY-MM-DD; default last 28 complete days'),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('YYYY-MM-DD'),
        audienceType: z
          .enum(['ORGANIC', 'AD_INSTREAM', 'AD_INDISPLAY'])
          .optional()
          .describe('Optional audience filter; default all'),
        metrics: z
          .array(z.enum(RETENTION_METRICS))
          .optional()
          .describe('Subset of retention metrics; default all five'),
      },
    },
    async ({ videoId, startDate, endDate, audienceType, metrics }) => {
      if (!ctx.token) return text({ error: 'Google access token is missing. Please reconnect Google.' }, true);
      const p = resolvePeriod(ctx.now(), startDate, endDate);
      if ('error' in p) return text({ error: p.error }, true);
      const filters = `video==${videoId}${audienceType ? `;audienceType==${audienceType}` : ''}`;
      const wanted = metrics?.length ? metrics : [...RETENTION_METRICS];
      const results: Record<string, QueryResult> = {};
      for (const m of wanted) {
        results[m] = await runQuery(ctx, {
          ids: 'channel==MINE',
          startDate: p.from,
          endDate: p.to,
          dimensions: 'elapsedVideoTimeRatio',
          metrics: m,
          filters,
          sort: 'elapsedVideoTimeRatio',
        });
      }
      const points = mergeRetention(results);
      const status = Object.fromEntries(
        Object.entries(results).map(([m, r]) => [m, r.ok ? `ok (${r.rows?.length ?? 0} points)` : `error ${r.status}`])
      );
      const errors = Object.fromEntries(
        Object.entries(results)
          .filter(([, r]) => !r.ok)
          .map(([m, r]) => [m, { status: r.status, error: r.error, request: r.request }])
      );
      const allFailed = Object.values(results).every((r) => !r.ok);
      return text(
        {
          tool: 'UNFADED Audience Retention',
          source: 'YouTube Analytics API v2 reports (yt-analytics.readonly), one query per metric',
          account: ctx.email,
          videoId,
          period: { startDate: p.from, endDate: p.to },
          audienceType: audienceType ?? 'all',
          metricStatus: status,
          pointCount: points.length,
          units: {
            elapsedVideoTimeRatio: 'fraction of video length (0.01 = 1%); multiply by duration for seconds',
            audienceWatchRatio: 'share of viewers still watching at this point (can exceed 1 with rewatches)',
            relativeRetentionPerformance: '0-1 vs YouTube videos of similar length (0.5 = median)',
            startedWatching: 'share of all watches that started in this segment',
            stoppedWatching: 'share of all watches that stopped in this segment',
            totalSegmentImpressions: 'number of times this segment was viewed',
          },
          points,
          errors,
          note:
            points.length === 0 && !allFailed
              ? 'Queries succeeded but returned no rows: YouTube may not have enough views in this period to report retention for this video.'
              : undefined,
        },
        allFailed
      );
    }
  );

  server.registerTool(
    'unfaded_audience_breakdown',
    {
      description:
        "READ-ONLY. Audience and discovery breakdowns for the connected UNFADED channel or ONE of its videos, from the YouTube Analytics API: traffic-source types, YouTube search terms, suggested-video sources, external sources, countries, device types, age/gender, Shorts-vs-long (creatorContentType) and subscribed status. One query per breakdown; each failure is returned with Google's exact error. Does NOT return thumbnail impressions/CTR (not in the Analytics API) or revenue (needs the yt-analytics-monetary.readonly scope, which this connection does not have).",
      inputSchema: {
        breakdowns: z
          .array(z.enum(Object.keys(BREAKDOWNS) as [string, ...string[]]))
          .min(1)
          .max(9)
          .describe('Which breakdowns to fetch'),
        videoId: z.string().min(6).optional().describe('Restrict to one video; omit for the whole channel'),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
      },
    },
    async ({ breakdowns, videoId, startDate, endDate }) => {
      if (!ctx.token) return text({ error: 'Google access token is missing. Please reconnect Google.' }, true);
      const p = resolvePeriod(ctx.now(), startDate, endDate);
      if ('error' in p) return text({ error: p.error }, true);
      const out: Record<string, unknown> = {};
      let failures = 0;
      for (const b of breakdowns as string[]) {
        const def = BREAKDOWNS[b];
        const filters = [videoId ? `video==${videoId}` : '', def.filter ?? ''].filter(Boolean).join(';');
        const q: Record<string, string> = {
          ids: 'channel==MINE',
          startDate: p.from,
          endDate: p.to,
          dimensions: def.dims,
          metrics: def.metrics,
        };
        if (filters) q.filters = filters;
        if (def.sort) q.sort = def.sort;
        if (def.maxResults) q.maxResults = def.maxResults;
        const r = await runQuery(ctx, q);
        if (!r.ok) failures++;
        out[b] = r.ok
          ? { status: 'ok', headers: (r.headers ?? []).map((h) => h.name), rows: r.rows, note: def.note }
          : { status: `error ${r.status}`, error: r.error, request: r.request };
      }
      return text(
        {
          tool: 'UNFADED Audience Breakdown',
          source: 'YouTube Analytics API v2 reports (yt-analytics.readonly), one query per breakdown',
          account: ctx.email,
          scope: videoId ? `video ${videoId}` : 'whole channel',
          period: { startDate: p.from, endDate: p.to },
          breakdowns: out,
          notAvailableHere: {
            thumbnailImpressionsAndCTR:
              'Not an Analytics API metric (HTTP 400). YouTube Studio or Reporting API channel_reach_basic_a1 only.',
            revenue:
              'Requires yt-analytics-monetary.readonly (not granted to this connection) and a monetized channel.',
            newVsReturningViewers: 'YouTube Studio metric; not exposed by this tool.',
          },
        },
        failures === breakdowns.length
      );
    }
  );
}
