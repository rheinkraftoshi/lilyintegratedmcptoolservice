// OAuth 2.1 authorization server for the hub, so Claude's custom connector can sign in.
// Claude registers itself (Dynamic Client Registration), sends you to /authorize, we hand you to GitHub
// to sign in, check your GitHub username against an allowlist, then issue our own short-lived tokens.
// State (clients, codes, tokens) lives in a Workers KV namespace bound as OAUTH_KV.

export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}
type Env = Record<string, any>;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64url = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sha256 = (s: string) => crypto.subtle.digest("SHA-256", enc.encode(s));
const rand = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));

const ACCESS_TTL = 3600; // 1 hour
const REFRESH_TTL = 30 * 24 * 3600; // 30 days
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, mcp-protocol-version, mcp-session-id",
};

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS, ...extra },
  });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);
const page = (msg: string, status: number) =>
  new Response(`<!doctype html><meta charset="utf-8"><title>Sign-in</title><p>${msg}</p>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

export function oauthConfigured(env: Env): boolean {
  return Boolean(env.OAUTH_KV && env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET);
}

function redirectAllowed(uri: string, env: Env): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.origin === "https://claude.ai" && u.pathname === "/api/mcp/auth_callback") return true;
  // Claude Code uses loopback redirects; the code only ever reaches the signed-in person's own machine.
  if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
  const extra = String(env.ALLOWED_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return extra.includes(uri);
}

async function putJson(kv: KV, key: string, value: unknown, ttl: number) {
  await kv.put(key, JSON.stringify(value), { expirationTtl: Math.max(60, ttl) });
}
async function getJson<T>(kv: KV, key: string): Promise<T | null> {
  const v = await kv.get(key);
  return v ? (JSON.parse(v) as T) : null;
}

async function issueTokens(kv: KV, login: string, clientId: string) {
  const access = "lat_" + rand();
  const refresh = "lrt_" + rand();
  await putJson(kv, "at:" + hex(await sha256(access)), { login, clientId }, ACCESS_TTL);
  await putJson(kv, "rt:" + hex(await sha256(refresh)), { login, clientId }, REFRESH_TTL);
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
  };
}

/** Returns the signed-in login for a valid OAuth access token, else null. */
export async function verifyAccessToken(env: Env, authHeader: string | null): Promise<string | null> {
  const kv = env.OAUTH_KV as KV | undefined;
  if (!kv || !authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token.startsWith("lat_")) return null;
  const row = await getJson<{ login: string }>(kv, "at:" + hex(await sha256(token)));
  return row?.login ?? null;
}

export function unauthorizedHeaders(origin: string): Record<string, string> {
  return { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` };
}

async function readParams(req: Request): Promise<URLSearchParams> {
  const text = await req.text();
  if ((req.headers.get("content-type") ?? "").includes("json")) {
    try {
      const o = JSON.parse(text);
      return new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)]));
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(text);
}

