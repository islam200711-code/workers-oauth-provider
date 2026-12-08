import {
  AuthorizationError,
  authorizationErrorRedirect,
  OAuthAuthorizationServer,
  OAuthError,
} from '@cloudflare/workers-oauth-provider';
import { WorkerEntrypoint } from 'cloudflare:workers';

interface Env {
  OAUTH_KV: KVNamespace;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /**
   * Optional and NOT bound in production (wrangler.jsonc has no such service): when absent, Google is
   * reached with the global fetch exactly as before. The e2e test binds it to a local Google stub.
   */
  GOOGLE?: Fetcher;
}

function googleFetch(env: Env, url: string, init?: RequestInit): Promise<Response> {
  return env.GOOGLE ? env.GOOGLE.fetch(url, init) : fetch(url, init);
}

interface GoogleProps {
  userId: string;
  email: string;
  displayName: string;
  googleAccessToken: string;
  googleRefreshToken: string;
}

const ISSUER = 'https://unfaded-auth-server.theunfaded12.workers.dev';

const MCP_RESOURCE = 'https://unfaded-mcp-server.theunfaded12.workers.dev/mcp';

const GOOGLE_CALLBACK = `${ISSUER}/google/callback`;
const ALLOWED_EMAIL = 'theunfaded12@gmail.com';

const SCOPES = ['mcp:read', 'mcp:write', 'offline_access'];

const GOOGLE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
  // Comments API (commentThreads.list, comments.list, comments.insert) accepts only youtube.force-ssl.
  // Server-side MCP tools expose read + reply only; no delete/edit/moderation/caption operations.
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer: ISSUER,
  resources: [MCP_RESOURCE],
  scopesSupported: SCOPES,
  clientIdMetadataDocumentEnabled: true,
  clientRegistrationEndpoint: '/oauth/register',

  tokenExchangeCallback: async ({ grantType, props, env }) => {
    if (grantType !== 'refresh_token') return;

    const current = props as GoogleProps;

    if (!current.googleRefreshToken) {
      throw new OAuthError('invalid_grant', {
        description: 'Google authorization must be renewed.',
      });
    }

    let response: Response;

    try {
      response = await googleFetch(env, 'https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          refresh_token: current.googleRefreshToken,
          grant_type: 'refresh_token',
        }),
      });
    } catch {
      throw new OAuthError('temporarily_unavailable', {
        description: 'Google is temporarily unavailable.',
        statusCode: 503,
      });
    }

    const result = await response.json<{
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
      error?: string;
    }>();

    if (result.error === 'invalid_grant') {
      throw new OAuthError('invalid_grant', {
        description: 'Google access was revoked. Please sign in again.',
      });
    }

    if (!response.ok || !result.access_token) {
      throw new OAuthError('temporarily_unavailable', {
        description: 'Could not refresh Google access.',
        statusCode: 503,
      });
    }

    return {
      newProps: {
        ...current,
        googleAccessToken: result.access_token,
        googleRefreshToken: result.refresh_token ?? current.googleRefreshToken,
      },
      accessTokenTTL: result.expires_in ?? 3600,
    };
  },
});

