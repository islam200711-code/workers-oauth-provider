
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
