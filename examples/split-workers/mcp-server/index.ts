
import {
  OAuthResourceServer,
  insufficientScope,
  type AuthorizationServerBinding,
} from '@cloudflare/workers-oauth-provider';

import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  createMcpHandler,
  getMcpAuthContext,
} from 'agents/mcp/server';
import {
  estimateVideoFormat,
  isUnsupportedImpressionMetricError,
  parseGoogleApiError,
  parseIsoDurationToSeconds,
  SHORTS_THREE_MINUTE_RULE_DATE,
  type GoogleApiErrorDetails,
} from './video-format';
import { registerWriteTools } from './youtube-write';
import { registerAnalyticsExtraTools } from './analytics-extra';
import { registerCommunityTools } from './channel-community';
import type { StagingBucket } from './staging-source';

interface AuthProps {
  userId: string;
  email: string;
  displayName: string;
  googleAccessToken: string;
  googleRefreshToken: string;
}

interface Env {
  AUTH_SERVER: AuthorizationServerBinding<AuthProps>;
  /** Persistent upload idempotency records (KV namespace unfaded-upload-idempotency; see idempotency.ts). */
  UPLOAD_IDEMPOTENCY: KVNamespace;
  /**
   * Private R2 staging bucket `unfaded-upload-staging`. The binding can technically read and
   * write; the code only calls get() on the exact keys in staging-source.ts.
   */
  UPLOAD_STAGING: R2Bucket;
}

