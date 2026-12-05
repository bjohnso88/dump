// Login for the Claude connector (worker/mcp.js): a minimal OAuth 2.1 server with dynamic client
// registration and PKCE, the flow claude.ai uses for custom connectors. Single user: "logging in"
// means typing the Dump key (AUTH_TOKEN) once on the /authorize page.

const ACCESS_TTL = 24 * 3600 * 1000;       // 1 day
const REFRESH_TTL = 90 * 24 * 3600 * 1000; // 90 days, rotated on every use
const CODE_TTL = 5 * 60 * 1000;

const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = async (s) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

export function sameSecret(got, want) {
  if (!want || !got || got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}
// Fingerprint of the current AUTH_TOKEN, so rotating it revokes every connector token.
const keyFp = async (env) => (env.AUTH_TOKEN ? (await sha256('dump-key:' + env.AUTH_TOKEN)).slice(0, 16) : '');

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-expose-headers': 'www-authenticate, mcp-session-id',
};
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS, ...extra } });
const oauthError = (error, description, status = 400) => json({ error, error_description: description }, status);

export const resourceMetadataUrl = (url) => `${url.origin}/.well-known/oauth-protected-resource`;

// The 401 that starts the login flow in Claude.
export const unauthorized = (url) => json({ error: 'unauthorized' }, 401, {
  'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl(url)}"`,
});

// Bearer token on /mcp -> true if it is a live access token issued under the current AUTH_TOKEN.
export async function checkAccess(req, env) {
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok || !env.AUTH_TOKEN) return false;
  const row = await env.DB.prepare("SELECT key_fp, expires_at FROM oauth_tokens WHERE hash = ? AND kind = 'access'")
    .bind(await sha256(tok)).first();
  return !!row && row.expires_at > Date.now() && row.key_fp === (await keyFp(env));
}

async function issueTokens(env, clientId, fp) {
  const now = Date.now();
  const access = randomToken(), refresh = randomToken();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(now),
    env.DB.prepare("INSERT INTO oauth_tokens (hash, kind, client_id, key_fp, expires_at) VALUES (?, 'access', ?, ?, ?)")
      .bind(await sha256(access), clientId, fp, now + ACCESS_TTL),
    env.DB.prepare("INSERT INTO oauth_tokens (hash, kind, client_id, key_fp, expires_at) VALUES (?, 'refresh', ?, ?, ?)")
      .bind(await sha256(refresh), clientId, fp, now + REFRESH_TTL),
  ]);
  return json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh });
}

const getClient = async (env, id) => {
  const row = id && await env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ?').bind(id).first();
  return row && { ...row, redirect_uris: JSON.parse(row.redirect_uris) };
};