/** Handles all OAuth endpoints. Returns null when the path isn't an OAuth path. */
export async function handleOAuth(req: Request, env: Env): Promise<Response | null> {
  const url = new URL(req.url);
  const origin = url.origin;
  const p = url.pathname;
  const isOauthPath =
    p.startsWith("/.well-known/oauth-") || p === "/register" || p === "/authorize" || p === "/callback" || p === "/token";
  if (!isOauthPath) return null;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!oauthConfigured(env)) return oauthError("server_error", "OAuth is not configured on this server", 503);
  const kv = env.OAUTH_KV as KV;

  // ----- discovery -----
  if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") {
    return json({ resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"] });
  }
  if (p === "/.well-known/oauth-authorization-server") {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }

  // ----- dynamic client registration -----
  if (p === "/register" && req.method === "POST") {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return oauthError("invalid_client_metadata", "Body must be JSON");
    }
    const uris: unknown = body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every((u) => typeof u === "string" && redirectAllowed(u, env))) {
      return oauthError("invalid_redirect_uri", "redirect_uris must be Claude's callback or a loopback address");
    }
    const client = {
      client_id: "c_" + rand(16),
      client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "client",
      redirect_uris: uris as string[],
    };
    await putJson(kv, "client:" + client.client_id, client, 30 * 24 * 3600);
    return json(
      { ...client, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
      201,
    );
  }

  // ----- authorize: validate, then send the person to GitHub to sign in -----
  if (p === "/authorize" && req.method === "GET") {
    const q = url.searchParams;
    const client = await getJson<{ client_id: string; redirect_uris: string[] }>(kv, "client:" + (q.get("client_id") ?? ""));
    const redirectUri = q.get("redirect_uri") ?? "";
    if (!client || !client.redirect_uris.includes(redirectUri)) return page("Unknown client or redirect URI.", 400);
    if (q.get("response_type") !== "code") return page("Unsupported response_type.", 400);
    if (!q.get("code_challenge") || q.get("code_challenge_method") !== "S256") return page("PKCE (S256) is required.", 400);

    const id = rand();
    await putJson(
      kv,
      "authreq:" + id,
      { clientId: client.client_id, redirectUri, codeChallenge: q.get("code_challenge"), state: q.get("state") ?? "" },
      600,
    );
    const gh = new URL("https://github.com/login/oauth/authorize");
    gh.searchParams.set("client_id", env.GITHUB_OAUTH_CLIENT_ID);
    gh.searchParams.set("redirect_uri", `${origin}/callback`);
    gh.searchParams.set("state", id);
    return new Response(null, {
      status: 302,
      headers: {
        location: gh.toString(),
        // binds the GitHub round trip to this browser
        "set-cookie": `lily_oauth=${id}; HttpOnly; Secure; SameSite=Lax; Path=/callback; Max-Age=600`,
        "cache-control": "no-store",
      },
    });
  }

  // ----- callback from GitHub: check who signed in, issue our authorization code -----
  if (p === "/callback" && req.method === "GET") {
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const cookie = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith("lily_oauth="))?.slice(11);
    if (!state || !code || cookie !== state) return page("Sign-in session mismatch. Start again from Claude.", 400);
    const authreq = await getJson<{ clientId: string; redirectUri: string; codeChallenge: string; state: string }>(kv, "authreq:" + state);
    if (!authreq) return page("Sign-in expired. Start again from Claude.", 400);
    await kv.delete("authreq:" + state);

    const tr = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "lily-mcp-hub" },
      body: JSON.stringify({
        client_id: env.GITHUB_OAUTH_CLIENT_ID,
        client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
        code,
        redirect_uri: `${origin}/callback`,
      }),
    });
    const tj: any = await tr.json().catch(() => ({}));
    if (!tj.access_token) return page("GitHub sign-in failed.", 400);
    const ur = await fetch("https://api.github.com/user", {
      headers: { authorization: `Bearer ${tj.access_token}`, accept: "application/vnd.github+json", "user-agent": "lily-mcp-hub" },
    });
    const login: string = ((await ur.json().catch(() => ({}))) as any)?.login ?? "";
    const allowed = String(env.ALLOWED_GITHUB_USERS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!login || !allowed.includes(login.toLowerCase())) return page("This GitHub account is not allowed.", 403);

    const ourCode = rand();
    await putJson(kv, "code:" + ourCode, { clientId: authreq.clientId, redirectUri: authreq.redirectUri, codeChallenge: authreq.codeChallenge, login }, 300);
    const back = new URL(authreq.redirectUri);
    back.searchParams.set("code", ourCode);
    if (authreq.state) back.searchParams.set("state", authreq.state);
    return new Response(null, {
      status: 302,
      headers: { location: back.toString(), "set-cookie": "lily_oauth=; HttpOnly; Secure; SameSite=Lax; Path=/callback; Max-Age=0", "cache-control": "no-store" },
    });
  }

  // ----- token -----
  if (p === "/token" && req.method === "POST") {
    const f = await readParams(req);
    const grant = f.get("grant_type");
    const clientId = f.get("client_id") ?? "";
    if (grant === "authorization_code") {
      const key = "code:" + (f.get("code") ?? "");
      const row = await getJson<{ clientId: string; redirectUri: string; codeChallenge: string; login: string }>(kv, key);
      if (!row) return oauthError("invalid_grant", "Unknown or expired code");
      await kv.delete(key); // single use
      if (row.clientId !== clientId || row.redirectUri !== f.get("redirect_uri")) return oauthError("invalid_grant", "client_id or redirect_uri mismatch");
      const verifier = f.get("code_verifier") ?? "";
      if (!verifier || b64url(await sha256(verifier)) !== row.codeChallenge) return oauthError("invalid_grant", "PKCE verification failed");
      return json(await issueTokens(kv, row.login, clientId));
    }
    if (grant === "refresh_token") {
      const key = "rt:" + hex(await sha256(f.get("refresh_token") ?? ""));
      const row = await getJson<{ login: string; clientId: string }>(kv, key);
      if (!row || row.clientId !== clientId) return oauthError("invalid_grant", "Invalid refresh token");
      await kv.delete(key); // rotate
      return json(await issueTokens(kv, row.login, clientId));
    }
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
  }

  return json({ error: "not_found" }, 404);
}