function createServer(hasWriteScope = false, uploadKv?: KVNamespace, staging?: StagingBucket) {
  const server = new McpServer({
    name: 'UNFADED Channel Manager',
    version: '1.4.0',
  });

  const props = getMcpAuthContext()?.props as AuthProps;

  server.registerTool(
    'unfaded_whoami',
    {
      description: 'Check the authenticated UNFADED Google account.',
    },
    async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            application: 'UNFADED',
            email: props.email,
            displayName: props.displayName,
            authenticated: true,
          }),
        },
      ],
    }),
  );

  server.registerTool(
    'unfaded_list_channels',
    {
      description:
        'Read the YouTube channels belonging to the authenticated Google account, including channel ID, name, handle, subscribers, views, and video count.',
    },
    async () => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google access token is missing. Please reconnect Google.',
            },
          ],
        };
      }

      const response = await fetch(
        'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!response.ok) {
        const error = await response.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube API error (${response.status}): ${error}`,
            },
          ],
        };
      }

      const result = await response.json<{
        items?: Array<{
          id: string;
          snippet?: {
            title?: string;
            customUrl?: string;
          };
          statistics?: {
            subscriberCount?: string;
            viewCount?: string;
            videoCount?: string;
          };
        }>;
      }>();

      const channels = (result.items ?? []).map((channel) => ({
        channelId: channel.id,
        channelName: channel.snippet?.title ?? 'Unknown',
        handle: channel.snippet?.customUrl ?? 'Not available',
        subscribers: channel.statistics?.subscriberCount ?? 'Hidden',
        totalViews: channel.statistics?.viewCount ?? 'Not available',
        videoCount: channel.statistics?.videoCount ?? 'Not available',
      }));

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                account: props.email,
                channelCount: channels.length,
                channels,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_channel_analytics',
    {
      description:
        'Read YouTube channel analytics for the last 28 complete days: views, watch time, average view duration, subscribers gained and lost.',
    },
    async () => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google access token is missing. Please reconnect Google.',
            },
          ],
        };
      }

      const endDate = new Date();
      endDate.setUTCDate(endDate.getUTCDate() - 2);

      const startDate = new Date(endDate);
      startDate.setUTCDate(startDate.getUTCDate() - 27);

      const formatDate = (date: Date) =>
        date.toISOString().slice(0, 10);

      const params = new URLSearchParams({
        ids: 'channel==MINE',
        startDate: formatDate(startDate),
        endDate: formatDate(endDate),
        metrics:
          'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost',
      });

      const response = await fetch(
        `https://youtubeanalytics.googleapis.com/v2/reports?${params}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!response.ok) {
        const error = await response.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube Analytics API error (${response.status}): ${error}`,
            },
          ],
        };
      }

      const result = await response.json<{
        columnHeaders?: Array<{
          name: string;
          type: string;
        }>;
        rows?: Array<Array<string | number>>;
      }>();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                account: props.email,
                period: {
                  startDate: formatDate(startDate),
                  endDate: formatDate(endDate),
                  days: 28,
                },
                units: {
                  estimatedMinutesWatched: 'minutes',
                  averageViewDuration: 'seconds',
                },
                headers: result.columnHeaders ?? [],
                analytics: result.rows ?? [],
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_competitor_research',
    {
      description:
        'Search YouTube for competing videos in the US market. Return video titles, channels, publication dates, views, engagement, duration, thumbnails and links.',
      inputSchema: {
        query: z.string().min(2).describe('Topic or keyword to research'),
        order: z
          .enum(['relevance', 'viewCount', 'date'])
          .optional()
          .describe('Sort by relevance, most views, or newest'),
        publishedWithinDays: z
          .number()
          .int()
          .min(1)
          .max(365)
          .optional()
          .describe('Only include videos published within this many days'),
        maxResults: z
          .number()
          .int()
          .min(5)
          .max(25)
          .optional()
          .describe('Number of videos to return'),
      },
    },
    async ({ query, order, publishedWithinDays, maxResults }) => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            { type: 'text', text: 'Google token missing. Reconnect Google.' },
          ],
        };
      }

      const params = new URLSearchParams({
        part: 'snippet',
        type: 'video',
        q: query,
        order: order ?? 'relevance',
        maxResults: String(maxResults ?? 15),
        regionCode: 'US',
        relevanceLanguage: 'en',
        safeSearch: 'strict',
      });

      if (publishedWithinDays) {
        const publishedAfter = new Date();
        publishedAfter.setUTCDate(
          publishedAfter.getUTCDate() - publishedWithinDays,
        );
        params.set('publishedAfter', publishedAfter.toISOString());
      }

      const searchResponse = await fetch(
        `https://www.googleapis.com/youtube/v3/search?${params}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!searchResponse.ok) {
        const error = await searchResponse.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube search error (${searchResponse.status}): ${error}`,
            },
          ],
        };
      }

      const searchData = await searchResponse.json<{
        items?: Array<{
          id?: { videoId?: string };
          snippet?: {
            title?: string;
            channelTitle?: string;
            channelId?: string;
            publishedAt?: string;
            thumbnails?: {
              high?: { url?: string };
              medium?: { url?: string };
              default?: { url?: string };
            };
          };
        }>;
      }>();

      const videos = (searchData.items ?? []).filter(
        (item) => item.id?.videoId,
      );

      if (videos.length === 0) {
        return {
          content: [
            { type: 'text', text: `No videos found for: ${query}` },
          ],
        };
      }

      const videoIds = videos
        .map((item) => item.id!.videoId!)
        .join(',');

      const detailsResponse = await fetch(
        `https://www.googleapis.com/youtube/v3/videos?part=statistics,contentDetails&id=${videoIds}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!detailsResponse.ok) {
        const error = await detailsResponse.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Video details error (${detailsResponse.status}): ${error}`,
            },
          ],
        };
      }

      const detailsData = await detailsResponse.json<{
        items?: Array<{
          id: string;
          statistics?: {
            viewCount?: string;
            likeCount?: string;
            commentCount?: string;
          };
          contentDetails?: {
            duration?: string;
          };
        }>;
      }>();

      const detailsMap = new Map(
  (detailsData.items ?? []).map((video) => [video.id, video] as const),
);

      const results = videos.map((item) => {
        const id = item.id!.videoId!;
        const snippet = item.snippet ?? {};
        const details = detailsMap.get(id);

        return {
          title: snippet.title ?? 'Unknown',
          channel: snippet.channelTitle ?? 'Unknown',
          channelId: snippet.channelId ?? '',
          publishedAt: snippet.publishedAt ?? '',
          views: Number(details?.statistics?.viewCount ?? 0),
          likes: details?.statistics?.likeCount
  ? Number(details.statistics.likeCount)
  : null,
comments: details?.statistics?.commentCount
  ? Number(details.statistics.commentCount)
  : null,
          duration: details?.contentDetails?.duration ?? 'Unknown',
          thumbnail:
            snippet.thumbnails?.high?.url ??
            snippet.thumbnails?.medium?.url ??
            snippet.thumbnails?.default?.url ??
            '',
          videoUrl: `https://www.youtube.com/watch?v=${id}`,
        };
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                searchQuery: query,
                audience: 'United States',
                resultCount: results.length,
                sorting: order ?? 'relevance',
                videos: results,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_trend_discovery',
    {
      description:
        'Discover trending and recently successful YouTube videos for the US audience. Analyze recent topics, view counts, publication dates, channels and thumbnails.',
      inputSchema: {
        query: z.string().min(2).describe('Topic or niche to investigate'),
        periodDays: z
          .number()
          .int()
          .min(7)
          .max(90)
          .optional()
          .describe('Research videos published within the last 7, 30 or 90 days'),
        maxResults: z
          .number()
          .int()
          .min(5)
          .max(25)
          .optional()
          .describe('Number of videos to analyze'),
      },
    },
    async ({ query, periodDays, maxResults }) => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google token missing. Please reconnect Google.',
            },
          ],
        };
      }

      const days = periodDays ?? 30;
      const publishedAfter = new Date();
      publishedAfter.setUTCDate(publishedAfter.getUTCDate() - days);

      const params = new URLSearchParams({
        part: 'snippet',
        type: 'video',
        q: query,
        order: 'date',
        maxResults: String(maxResults ?? 20),
        regionCode: 'US',
        relevanceLanguage: 'en',
        safeSearch: 'strict',
        publishedAfter: publishedAfter.toISOString(),
      });

      const searchResponse = await fetch(
        `https://www.googleapis.com/youtube/v3/search?${params}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!searchResponse.ok) {
        const error = await searchResponse.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube trend search error (${searchResponse.status}): ${error}`,
            },
          ],
        };
      }

      const searchData = await searchResponse.json<{
        items?: Array<{
          id?: { videoId?: string };
          snippet?: {
            title?: string;
            channelTitle?: string;
            channelId?: string;
            publishedAt?: string;
            thumbnails?: {
              high?: { url?: string };
              medium?: { url?: string };
              default?: { url?: string };
            };
          };
        }>;
      }>();

      const videos = (searchData.items ?? []).filter(
        (item) => item.id?.videoId,
      );

      if (videos.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `No recent videos found for: ${query}`,
            },
          ],
        };
      }

      const ids = videos.map((item) => item.id!.videoId!).join(',');

      const detailsResponse = await fetch(
        `https://www.googleapis.com/youtube/v3/videos?part=statistics,contentDetails&id=${ids}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!detailsResponse.ok) {
        const error = await detailsResponse.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube video details error (${detailsResponse.status}): ${error}`,
            },
          ],
        };
      }

      const detailsData = await detailsResponse.json<{
        items?: Array<{
          id: string;
          statistics?: {
            viewCount?: string;
            likeCount?: string;
            commentCount?: string;
          };
          contentDetails?: {
            duration?: string;
          };
        }>;
      }>();

      const detailsMap = new Map(
        (detailsData.items ?? []).map((video) => [video.id, video] as const),
      );

      const now = Date.now();

      const results = videos.map((item) => {
        const id = item.id!.videoId!;
        const snippet = item.snippet ?? {};
        const details = detailsMap.get(id);
        const publishedAt = snippet.publishedAt ?? '';
        const ageDays = publishedAt
          ? Math.max(
              1,
              (now - new Date(publishedAt).getTime()) /
                (1000 * 60 * 60 * 24),
            )
          : null;
        const views = Number(details?.statistics?.viewCount ?? 0);

        return {
          title: snippet.title ?? 'Unknown',
          channel: snippet.channelTitle ?? 'Unknown',
          channelId: snippet.channelId ?? '',
          publishedAt,
          views,
          likes: details?.statistics?.likeCount
            ? Number(details.statistics.likeCount)
            : null,
          comments: details?.statistics?.commentCount
            ? Number(details.statistics.commentCount)
            : null,
          duration: details?.contentDetails?.duration ?? 'Unknown',
          thumbnail:
            snippet.thumbnails?.high?.url ??
            snippet.thumbnails?.medium?.url ??
            snippet.thumbnails?.default?.url ??
            '',
          videoUrl: `https://www.youtube.com/watch?v=${id}`,
          ageDays: ageDays === null ? null : Math.round(ageDays * 10) / 10,
          estimatedViewsPerDay:
            ageDays === null ? null : Math.round(views / ageDays),
        };
      });

      results.sort(
        (a, b) => b.estimatedViewsPerDay! - a.estimatedViewsPerDay!,
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                searchQuery: query,
                audience: 'United States',
                periodDays: days,
                resultCount: results.length,
                rankingNote:
                  'Ranked by estimated lifetime views per day, not current daily velocity. This is an approximate indicator, not proof of a rising trend.',
                videos: results,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_video_analytics',
    {
      description:
        'Retrieve YouTube Analytics for one video owned by the authenticated channel. Returns views, estimated watch time, average view duration, likes, comments, shares, subscribers gained and lost for a selected date range.',
      inputSchema: {
        videoId: z
          .string()
          .min(6)
          .describe('YouTube video ID, not the full URL'),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Start date YYYY-MM-DD; defaults to the last 28 complete days'),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('End date YYYY-MM-DD; defaults to the last 28 complete days'),
      },
    },
    async ({ videoId, startDate, endDate }) => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google access token is missing. Please reconnect Google.',
            },
          ],
        };
      }

      if (Boolean(startDate) !== Boolean(endDate)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Please provide both startDate and endDate, or leave both empty.',
            },
          ],
        };
      }

      const formatDate = (date: Date) =>
        date.toISOString().slice(0, 10);

      const defaultEnd = new Date();
      defaultEnd.setUTCDate(defaultEnd.getUTCDate() - 2);

      const defaultStart = new Date(defaultEnd);
      defaultStart.setUTCDate(defaultStart.getUTCDate() - 27);

      const from = startDate ?? formatDate(defaultStart);
      const to = endDate ?? formatDate(defaultEnd);

      const validDate = (value: string) => {
        const parsed = new Date(`${value}T00:00:00Z`);
        return (
          !Number.isNaN(parsed.getTime()) &&
          parsed.toISOString().slice(0, 10) === value
        );
      };

      if (!validDate(from) || !validDate(to) || from > to) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Invalid date range. Use valid YYYY-MM-DD dates, with startDate before or equal to endDate.',
            },
          ],
        };
      }

      const params = new URLSearchParams({
        ids: 'channel==MINE',
        startDate: from,
        endDate: to,
        metrics:
          'views,estimatedMinutesWatched,averageViewDuration,likes,comments,shares,subscribersGained,subscribersLost',
        filters: `video==${videoId}`,
      });

      const response = await fetch(
        `https://youtubeanalytics.googleapis.com/v2/reports?${params}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!response.ok) {
        const error = await response.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube Video Analytics API error (${response.status}): ${error}`,
            },
          ],
        };
      }

      const result = await response.json<{
        columnHeaders?: Array<{
          name: string;
          type: string;
        }>;
        rows?: Array<Array<string | number>>;
      }>();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                account: props.email,
                videoId,
                period: {
                  startDate: from,
                  endDate: to,
                },
                units: {
                  estimatedMinutesWatched: 'minutes',
                  averageViewDuration: 'seconds',
                },
                headers: result.columnHeaders ?? [],
                analytics: result.rows ?? [],
                note:
                  'An empty analytics array means YouTube returned no report rows for this video and date range.',
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_content_growth_analyzer',
    {
      description:
        'Analyze the authenticated YouTube channel videos and identify growth opportunities using views, watch time, average view duration, average view percentage, engagement and subscribers gained or lost.',
      inputSchema: {
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Start date YYYY-MM-DD; defaults to the last 28 complete days'),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('End date YYYY-MM-DD; defaults to the last 28 complete days'),
        maxResults: z
          .number()
          .int()
          .min(5)
          .max(200)
          .optional()
          .describe('Maximum number of channel videos to analyze; default 50'),
      },
    },
    async ({ startDate, endDate, maxResults }) => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google access token is missing. Please reconnect Google.',
            },
          ],
        };
      }

      if (Boolean(startDate) !== Boolean(endDate)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Please provide both startDate and endDate, or leave both empty.',
            },
          ],
        };
      }

      const formatDate = (date: Date) =>
        date.toISOString().slice(0, 10);

      const defaultEnd = new Date();
      defaultEnd.setUTCDate(defaultEnd.getUTCDate() - 2);

      const defaultStart = new Date(defaultEnd);
      defaultStart.setUTCDate(defaultStart.getUTCDate() - 27);

      const from = startDate ?? formatDate(defaultStart);
      const to = endDate ?? formatDate(defaultEnd);

      const validDate = (value: string) => {
        const parsed = new Date(`${value}T00:00:00Z`);
        return (
          !Number.isNaN(parsed.getTime()) &&
          parsed.toISOString().slice(0, 10) === value
        );
      };

      if (!validDate(from) || !validDate(to) || from > to) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Invalid date range. Use valid YYYY-MM-DD dates, with startDate before or equal to endDate.',
            },
          ],
        };
      }

      const limit = maxResults ?? 50;

      const params = new URLSearchParams({
        ids: 'channel==MINE',
        startDate: from,
        endDate: to,
        metrics:
          'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares,subscribersGained,subscribersLost',
        dimensions: 'video',
        sort: '-views',
        maxResults: String(limit),
      });

      const response = await fetch(
        `https://youtubeanalytics.googleapis.com/v2/reports?${params}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!response.ok) {
        const error = await response.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube Growth Analytics API error (${response.status}): ${error}`,
            },
          ],
        };
      }

      const result = await response.json<{
        columnHeaders?: Array<{ name: string; type: string }>;
        rows?: Array<Array<string | number>>;
      }>();

      const headers = (result.columnHeaders ?? []).map(
        (header) => header.name,
      );

      const analytics = (result.rows ?? []).map((row) => {
        const item: Record<string, string | number> = {};
        headers.forEach((header, index) => {
          item[header] = row[index];
        });
        return item;
      });

      const videoIds = analytics
        .map((item) => String(item.video ?? ''))
        .filter(Boolean);

      let videoDetails: Array<{
        id: string;
        title: string;
        publishedAt: string;
        thumbnail: string;
        videoUrl: string;
      }> = [];

            if (videoIds.length > 0) {
        for (let i = 0; i < videoIds.length; i += 50) {
          const chunk = videoIds.slice(i, i + 50);

          const detailsResponse = await fetch(
            `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${chunk.join(',')}`,
            {
              headers: {
                Authorization: `Bearer ${props.googleAccessToken}`,
              },
            },
          );

          if (!detailsResponse.ok) {
            const error = await detailsResponse.text();
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `YouTube video details error (${detailsResponse.status}): ${error}`,
                },
              ],
            };
          }

          const detailsData = await detailsResponse.json<{
            items?: Array<{
              id: string;
              snippet?: {
                title?: string;
                publishedAt?: string;
                thumbnails?: {
                  high?: { url?: string };
                  medium?: { url?: string };
                  default?: { url?: string };
                };
              };
            }>;
          }>();

          videoDetails.push(
            ...(detailsData.items ?? []).map((video) => ({
              id: video.id,
              title: video.snippet?.title ?? 'Unknown',
              publishedAt: video.snippet?.publishedAt ?? '',
              thumbnail:
                video.snippet?.thumbnails?.high?.url ??
                video.snippet?.thumbnails?.medium?.url ??
                video.snippet?.thumbnails?.default?.url ??
                '',
              videoUrl: `https://www.youtube.com/watch?v=${video.id}`,
            })),
          );
        }
      }

      const detailsMap = new Map(
        videoDetails.map((video) => [video.id, video]),
      );

      const videos = analytics.map((item) => ({
        ...item,
        ...(detailsMap.get(String(item.video ?? '')) ?? {}),
      }));

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                account: props.email,
                report: 'UNFADED Content Growth Analyzer',
                period: {
                  startDate: from,
                  endDate: to,
                },
                videoCount: videos.length,
                ranking: 'Sorted by views during the selected period',
                units: {
                  estimatedMinutesWatched: 'minutes',
                  averageViewDuration: 'seconds',
                  averageViewPercentage: 'percentage',
                },
                videos,
                analysisGuidance: [
                  'Identify videos generating the most views and watch time.',
                  'Identify videos converting viewers into subscribers.',
                  'Compare average view duration and average view percentage.',
                  'Find topics and formats worth repeating.',
                  'Recommend future video opportunities based on the actual results.',
                  'Do not claim thumbnail CTR or impressions from this report.',
                ],
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_topic_opportunity_finder',
    {
      description:
        'Compare multiple YouTube topic ideas for the US English-speaking audience. Search recent videos, measure estimated views per day and public engagement, then rank the submitted topics using a transparent relative opportunity score. This is a research heuristic, not actual search volume or guaranteed audience demand.',
      inputSchema: {
        topics: z
          .array(z.string().min(2))
          .min(1)
          .max(5)
          .describe('Provide 1 to 5 topic ideas to compare'),
        periodDays: z
          .number()
          .int()
          .min(7)
          .max(90)
          .optional()
          .describe('Only analyze videos published within the last 7 to 90 days. Default: 30'),
        maxResults: z
          .number()
          .int()
          .min(5)
          .max(25)
          .optional()
          .describe('Recent videos to inspect per topic. Default: 15'),
      },
    },
    async ({ topics, periodDays, maxResults }) => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google access token is missing. Please reconnect Google.',
            },
          ],
        };
      }

      const days = periodDays ?? 30;
      const limit = maxResults ?? 15;

      const publishedAfter = new Date();
      publishedAfter.setUTCDate(publishedAfter.getUTCDate() - days);

      const searchTopics = await Promise.all(
        topics.map(async (topic) => {
          const params = new URLSearchParams({
            part: 'snippet',
            type: 'video',
            q: topic,
            order: 'date',
            maxResults: String(limit),
            regionCode: 'US',
            relevanceLanguage: 'en',
            safeSearch: 'strict',
            publishedAfter: publishedAfter.toISOString(),
          });

          const response = await fetch(
            `https://www.googleapis.com/youtube/v3/search?${params}`,
            {
              headers: {
                Authorization: `Bearer ${props.googleAccessToken}`,
              },
            },
          );

          if (!response.ok) {
            const error = await response.text();
            throw new Error(
              `Search failed for "${topic}" (${response.status}): ${error}`,
            );
          }

          const data = await response.json<{
            items?: Array<{
              id?: { videoId?: string };
              snippet?: {
                title?: string;
                channelTitle?: string;
                channelId?: string;
                publishedAt?: string;
                thumbnails?: {
                  high?: { url?: string };
                  medium?: { url?: string };
                  default?: { url?: string };
                };
              };
            }>;
          }>();

          return {
            topic,
            videos: (data.items ?? []).filter(
              (item) => item.id?.videoId,
            ),
          };
        }),
      );

      const allVideoIds = [
        ...new Set(
          searchTopics.flatMap((item) =>
            item.videos.map((video) => video.id!.videoId!),
          ),
        ),
      ];

      let detailsMap = new Map<
        string,
        {
          viewCount?: string;
          likeCount?: string;
          commentCount?: string;
          duration?: string;
        }
      >();

      