// https anywhere, or http only on localhost (Claude Code / Desktop callbacks).
function okRedirect(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname));
  } catch { return false; }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function loginPage(params, client, error) {
  const host = new URL(params.redirect_uri).host;
  const hidden = Object.entries(params).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Dump</title><style>
body{font:16px/1.45 -apple-system,system-ui,sans-serif;background:#faf9f6;color:#222;display:flex;justify-content:center;padding:12vh 20px}
main{max-width:360px;width:100%}h1{font-size:22px;margin:0 0 8px}p{color:#555;margin:0 0 18px}
input[type=password]{width:100%;box-sizing:border-box;font-size:16px;padding:12px;border:1px solid #ccc;border-radius:10px}
button{margin-top:12px;width:100%;font-size:16px;padding:12px;border:0;border-radius:10px;background:#222;color:#fff}
.err{color:#b00020}.small{font-size:13px;color:#888;margin-top:18px}</style></head><body><main>
<h1>Connect Dump</h1>
<p><b>${esc(client.name || 'An app')}</b> wants to read and change your Dump list. Type your Dump key to allow it.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/authorize">${hidden}
<input type="password" name="key" placeholder="Dump key" autocomplete="current-password" autofocus required>
<button>Allow</button></form>
<p class="small">You'll be sent back to ${esc(host)}. Changing your Dump key later signs this connection out.</p>
</main></body></html>`, { status: error ? 401 : 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
}

const AUTH_PARAMS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];

// Returns a Response for OAuth paths, or null for anything else.
export async function handleOAuth(req, env, url) {
  const p = url.pathname;
  const m = req.method;
  const isOAuthPath = p.startsWith('/.well-known/oauth-') || ['/register', '/authorize', '/token'].includes(p);
  if (!isOAuthPath) return null;
  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  // RFC 9728 (also served at the path-suffixed form some clients ask for).
  if (p.startsWith('/.well-known/oauth-protected-resource')) {
    return json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin], bearer_methods_supported: ['header'], resource_name: 'Dump' });
  }
  // RFC 8414
  if (p.startsWith('/.well-known/oauth-authorization-server') || p.startsWith('/.well-known/openid-configuration')) {
    return json({
      issuer: url.origin,
      authorization_endpoint: `${url.origin}/authorize`,
      token_endpoint: `${url.origin}/token`,
      registration_endpoint: `${url.origin}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['dump'],
    });
  }

  // RFC 7591 dynamic client registration. Public clients only (PKCE, no secret).
  if (p === '/register' && m === 'POST') {
    const body = await req.json().catch(() => ({}));
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String).slice(0, 10) : [];
    if (!uris.length || !uris.every(okRedirect)) return oauthError('invalid_redirect_uri', 'redirect_uris must be https (or http on localhost)');
    const id = randomToken();
    const name = String(body.client_name || '').slice(0, 80);
    await env.DB.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, name, JSON.stringify(uris), Date.now()).run();
    return json({
      client_id: id, client_name: name, redirect_uris: uris, client_id_issued_at: Math.floor(Date.now() / 1000),
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    }, 201);
  }

  if (p === '/authorize' && (m === 'GET' || m === 'POST')) {
    const form = m === 'POST' ? Object.fromEntries(await req.formData()) : Object.fromEntries(url.searchParams);
    const params = Object.fromEntries(AUTH_PARAMS.filter((k) => form[k] != null).map((k) => [k, String(form[k])]));
    const client = await getClient(env, params.client_id);
    // Never redirect to an address that wasn't registered for this client.
    if (!client || !client.redirect_uris.includes(params.redirect_uri)) {
      return new Response('Unknown app or redirect address. Remove the connector in Claude and add it again.', { status: 400 });
    }
    const back = (q) => {
      const to = new URL(params.redirect_uri);
      for (const [k, v] of Object.entries(q)) to.searchParams.set(k, v);
      if (params.state) to.searchParams.set('state', params.state);
      return Response.redirect(to.toString(), 302);
    };
    if (params.response_type !== 'code') return back({ error: 'unsupported_response_type' });
    if (!params.code_challenge || params.code_challenge_method !== 'S256') {
      return back({ error: 'invalid_request', error_description: 'PKCE S256 is required' });
    }
    if (m === 'GET') return loginPage(params, client);

    if (!sameSecret(String(form.key || ''), env.AUTH_TOKEN || '')) return loginPage(params, client, "That isn't your Dump key.");
    const code = randomToken();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(Date.now()),
      env.DB.prepare('INSERT INTO oauth_codes (hash, client_id, redirect_uri, challenge, key_fp, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(await sha256(code), client.id, params.redirect_uri, params.code_challenge, await keyFp(env), Date.now() + CODE_TTL),
    ]);
    return back({ code });
  }

  if (p === '/token' && m === 'POST') {
    const ct = req.headers.get('content-type') || '';
    const f = ct.includes('json') ? await req.json().catch(() => ({}))
      : Object.fromEntries(await req.formData().catch(() => new FormData()));
    const fp = await keyFp(env);
    if (!fp) return oauthError('invalid_grant', 'Dump has no key set');

    if (f.grant_type === 'authorization_code') {
      const hash = await sha256(String(f.code || ''));
      const row = await env.DB.prepare('SELECT * FROM oauth_codes WHERE hash = ?').bind(hash).first();
      // One use only, whatever happens next.
      if (row) await env.DB.prepare('DELETE FROM oauth_codes WHERE hash = ?').bind(hash).run();
      if (!row || row.expires_at < Date.now()) return oauthError('invalid_grant', 'code expired or already used');
      if (f.client_id && f.client_id !== row.client_id) return oauthError('invalid_grant', 'wrong client');
      if (f.redirect_uri && f.redirect_uri !== row.redirect_uri) return oauthError('invalid_grant', 'wrong redirect_uri');
      if (!f.code_verifier || (await sha256(String(f.code_verifier))) !== row.challenge) return oauthError('invalid_grant', 'PKCE check failed');
      if (row.key_fp !== fp) return oauthError('invalid_grant', 'Dump key changed');
      return issueTokens(env, row.client_id, fp);
    }

    if (f.grant_type === 'refresh_token') {
      const hash = await sha256(String(f.refresh_token || ''));
      const row = await env.DB.prepare("SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'").bind(hash).first();
      if (!row || row.expires_at < Date.now() || row.key_fp !== fp) return oauthError('invalid_grant', 'refresh token is no longer valid');
      if (f.client_id && f.client_id !== row.client_id) return oauthError('invalid_grant', 'wrong client');
      await env.DB.prepare('DELETE FROM oauth_tokens WHERE hash = ?').bind(hash).run(); // rotate
      return issueTokens(env, row.client_id, fp);
    }
    return oauthError('unsupported_grant_type', 'use authorization_code or refresh_token');
  }

  return json({ error: 'not found' }, 404);
}
