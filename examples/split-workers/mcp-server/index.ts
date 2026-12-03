
import {
  OAuthResourceServer,
  insufficientScope,
  type AuthorizationServerBinding,
} from '@cloudflare/workers-oauth-provider';

import { McpServer } from '@modelcontextprotocol/server';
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