if (allVideoIds.length > 0) {
  for (let i = 0; i < allVideoIds.length; i += 50) {
    const chunk = allVideoIds.slice(i, i + 50);

    const detailsResponse = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=statistics,contentDetails&id=${chunk.join(',')}`,
      {
        headers: {
          Authorization: `Bearer ${props.googleAccessToken}`,
        },
      },
    );

    if (!detailsResponse.ok) {
      const error = await detailsResponse.text();
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `YouTube video details error (${detailsResponse.status}): ${error}`,
          },
        ],
      };
    }

    const detailsData = await detailsResponse.json<{
      items?: Array<{
        id: string;
        statistics?: {
          viewCount?: string;
          likeCount?: string;
          commentCount?: string;
        };
        contentDetails?: {
          duration?: string;
        };
      }>;
    }>();

    for (const video of detailsData.items ?? []) {
      detailsMap.set(video.id, {
        viewCount: video.statistics?.viewCount,
        likeCount: video.statistics?.likeCount,
        commentCount: video.statistics?.commentCount,
        duration: video.contentDetails?.duration,
      });
    }
  }
}

      const now = Date.now();

      const topicResults = searchTopics.map(({ topic, videos }) => {
        const analyzedVideos = videos.map((item) => {
          const id = item.id!.videoId!;
          const snippet = item.snippet ?? {};
          const details = detailsMap.get(id);

          const publishedAt = snippet.publishedAt ?? '';
          const ageDays = publishedAt
            ? Math.max(
                1,
                (now - new Date(publishedAt).getTime()) /
                  (1000 * 60 * 60 * 24),
              )
            : 1;

          const views = Number(details?.viewCount ?? 0);
          const likes = Number(details?.likeCount ?? 0);
          const comments = Number(details?.commentCount ?? 0);

          return {
            videoId: id,
            title: snippet.title ?? 'Unknown',
            channel: snippet.channelTitle ?? 'Unknown',
            channelId: snippet.channelId ?? '',
            publishedAt,
            ageDays: Math.round(ageDays * 10) / 10,
            views,
            estimatedViewsPerDay: Math.round(views / ageDays),
            likes,
            comments,
            engagementRatePercent:
              views > 0
                ? Math.round(((likes + comments) / views) * 10000) / 100
                : 0,
            duration: details?.duration ?? 'Unknown',
            thumbnail:
              snippet.thumbnails?.high?.url ??
              snippet.thumbnails?.medium?.url ??
              snippet.thumbnails?.default?.url ??
              '',
            videoUrl: `https://www.youtube.com/watch?v=${id}`,
          };
        });

        const dailyViews = analyzedVideos
          .map((video) => video.estimatedViewsPerDay)
          .sort((a, b) => a - b);

        const middle = Math.floor(dailyViews.length / 2);
        const medianDailyViews =
          dailyViews.length === 0
            ? 0
            : dailyViews.length % 2 === 0
              ? Math.round(
                  (dailyViews[middle - 1] + dailyViews[middle]) / 2,
                )
              : dailyViews[middle];

        const averageEngagement =
          analyzedVideos.length > 0
            ? analyzedVideos.reduce(
                (sum, video) => sum + video.engagementRatePercent,
                0,
              ) / analyzedVideos.length
            : 0;

        analyzedVideos.sort(
          (a, b) =>
            b.estimatedViewsPerDay - a.estimatedViewsPerDay,
        );

        return {
          topic,
          sampleSize: analyzedVideos.length,
          medianEstimatedViewsPerDay: medianDailyViews,
          averageEngagementRatePercent:
            Math.round(averageEngagement * 100) / 100,
          topVideos: analyzedVideos.slice(0, 5),
        };
      });

      const maxMedian = Math.max(
        1,
        ...topicResults.map(
          (item) => item.medianEstimatedViewsPerDay,
        ),
      );

      const maxEngagement = Math.max(
        0.01,
        ...topicResults.map(
          (item) => item.averageEngagementRatePercent,
        ),
      );

      const rankedTopics = topicResults
        .map((item) => {
          const viewsScore =
            (item.medianEstimatedViewsPerDay / maxMedian) * 75;

          const engagementScore =
            (item.averageEngagementRatePercent / maxEngagement) * 25;

          const opportunityScore =
            item.sampleSize > 0
              ? Math.round(viewsScore + engagementScore)
              : 0;

          return {
            ...item,
            opportunityScore,
            scoreExplanation:
              'Relative score: 75% based on median estimated views per day and 25% based on average public engagement rate. Compared only with the topics submitted in this run.',
          };
        })
        .sort(
          (a, b) => b.opportunityScore - a.opportunityScore,
        );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                tool: 'UNFADED Topic Opportunity Finder',
                audience: 'United States',
                language: 'English',
                researchPeriodDays: days,
                topicsCompared: topics.length,
                scoringMethod: {
                  estimatedViewsPerDay: '75%',
                  publicEngagementRate: '25%',
                  note:
                    'Scores are relative to the submitted topics, not absolute market opportunity scores.',
                },
                ranking: rankedTopics,
                limitations: [
                  'YouTube public API does not provide keyword search volume here.',
                  'Estimated views per day is lifetime views divided by video age, not actual current daily velocity.',
                  'RegionCode US and English relevance do not guarantee that every channel or viewer is American.',
                  'Public engagement does not reveal impressions, click-through rate, audience retention or subscriber conversion.',
                  'A small sample may not represent the entire market.',
                ],
                recommendation:
                  'Use the ranking as an initial research filter. Review the actual videos, channels, storytelling angles and competition before selecting a topic.',
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_hook_analyzer',
    {
      description:
        'Analyze a YouTube video opening hook for the UNFADED documentary channel. Evaluate curiosity, surprise, stakes, clarity, specificity, visual potential and pacing. Return a structured analysis framework and request improved alternative hooks. This is an editorial analysis, not measured audience retention data.',
      inputSchema: {
        hookText: z
          .string()
          .min(10)
          .max(2000)
          .describe('The exact opening narration or first 3–10 seconds of the video'),
        videoTopic: z
          .string()
          .min(3)
          .describe('The main subject or story of the video'),
        format: z
          .enum(['long', 'short'])
          .optional()
          .describe('Video format: long documentary or YouTube Short'),
        targetAudience: z
          .string()
          .optional()
          .describe('Intended audience; defaults to US English-speaking adults'),
      },
    },
    async ({ hookText, videoTopic, format, targetAudience }) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              tool: 'UNFADED Hook Analyzer',
              videoTopic,
              format: format ?? 'long',
              targetAudience:
                targetAudience ?? 'US English-speaking adults',
              submittedHook: hookText,
              analysisInstructions: [
                'Evaluate the hook as an experienced YouTube documentary editor.',
                'Assess curiosity: does it create an unanswered question?',
                'Assess surprise: does it contain an unexpected fact, contradiction or twist?',
                'Assess stakes: does the viewer understand why the story matters?',
                'Assess specificity: does it use concrete details rather than generic claims?',
                'Assess clarity: can a first-time viewer understand the opening immediately?',
                'Assess visual potential: can the narration be illustrated with compelling documentary visuals?',
                'Assess pacing: does it reach the central intrigue quickly without unnecessary setup?',
                'Identify weak phrases, clichés, vague claims and unnecessary words.',
                'Give a score from 1 to 10 for each criterion and explain every score.',
                'Give an overall score from 1 to 10. Treat it as editorial judgment, not a measured prediction of retention.',
                'Rewrite the hook in five distinct ways: mystery-driven, shocking fact, contradiction, human-stakes, and cinematic documentary.',
                'Select the strongest alternative and explain why it is stronger.',
                'Keep every alternative factually faithful to the supplied topic. Never invent statistics, events or claims.',
                'For Shorts, prioritize an immediate hook. For long documentaries, create a strong opening that leads naturally into the story.',
              ],
              requiredOutput: [
                'Overall score and verdict',
                'Criterion-by-criterion scores',
                'What works',
                'What weakens the opening',
                'Five rewritten alternatives',
                'Best recommended hook',
                'Suggested visual for the first 3–10 seconds',
                'Suggested sound design and sound effects',
                'A final polished opening narration',
              ],
              limitations: [
                'This tool does not access actual audience-retention graphs.',
                'Scores are editorial assessments, not measured YouTube performance.',
                'Actual retention must be evaluated separately using YouTube Analytics when available.',
              ],
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerTool(
    'unfaded_title_optimizer',
    {
      description:
        'Optimize YouTube documentary titles for UNFADED, targeting US English-speaking viewers. Evaluate curiosity, clarity, emotional impact, specificity and credibility, then generate and rank alternative titles. Editorial recommendations only; actual CTR is not available from this tool.',
      inputSchema: {
        currentTitle: z
          .string()
          .min(3)
          .max(200)
          .describe('The current or draft YouTube title'),
        videoTopic: z
          .string()
          .min(3)
          .describe('The actual subject and central story of the video'),
        storySummary: z
          .string()
          .min(10)
          .max(3000)
          .describe('A factual summary of what the video actually covers'),
        format: z
          .enum(['long', 'short'])
          .optional()
          .describe('Long documentary or YouTube Short'),
        targetAudience: z
          .string()
          .optional()
          .describe('Target audience; defaults to US English-speaking adults'),
      },
    },
    async ({
      currentTitle,
      videoTopic,
      storySummary,
      format,
      targetAudience,
    }) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              tool: 'UNFADED Title Optimizer',
              currentTitle,
              videoTopic,
              storySummary,
              format: format ?? 'long',
              targetAudience:
                targetAudience ?? 'US English-speaking adults',
              analysisInstructions: [
                'Act as a senior YouTube title strategist for a premium documentary channel.',
                'Evaluate the current title for curiosity, clarity, specificity, emotional impact, credibility and readability.',
                'Score each criterion from 1 to 10 and explain the scores.',
                'Generate 10 distinct title alternatives, not minor variations of the same wording.',
                'Use a mix of curiosity gaps, surprising facts, human stakes, contradictions, mystery and business or historical significance where appropriate.',
                'Prefer natural American English. Avoid awkward keyword stuffing.',
                'Make the title understandable to viewers who have never heard of the subject.',
                'Keep titles concise and front-load the most compelling words.',
                'Do not use fake urgency, fabricated numbers, unsupported superlatives or misleading claims.',
                'Do not reveal the entire story or twist when preserving curiosity is more effective.',
                'For Shorts, favor concise and immediately understandable titles.',
                'For long documentaries, balance curiosity with enough context to communicate the story.',
                'Rank the best three alternatives and explain the strategic reason for each.',
                'Select one final recommended title.',
                'If the current title is already strong, say so and explain whether changing it is worthwhile.',
              ],
              requiredOutput: [
                'Current title score and diagnosis',
                'Strengths and weaknesses',
                'Ten alternative titles with style labels',
                'Top three ranked titles with explanations',
                'One final recommended title',
                'Suggested optional thumbnail text of 2–4 words',
                'A short explanation of the title-thumbnail relationship',
              ],
              limitations: [
                'This tool does not retrieve actual YouTube impressions or click-through rate.',
                'Scores are editorial judgments, not measured CTR predictions.',
                'Do not claim that a title will increase views by a specific percentage.',
                'Actual title performance must be evaluated using YouTube Studio experiments or available analytics.',
              ],
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerTool(
    'unfaded_thumbnail_analyzer',
    {
      description:
        'Analyze a YouTube documentary thumbnail concept for UNFADED. Evaluate visual clarity, focal point, curiosity, emotional impact, text readability, contrast, title-thumbnail complementarity and documentary brand fit. This version analyzes a written visual description, not image pixels or actual CTR.',
      inputSchema: {
        videoTopic: z
          .string()
          .min(3)
          .describe('The actual subject of the video'),
        videoTitle: z
          .string()
          .min(3)
          .max(200)
          .describe('The current or proposed YouTube title'),
        thumbnailDescription: z
          .string()
          .min(10)
          .max(2000)
          .describe('Describe the thumbnail composition, subject, background, colors, objects and visual elements'),
        thumbnailText: z
          .string()
          .max(80)
          .optional()
          .describe('Exact words appearing on the thumbnail, if any'),
        format: z
          .enum(['long', 'short'])
          .optional()
          .describe('Long documentary or YouTube Short'),
      },
    },
    async ({
      videoTopic,
      videoTitle,
      thumbnailDescription,
      thumbnailText,
      format,
    }) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              tool: 'UNFADED Thumbnail Analyzer',
              videoTopic,
              videoTitle,
              thumbnailDescription,
              thumbnailText: thumbnailText ?? '',
              format: format ?? 'long',
              analysisInstructions: [
                'Act as a senior YouTube thumbnail art director for a premium documentary channel targeting US viewers.',
                'Evaluate the concept at small mobile-screen size, not only as a large image.',
                'Assess visual clarity, focal point, contrast, curiosity, emotional impact, simplicity and brand fit.',
                'Assess whether the main subject can be understood instantly.',
                'Check whether the thumbnail communicates one strong visual idea rather than several competing ideas.',
                'Evaluate whether the thumbnail text is short, readable and necessary.',
                'Check whether the title and thumbnail complement each other instead of repeating the same message.',
                'Identify visual clutter, weak focal points, generic imagery and unnecessary text.',
                'Score each criterion from 1 to 10 and explain the scores.',
                'Recommend a stronger composition with a clear foreground subject, background and focal hierarchy.',
                'Suggest three alternative thumbnail concepts with distinct visual approaches.',
                'For each concept, specify the main subject, composition, background, lighting, color contrast and optional text.',
                'Recommend one final concept that best communicates the story and creates curiosity without misleading viewers.',
                'Maintain a premium documentary aesthetic: cinematic, bold, clean, high contrast and immediately understandable.',
                'Do not invent visual facts that contradict the story.',
                'Do not claim that a concept will achieve a specific CTR or view count.',
              ],
              requiredOutput: [
                'Overall thumbnail concept score',
                'Criterion-by-criterion scores',
                'What works and what weakens the concept',
                'Title-thumbnail relationship analysis',
                'Three alternative thumbnail concepts',
                'Recommended final composition',
                'Recommended thumbnail text, if needed',
                'A detailed image-generation prompt for the selected concept',
                'A final quality-control checklist for mobile readability and brand consistency',
              ],
              limitations: [
                'This version analyzes the written description only; it does not inspect actual image pixels.',
                'It cannot measure actual thumbnail impressions or click-through rate.',
                'Scores are editorial assessments, not measured performance predictions.',
                'For direct visual inspection, provide the actual thumbnail image to a vision-capable model separately.',
              ],
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerTool(
    'unfaded_story_angle_finder',
    {
      description:
        'Discover distinctive documentary storytelling angles for UNFADED. Analyze a topic and factual background to identify overlooked perspectives, contradictions, human stakes, hidden causes, surprising consequences and compelling narrative approaches. Editorial research guidance only; factual claims must be independently verified.',
      inputSchema: {
        topic: z
          .string()
          .min(3)
          .max(300)
          .describe('The proposed documentary topic'),
        background: z
          .string()
          .min(20)
          .max(5000)
          .describe('Known facts, research notes or a factual summary of the story'),
        competitorAngles: z
          .string()
          .max(3000)
          .optional()
          .describe('Existing approaches or angles already used by competing videos, if known'),
        format: z
          .enum(['long', 'short'])
          .optional()
          .describe('Long documentary or YouTube Short'),
      },
    },
    async ({ topic, background, competitorAngles, format }) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              tool: 'UNFADED Story Angle Finder',
              topic,
              background,
              competitorAngles: competitorAngles ?? 'Not provided',
              format: format ?? 'long',
              analysisInstructions: [
                'Act as an investigative documentary story editor for UNFADED.',
                'Identify what makes this story genuinely unusual, important or emotionally compelling.',
                'Generate at least seven distinct storytelling angles.',
                'Explore hidden causes, unexpected consequences, overlooked people, business decisions, historical contradictions, failures, mysteries and human stakes where relevant.',
                'Distinguish a genuinely different angle from a simple rewording of the same idea.',
                'For each angle, explain the central question, narrative promise, emotional stakes, evidence needed and why viewers might care.',
                'Identify which angles appear overused based only on the competitor information supplied.',
                'Do not claim an angle is unexplored across YouTube unless actual competitor research supports that conclusion.',
                'Score each angle from 1 to 10 for curiosity, originality, emotional impact, visual potential and factual researchability.',
                'Recommend the strongest three angles and select one primary angle.',
                'For the primary angle, propose a documentary narrative arc with an opening, escalation, turning point and payoff.',
                'Write one possible opening hook and one draft YouTube title for each of the top three angles.',
                'Suggest archive footage, photographs, documents, maps, interviews or other visual evidence that could support each angle.',
                'Never invent facts, quotations, motives or historical details. Clearly label hypotheses and research questions.',
                'Prefer a distinctive, evidence-led story over sensationalism or unsupported conspiracy framing.',
              ],
              requiredOutput: [
                'Core story opportunity',
                'Seven or more distinct story angles',
                'Scoring table for each angle',
                'Top three recommended angles',
                'One selected primary angle with rationale',
                'Narrative arc for the primary angle',
                'Opening hook and draft title',
                'Suggested documentary visuals and evidence sources',
                'Fact-check questions and unresolved claims',
              ],
              limitations: [
                'This tool does not independently verify historical or factual claims.',
                'Originality assessments depend on the competitor information provided.',
                'Scores are editorial judgments, not measured audience-demand data.',
              ],
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerTool(
    'unfaded_content_gap_finder',
    {
      description:
        'Research potential content gaps for the UNFADED documentary channel. Search YouTube for videos related to a niche and supplied topics, collect public video metadata, and provide evidence for Claude to identify under-covered subjects and storytelling angles. Search samples are not proof of total market coverage.',
      inputSchema: {
        niche: z
          .string()
          .min(2)
          .max(200)
          .describe('The channel niche or broad subject area'),
        topics: z
          .array(z.string().min(2).max(200))
          .min(1)
          .max(5)
          .describe('One to five topics or questions to investigate for content gaps'),
        periodDays: z
          .number()
          .int()
          .min(7)
          .max(365)
          .optional()
          .describe('Research recent videos from this many days; default 90'),
        maxResults: z
          .number()
          .int()
          .min(5)
          .max(25)
          .optional()
          .describe('Videos to retrieve per topic; default 15'),
      },
    },
    async ({ niche, topics, periodDays, maxResults }) => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google access token is missing. Please reconnect Google.',
            },
          ],
        };
      }

      const days = periodDays ?? 90;
      const limit = maxResults ?? 15;
      const publishedAfter = new Date();
      publishedAfter.setUTCDate(publishedAfter.getUTCDate() - days);

      const topicSearches = await Promise.all(
        topics.map(async (topic) => {
          const params = new URLSearchParams({
            part: 'snippet',
            type: 'video',
            q: topic,
            order: 'relevance',
            maxResults: String(limit),
            regionCode: 'US',
            relevanceLanguage: 'en',
            safeSearch: 'strict',
            publishedAfter: publishedAfter.toISOString(),
          });

          const response = await fetch(
            `https://www.googleapis.com/youtube/v3/search?${params}`,
            {
              headers: {
                Authorization: `Bearer ${props.googleAccessToken}`,
              },
            },
          );

          if (!response.ok) {
            const error = await response.text();
            throw new Error(
              `YouTube search failed for "${topic}" (${response.status}): ${error}`,
            );
          }

          const data = await response.json<{
            items?: Array<{
              id?: { videoId?: string };
              snippet?: {
                title?: string;
                channelTitle?: string;
                channelId?: string;
                publishedAt?: string;
                description?: string;
                thumbnails?: {
                  high?: { url?: string };
                  medium?: { url?: string };
                  default?: { url?: string };
                };
              };
            }>;
          }>();

          return {
            topic,
            items: (data.items ?? []).filter(
              (item) => item.id?.videoId,
            ),
          };
        }),
      );

      const allVideoIds = [
        ...new Set(
          topicSearches.flatMap((search) =>
            search.items.map((item) => item.id!.videoId!),
          ),
        ),
      ];

      const detailsMap = new Map<
        string,
        {
          views: number;
          likes: number | null;
          comments: number | null;
          duration: string;
        }
      >();

      
