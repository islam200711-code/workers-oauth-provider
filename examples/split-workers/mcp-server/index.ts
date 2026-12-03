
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

interface AuthProps {
  userId: string;
  email: string;
  displayName: string;
  googleAccessToken: string;
  googleRefreshToken: string;
}

interface Env {
  AUTH_SERVER: AuthorizationServerBinding<AuthProps>;
}

function createServer() {
  const server = new McpServer({
    name: 'UNFADED Channel Manager',
    version: '1.1.0',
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
        const detailsResponse = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoIds.join(',')}`,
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

        videoDetails = (detailsData.items ?? []).map((video) => ({
          id: video.id,
          title: video.snippet?.title ?? 'Unknown',
          publishedAt: video.snippet?.publishedAt ?? '',
          thumbnail:
            video.snippet?.thumbnails?.high?.url ??
            video.snippet?.thumbnails?.medium?.url ??
            video.snippet?.thumbnails?.default?.url ??
            '',
          videoUrl: `https://www.youtube.com/watch?v=${video.id}`,
        }));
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
        const detailsResponse = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?part=statistics,contentDetails&id=${allVideoIds.join(',')}`,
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

        detailsMap = new Map(
          (detailsData.items ?? []).map((video) => [
            video.id,
            {
              viewCount: video.statistics?.viewCount,
              likeCount: video.statistics?.likeCount,
              commentCount: video.statistics?.commentCount,
              duration: video.contentDetails?.duration,
            }] as const),
        );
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

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export default new OAuthResourceServer<Env, AuthProps>({
  resourceMetadata: {
    resource:
      'https://unfaded-mcp-server.theunfaded12.workers.dev/mcp',
    authorization_servers: [
      'https://unfaded-auth-server.theunfaded12.workers.dev',
    ],
    resource_name: 'UNFADED Channel Manager',
  },

  requiredScopes: ['mcp:read'],

  validateToken: (env) => env.AUTH_SERVER.validateToken,

  handler: {
    fetch(request, env, ctx) {
      if (!ctx.auth.scope.includes('mcp:read')) {
        return insufficientScope(ctx.auth, ['mcp:read']);
      }

      return mcpHandler(request, env, ctx);
    },
  },
});