function page(title: string, message: string, status = 400): Response {
  const safe = (value: string) =>
    value.replace(
      /[&<>"']/g,
      (c) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[c] ?? c
    );

  return new Response(
    `<!doctype html>
    <html lang="en">
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${safe(title)}</title>
    <body style="font-family:Arial,sans-serif;max-width:620px;margin:60px auto;padding:20px">
    <h2>${safe(title)}</h2>
    <p>${safe(message)}</p>
    </body></html>`,
    {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    }
  );
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));

  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer.getOAuthApi(env);

  if (request.method === 'GET') {
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);

    const scopes = details.scope.map((scope) => `<li>${scope}</li>`).join('');

    consent.headers.set('Content-Type', 'text/html; charset=utf-8');

    return new Response(
      `<!doctype html>
      <html lang="en">
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>UNFADED Authorization</title>
      <body style="font-family:Arial,sans-serif;max-width:620px;margin:50px auto;padding:24px">
        <h1>UNFADED</h1>
        <h2>Allow ${details.clientName}?</h2>
        <p>Access will be sent to <strong>${details.redirectHost}</strong>.</p>
        <p>Requested permissions:</p>
        <ul>${scopes}</ul>
        <p>Google account: ${ALLOWED_EMAIL}</p>
        <form method="POST">
          <input type="hidden" name="handle" value="${consent.handle}">
          <button name="decision" value="approve" style="padding:12px 22px">
            Continue with Google
          </button>
          <button name="decision" value="deny" style="padding:12px 22px">
            Deny
          </button>
        </form>
      </body></html>`,
      { headers: consent.headers }
    );
  }

  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  const form = await request.formData();
  const handle = String(form.get('handle') ?? '');

  if (!handle) {
    return page('Invalid request', 'Authorization handle is missing.');
  }

  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, {
      status: 302,
      headers: denied.headers,
    });
  }

  const approved = await oauth.approveConsent(request, handle);

  const verifier = crypto.randomUUID() + crypto.randomUUID();

  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier },
    headers: approved.headers,
  });

  const googleUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');

  googleUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  googleUrl.searchParams.set('redirect_uri', GOOGLE_CALLBACK);
  googleUrl.searchParams.set('response_type', 'code');
  googleUrl.searchParams.set('scope', GOOGLE_SCOPES.join(' '));
  googleUrl.searchParams.set('state', state);
  googleUrl.searchParams.set('code_challenge', await sha256(verifier));
  googleUrl.searchParams.set('code_challenge_method', 'S256');
  googleUrl.searchParams.set('access_type', 'offline');
  googleUrl.searchParams.set('prompt', 'consent');

  headers.set('Location', googleUrl.toString());

  return new Response(null, { status: 302, headers });
}

async function googleCallback(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer.getOAuthApi(env);

  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);

  const url = new URL(request.url);

  if (url.searchParams.has('error')) {
    headers.set('Location', authorizationErrorRedirect(original, 'access_denied'));

    return new Response(null, { status: 302, headers });
  }

  const code = url.searchParams.get('code');

  if (!code) {
    return page('Login failed', 'Google did not return an authorization code.');
  }

  const tokenResponse = await googleFetch(env, 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      code_verifier: data.verifier,
      grant_type: 'authorization_code',
      redirect_uri: GOOGLE_CALLBACK,
    }),
  });

  if (!tokenResponse.ok) {
    const errorDetails = await tokenResponse.text();
    return page('Google token error', `Google returned HTTP ${tokenResponse.status}: ${errorDetails}`);
  }

  const tokens = await tokenResponse.json<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  }>();

  if (!tokens.refresh_token) {
    return page(
      'Google refresh token missing',
      'Google did not provide a refresh token. Revoke the existing UNFADED app authorization in your Google Account and try again.'
    );
  }

  const userResponse = await googleFetch(env, 'https://openidconnect.googleapis.com/v1/userinfo', {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
    },
  });

  if (!userResponse.ok) {
    return page('Google login failed', 'Could not verify Google identity.');
  }

  const user = await userResponse.json<{
    sub: string;
    email: string;
    email_verified: boolean;
    name?: string;
  }>();

  if (!user.email_verified || user.email.toLowerCase() !== ALLOWED_EMAIL) {
    return page('Access denied', 'This Google account is not authorized to access UNFADED.', 403);
  }

  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: user.sub,
    metadata: {},
    scope: original.scope,
    props: {
      userId: user.sub,
      email: user.email,
      displayName: user.name ?? user.email,
      googleAccessToken: tokens.access_token,
      googleRefreshToken: tokens.refresh_token,
    } satisfies GoogleProps,
  });

  headers.set('Location', redirectTo);

  return new Response(null, { status: 302, headers });
}

export default class AuthServer extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const { pathname } = new URL(request.url);

    try {
      if (pathname === '/authorize') {
        return await authorize(request, this.env);
      }

      if (pathname === '/google/callback') {
        return await googleCallback(request, this.env);
      }

      return authorizationServer.fetch(request, this.env, this.ctx);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        if (error.redirectTo) {
          return Response.redirect(error.redirectTo, 302);
        }

        return new Response(error.description, { status: 400 });
      }

      return page('UNFADED authentication error', 'Authentication failed. Check Worker logs.', 500);
    }
  }

  validateToken(resource: string, token: string) {
    return authorizationServer.validateToken(resource, token, this.env);
  }
}