if (allVideoIds.length > 0) {
  for (let i = 0; i < allVideoIds.length; i += 50) {
    const chunk = allVideoIds.slice(i, i + 50);

    const detailsResponse = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=statistics,contentDetails&id=${chunk.join(',')}`,
      {
        headers: {
          Authorization: `Bearer ${props.googleAccessToken}`,
        },
      },
    );

    if (!detailsResponse.ok) {
      const error = await detailsResponse.text();
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `YouTube video details error (${detailsResponse.status}): ${error}`,
          },
        ],
      };
    }

    const detailsData = await detailsResponse.json<{
      items?: Array<{
        id: string;
        statistics?: {
          viewCount?: string;
          likeCount?: string;
          commentCount?: string;
        };
        contentDetails?: {
          duration?: string;
        };
      }>;
    }>();

    for (const video of detailsData.items ?? []) {
      detailsMap.set(video.id, {
        views: Number(video.statistics?.viewCount ?? 0),
        likes: video.statistics?.likeCount
          ? Number(video.statistics.likeCount)
          : null,
        comments: video.statistics?.commentCount
          ? Number(video.statistics.commentCount)
          : null,
        duration: video.contentDetails?.duration ?? 'Unknown',
      });
    }
  }
}


      const now = Date.now();

      const research = topicSearches.map(({ topic, items }) => {
        const videos = items.map((item) => {
          const id = item.id!.videoId!;
          const snippet = item.snippet ?? {};
          const details = detailsMap.get(id);
          const publishedAt = snippet.publishedAt ?? '';
          const ageDays = publishedAt
            ? Math.max(
                1,
                (now - new Date(publishedAt).getTime()) /
                  (1000 * 60 * 60 * 24),
              )
            : null;
          const views = details?.views ?? 0;

          return {
            videoId: id,
            title: snippet.title ?? 'Unknown',
            channel: snippet.channelTitle ?? 'Unknown',
            channelId: snippet.channelId ?? '',
            publishedAt,
            description: snippet.description ?? '',
            views,
            estimatedLifetimeViewsPerDay:
              ageDays === null ? null : Math.round(views / ageDays),
            likes: details?.likes ?? null,
            comments: details?.comments ?? null,
            duration: details?.duration ?? 'Unknown',
            thumbnail:
              snippet.thumbnails?.high?.url ??
              snippet.thumbnails?.medium?.url ??
              snippet.thumbnails?.default?.url ??
              '',
            videoUrl: `https://www.youtube.com/watch?v=${id}`,
          };
        });

        return {
          searchTopic: topic,
          resultCount: videos.length,
          videos,
        };
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                tool: 'UNFADED Content Gap Finder',
                niche,
                audience: 'United States',
                language: 'English',
                researchPeriodDays: days,
                topicsSearched: topics.length,
                totalUniqueVideos: allVideoIds.length,
                research,
                analysisInstructions: [
                  'Act as an investigative YouTube content strategist for UNFADED.',
                  'Compare the returned videos and identify recurring subjects, story angles and narrative approaches.',
                  'Look for questions, causes, consequences, people and perspectives that appear underrepresented in the returned sample.',
                  'Separate topic gaps from storytelling-angle gaps.',
                  'Identify subjects with many competing videos but a potentially distinctive unexplored angle.',
                  'Identify subjects with fewer relevant results, but do not automatically assume low competition means high demand.',
                  'Use titles and descriptions as clues, not as proof of everything covered inside each video.',
                  'Do not claim that a topic is absent from YouTube based only on this limited search sample.',
                  'For each proposed gap, explain the evidence in the returned results and what further research is needed.',
                  'Prioritize opportunities that fit UNFADED: business success and failure, crime, disasters, wars, major projects, history and consequential human stories.',
                  'Suggest at least five documentary ideas with a distinct angle, central question, possible hook and draft title.',
                  'Rank opportunities by distinctiveness, evidence availability, visual potential and likely audience relevance.',
                  'Clearly label audience-demand assumptions as hypotheses, not measured search volume.',
                ],
                requiredOutput: [
                  'Summary of the competitive landscape in the returned sample',
                  'Repeated topics and storytelling patterns',
                  'Potential topic gaps',
                  'Potential storytelling-angle gaps',
                  'Five or more recommended documentary ideas',
                  'Evidence supporting each proposed gap',
                  'Research questions and facts requiring verification',
                  'Recommended first topic to investigate further',
                ],
                limitations: [
                  'Search results are a limited sample, not a complete YouTube market census.',
                  'YouTube Data API does not provide keyword search volume through this tool.',
                  'A low result count does not prove audience demand or an opportunity.',
                  'Video titles and descriptions cannot establish the full content of a competitor video.',
                  'Estimated lifetime views per day is not actual current daily velocity.',
                  'RegionCode US and English relevance do not guarantee that every channel or viewer is American.',
                  'Public metadata does not provide competitor impressions, CTR, retention or audience demographics.',
                ],
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'unfaded_video_performance_diagnoser',
    {
      description:
        'Diagnose the performance of a video owned by the authenticated UNFADED YouTube channel. Retrieve available video analytics metrics, the video duration and publish date, an estimated format with a confidence level (output format is "long", "short" or "unknown" when it cannot be determined; the optional format input accepts only "long" or "short"), and provide Claude with structured diagnostic guidance to identify possible strengths, weaknesses and next actions. Missing metrics must never be invented.',
      inputSchema: {
        videoId: z
          .string()
          .min(6)
          .describe('YouTube video ID, not the full URL'),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Start date YYYY-MM-DD; defaults to the last 28 complete days'),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('End date YYYY-MM-DD; defaults to the last 28 complete days'),
        format: z
          .enum(['long', 'short'])
          .optional()
          .describe(
            'Optional override: long documentary or YouTube Short. When omitted, the format is estimated from the video duration and publish date.',
          ),
      },
    },
    async ({ videoId, startDate, endDate, format }) => {
      if (!props?.googleAccessToken) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Google access token is missing. Please reconnect Google.',
            },
          ],
        };
      }

      if (Boolean(startDate) !== Boolean(endDate)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Please provide both startDate and endDate, or leave both empty.',
            },
          ],
        };
      }

      const formatDate = (date: Date) =>
        date.toISOString().slice(0, 10);

      const defaultEnd = new Date();
      defaultEnd.setUTCDate(defaultEnd.getUTCDate() - 2);

      const defaultStart = new Date(defaultEnd);
      defaultStart.setUTCDate(defaultStart.getUTCDate() - 27);

      const from = startDate ?? formatDate(defaultStart);
      const to = endDate ?? formatDate(defaultEnd);

      const validDate = (value: string) => {
        const parsed = new Date(`${value}T00:00:00Z`);
        return (
          !Number.isNaN(parsed.getTime()) &&
          parsed.toISOString().slice(0, 10) === value
        );
      };

      if (!validDate(from) || !validDate(to) || from > to) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Invalid date range. Use valid YYYY-MM-DD dates, with startDate before or equal to endDate.',
            },
          ],
        };
      }

      // Video duration and publish date from the YouTube Data API, used to
      // estimate the format. A failure here never stops the diagnosis.
      let videoDetails: {
        title: string | null;
        publishedAt: string | null;
        duration: string | null;
        durationSeconds: number | null;
      } | null = null;
      let videoDetailsStatus = 'Returned by YouTube Data API';
      let videoDetailsError: GoogleApiErrorDetails | null = null;

      try {
        const detailsResponse = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({
            part: 'contentDetails,snippet',
            id: videoId,
          })}`,
          {
            headers: {
              Authorization: `Bearer ${props.googleAccessToken}`,
            },
          },
        );

        if (detailsResponse.ok) {
          const detailsData = await detailsResponse.json<{
            items?: Array<{
              snippet?: { title?: string; publishedAt?: string };
              contentDetails?: { duration?: string };
            }>;
          }>();
          const item = detailsData.items?.[0];
          if (item) {
            const duration = item.contentDetails?.duration ?? null;
            videoDetails = {
              title: item.snippet?.title ?? null,
              publishedAt: item.snippet?.publishedAt ?? null,
              duration,
              durationSeconds: parseIsoDurationToSeconds(duration),
            };
            if (videoDetails.durationSeconds === null) {
              videoDetailsStatus =
                'Video found, but its duration was missing or could not be parsed';
            }
          } else {
            videoDetailsStatus =
              'YouTube Data API returned no video for this ID (it may be private, deleted or the ID may be wrong)';
          }
        } else {
          videoDetailsError = parseGoogleApiError(
            detailsResponse.status,
            await detailsResponse.text(),
          );
          videoDetailsStatus = `YouTube Data API error (${detailsResponse.status})`;
        }
      } catch (error) {
        videoDetailsStatus = `Request to YouTube Data API failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }

      const formatEstimate = estimateVideoFormat(
        videoDetails?.durationSeconds ?? null,
        videoDetails?.publishedAt,
      );
      const resolvedFormat = format ?? formatEstimate.estimatedFormat;
      const formatSource = format
        ? 'user'
        : formatEstimate.estimatedFormat === 'unknown'
          ? 'unavailable'
          : 'estimated';

      const baseParams = {
        ids: 'channel==MINE',
        startDate: from,
        endDate: to,
        filters: `video==${videoId}`,
      };

      const coreParams = new URLSearchParams({
        ...baseParams,
        metrics:
          'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares,subscribersGained,subscribersLost',
      });

      const coreResponse = await fetch(
        `https://youtubeanalytics.googleapis.com/v2/reports?${coreParams}`,
        {
          headers: {
            Authorization: `Bearer ${props.googleAccessToken}`,
          },
        },
      );

      if (!coreResponse.ok) {
        const error = await coreResponse.text();
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `YouTube Analytics API error (${coreResponse.status}): ${error}`,
            },
          ],
        };
      }

      const coreData = await coreResponse.json<{
        columnHeaders?: Array<{ name: string; type: string }>;
        rows?: Array<Array<string | number>>;
      }>();

      const coreHeaders = (coreData.columnHeaders ?? []).map(
        (header) => header.name,
      );

      const coreRows = (coreData.rows ?? []).map((row) => {
        const item: Record<string, string | number> = {};
        coreHeaders.forEach((header, index) => {
          item[header] = row[index];
        });
        return item;
      });

      let impressionMetrics: Record<string, string | number> | null = null;
      let impressionMetricsStatus =
        'Not available or not returned by YouTube Analytics';
      let impressionMetricsError: GoogleApiErrorDetails | null = null;
      let impressionMetricsAlternative: string | null = null;

      const impressionQuery = {
        ...baseParams,
        metrics: 'impressions,impressionClickThroughRate',
      };
      const impressionParams = new URLSearchParams(impressionQuery);

      let impressionResponse: Response | null = null;
      try {
        impressionResponse = await fetch(
          `https://youtubeanalytics.googleapis.com/v2/reports?${impressionParams}`,
          {
            headers: {
              Authorization: `Bearer ${props.googleAccessToken}`,
            },
          },
        );
      } catch (error) {
        impressionMetricsStatus = `Request to YouTube Analytics failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }

      if (!impressionResponse) {
        // Network failure; status already set above.
      } else if (impressionResponse.ok) {
        const impressionData = await impressionResponse.json<{
          columnHeaders?: Array<{ name: string; type: string }>;
          rows?: Array<Array<string | number>>;
        }>();

        const headers = (impressionData.columnHeaders ?? []).map(
          (header) => header.name,
        );

        if (impressionData.rows?.[0]) {
          impressionMetrics = {};
          headers.forEach((header, index) => {
            impressionMetrics![header] = impressionData.rows![0][index];
          });
          impressionMetricsStatus = 'Returned by YouTube Analytics';
        } else {
          impressionMetricsStatus =
            'The API returned no impression metric rows for this period';
        }
      } else {
        impressionMetricsError = parseGoogleApiError(
          impressionResponse.status,
          await impressionResponse.text(),
        );
        if (isUnsupportedImpressionMetricError(impressionMetricsError)) {
          impressionMetricsStatus =
            'Not supported: the YouTube Analytics API rejected the impression metrics for this query (see impressionMetricsError for Google\'s exact message). No impression or CTR values are reported.';
          impressionMetricsAlternative =
            'Recommendation only (not integrated in this tool): thumbnail impressions and impressions CTR are available through the YouTube Reporting API report channel_reach_basic_a1 (fields video_thumbnail_impressions and video_thumbnail_impressions_ctr), or in YouTube Studio. The Reporting API needs a separate integration: a reporting job must be created first, and reports are generated daily as bulk files to download, not as an on-demand query.';
        } else {
          impressionMetricsStatus = `YouTube Analytics API error (${impressionResponse.status}); see impressionMetricsError for Google's exact message. No impression or CTR values are reported.`;
        }
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                tool: 'UNFADED Video Performance Diagnoser',
                account: props.email,
                videoId,
                format: resolvedFormat,
                formatSource,
                formatConfidence: format
                  ? 'user_provided'
                  : formatEstimate.formatConfidence,
                formatEstimate: {
                  ...formatEstimate,
                  note: `Estimated from duration and publish date only. A Short also requires a square or vertical aspect ratio, which the YouTube API does not expose; uploads before ${SHORTS_THREE_MINUTE_RULE_DATE} were limited to 60 seconds, later uploads to 180 seconds.`,
                },
                videoDetails,
                videoDetailsStatus,
                videoDetailsError,
                period: {
                  startDate: from,
                  endDate: to,
                },
                coreAnalytics: coreRows,
                impressionMetrics,
                impressionMetricsStatus,
                impressionMetricsError,
                impressionMetricsRequest: {
                  endpoint: 'https://youtubeanalytics.googleapis.com/v2/reports',
                  query: impressionQuery,
                },
                impressionMetricsAlternative,
                units: {
                  estimatedMinutesWatched: 'minutes',
                  averageViewDuration: 'seconds',
                  averageViewPercentage: 'percentage',
                  impressionClickThroughRate:
                    'fraction returned by YouTube Analytics; multiply by 100 for percentage display',
                },
                analysisInstructions: [
                  'Act as a senior YouTube growth analyst for the UNFADED documentary channel.',
                  'Diagnose the video using only the returned metrics and clearly identify missing data.',
                  'Separate observed facts from possible explanations and hypotheses.',
                  'Evaluate views, watch time, average view duration and average view percentage together.',
                  'Evaluate impressions and click-through rate only when they are actually returned.',
                  'Do not assume a low view count means the thumbnail or title is weak without considering impressions and traffic context.',
                  'Do not assume low retention is caused by the hook without access to a retention graph or supporting evidence.',
                  'Assess subscriber gains and losses in relation to views, but avoid claiming causation.',
                  'For long videos, consider whether average view duration is meaningful relative to the video length (videoDetails.durationSeconds); request video duration if it is not supplied.',
                  'Treat the format as an estimate unless formatSource is "user"; mention formatConfidence when it is low or none.',
                  'The format field is "long", "short" or "unknown"; when it is "unknown", do not apply Short-specific or long-specific interpretations and say the format could not be determined.',
                  'For Shorts, interpret average view duration and average view percentage carefully, including possible replay effects.',
                  'Identify the strongest observed performance signal and the weakest observed signal.',
                  'Provide up to three plausible causes for weak performance, clearly labeled as hypotheses.',
                  'Recommend specific improvements to the opening hook, storytelling pace, title, thumbnail concept and topic selection only when supported by the available evidence.',
                  'Do not claim that a change will guarantee more views or a specific CTR increase.',
                  'Compare with other videos only if comparison data is supplied or retrieved separately.',
                ],
                requiredOutput: [
                  'Executive performance diagnosis',
                  'Observed metrics and missing metrics',
                  'Strongest performance signals',
                  'Weakest performance signals',
                  'Evidence-based explanations versus hypotheses',
                  'Hook and storytelling recommendations',
                  'Title and thumbnail recommendations, if supported',
                  'Three prioritized actions for the next upload',
                  'Suggested follow-up analytics checks',
                ],
                limitations: [
                  'The tool retrieves channel-owner analytics for the requested video only.',
                  'Impression metrics may be unavailable for some videos or date ranges.',
                  'This report does not provide a full audience-retention curve or traffic-source breakdown.',
                  'It does not independently inspect the video, title or thumbnail image.',
                  'A date range with no rows does not prove that the video has never received views.',
                  'Recommendations are diagnostic guidance, not guaranteed performance predictions.',
                ],
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // Read-only analytics: audience retention + audience/discovery breakdowns (2026-12-07).
  registerAnalyticsExtraTools(server, {
    token: props?.googleAccessToken,
    email: props?.email,
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
  });

  // Upload inventory + comments (read) and comment reply (write, mcp:write only) (2026-12-07).
  registerCommunityTools(server, {
    token: props?.googleAccessToken,
    hasWriteScope,
    fetch: (input, init) => fetch(input, init),
  });

  // Write tools (upload / thumbnail / metadata / schedule / publish) + read-only status.
  registerWriteTools(server, {
    token: props?.googleAccessToken,
    hasWriteScope,
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    kv: uploadKv,
    staging,
  });

  return server;
}

