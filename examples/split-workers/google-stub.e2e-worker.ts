// Local stand-in for Google's OAuth token and userinfo endpoints, used ONLY by e2e.test.ts through the
// auth server's optional GOOGLE service binding (never bound in production). It enforces what Google
// enforces for this flow: client credentials, the exact redirect URI, and PKCE (S256).
// Test codes have the form `<code_challenge>|<email>`, so PKCE is checked against the real challenge.
interface Env {
  EXPECTED_CLIENT_ID: string;
  EXPECTED_CLIENT_SECRET: string;
  EXPECTED_REDIRECT_URI: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function s256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      if (form.get('client_id') !== env.EXPECTED_CLIENT_ID || form.get('client_secret') !== env.EXPECTED_CLIENT_SECRET)
        return json({ error: 'invalid_client' }, 401);

      if (form.get('grant_type') === 'authorization_code') {
        const [challenge, email] = (form.get('code') ?? '').split('|');
        if (form.get('redirect_uri') !== env.EXPECTED_REDIRECT_URI)
          return json({ error: 'redirect_uri_mismatch' }, 400);
        if (!challenge || (await s256(form.get('code_verifier') ?? '')) !== challenge)
          return json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
        return json({ access_token: `ya29.${btoa(email)}`, refresh_token: `1//${btoa(email)}`, expires_in: 3599 });
      }

      if (form.get('grant_type') === 'refresh_token') {
        const rt = form.get('refresh_token') ?? '';
        if (!rt.startsWith('1//')) return json({ error: 'invalid_grant' }, 400);
        return json({ access_token: `ya29.refreshed.${rt.slice(3)}`, expires_in: 3599 });
      }
      return json({ error: 'unsupported_grant_type' }, 400);
    }

    if (url.hostname === 'openidconnect.googleapis.com' && url.pathname === '/v1/userinfo') {
      const token = (request.headers.get('Authorization') ?? '').replace(/^Bearer ya29\./, '');
      const email = atob(token);
      return json({ sub: `sub-${email}`, email, email_verified: true, name: 'E2E User' });
    }

    return json({ error: 'not_found' }, 404);
  },
};
