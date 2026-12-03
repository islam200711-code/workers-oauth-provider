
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
    version: '1.0.0',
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