const readHandler = createMcpHandler(() => createServer(false));
// The write handler is built per request so it can receive the KV and R2 staging bindings from env.
const writeHandlerFor = (env: Env) =>
  createMcpHandler(() => createServer(true, env.UPLOAD_IDEMPOTENCY, env.UPLOAD_STAGING));

export default new OAuthResourceServer<Env, AuthProps>({
  resourceMetadata: {
    resource:
      'https://unfaded-mcp-server.theunfaded12.workers.dev/mcp',
    authorization_servers: [
      'https://unfaded-auth-server.theunfaded12.workers.dev',
    ],
    resource_name: 'UNFADED Channel Manager',
  },

  // Advertised (401 challenge + protected-resource metadata) so clients request both up front.
  // Not enforced here: read-only tokens are still accepted; write tools check mcp:write themselves.
  requiredScopes: ['mcp:read', 'mcp:write'],

  validateToken: (env) => env.AUTH_SERVER.validateToken,

  handler: {
    fetch(request, env, ctx) {
      if (!ctx.auth.scope.includes('mcp:read')) {
        return insufficientScope(ctx.auth, ['mcp:read']);
      }

      // Write tools only act when the client was granted mcp:write.
      return ctx.auth.scope.includes('mcp:write')
        ? writeHandlerFor(env)(request, env, ctx)
        : readHandler(request, env, ctx);
    },
  },
});
