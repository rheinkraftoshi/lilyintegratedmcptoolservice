// Cloudflare Worker version of the hub. Remote (URL) servers only: Workers have no stdio,
// no filesystem and no Node http server. Dependency-free: plain JSON-RPC over fetch.
//
// Endpoint: POST /mcp with "Authorization: Bearer <MCP_HUB_TOKEN>". GET /health is open.
import { makeBuiltinServers, type ServerConfig } from "./builtin.js";
import { handleOAuth, oauthConfigured, unauthorizedHeaders, verifyAccessToken } from "./oauth.js";
import { callGithubTool, githubConfigured, githubTools } from "./github.js";
import { callMonitorTool, monitorTools, pingAll } from "./monitor.js";

type Env = Record<string, any>;
type Remote = { url: string; headers?: Record<string, string>; description?: string; healthUrl?: string };
type Tool = { name: string; description?: string; inputSchema?: unknown; [k: string]: unknown };

const SEP = "__";
const NAME_RE = /^[A-Za-z0-9-]+$/;
const PROTOCOL = "2025-03-26";
const OK_TTL_MS = 300_000;
const ERR_TTL_MS = 30_000;

// ---------- registry ----------
function buildRegistry(env: Env): { servers: Record<string, Remote>; skipped: Record<string, string> } {
  let extra: Record<string, ServerConfig> = {};
  try {
    if (env.MCP_HUB_SERVERS) extra = JSON.parse(env.MCP_HUB_SERVERS);
  } catch {
    // invalid JSON in MCP_HUB_SERVERS: ignore it
  }
  const all = { ...makeBuiltinServers(env), ...extra };
  const servers: Record<string, Remote> = {};
  const skipped: Record<string, string> = {};
  for (const [name, cfg] of Object.entries(all)) {
    if (cfg.disabled) continue;
    if (!NAME_RE.test(name)) skipped[name] = "name must be letters, digits and '-'";
    else if (!("url" in cfg)) skipped[name] = "local command servers are not supported on Workers";
    else servers[name] = { url: cfg.url, headers: cfg.headers, description: cfg.description, healthUrl: cfg.healthUrl };
  }
  return { servers, skipped };
}

// ---------- downstream JSON-RPC over fetch ----------
type Ctx = { sid?: string; ver?: string };

async function post(cfg: Remote, body: Record<string, unknown>, ctx: Ctx, timeoutMs: number): Promise<any> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(cfg.headers ?? {}),
  };
  if (ctx.sid) headers["mcp-session-id"] = ctx.sid;
  if (ctx.ver) headers["mcp-protocol-version"] = ctx.ver;
  const res = await fetch(cfg.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const sid = res.headers.get("mcp-session-id");
  if (sid) ctx.sid = sid;
  if (!res.ok) {
    const t = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    throw new Error(`HTTP ${res.status}${t ? `: ${t}` : ""}`);
  }
  if (body.id === undefined) {
    await res.body?.cancel().catch(() => {}); // notification: no response needed
    return null;
  }
  const raw = await res.text();
  let msg: any;
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    for (const block of raw.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const m = JSON.parse(data);
        if (m.id === body.id) {
          msg = m;
          break;
        }
      } catch {
        // skip non-JSON events
      }
    }
  } else {
    msg = JSON.parse(raw);
  }
  if (!msg) throw new Error("No response from server");
  if (msg.error) throw new Error(msg.error.message ?? JSON.stringify(msg.error));
  return msg.result;
}

async function openSession(cfg: Remote, timeoutMs: number) {
  const ctx: Ctx = {};
  let id = 1;
  const init = await post(
    cfg,
    {
      jsonrpc: "2.0",
      id: id++,
      method: "initialize",
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "lily-mcp-hub", version: "1.0.0" } },
    },
    ctx,
    timeoutMs,
  );
  ctx.ver = init?.protocolVersion ?? PROTOCOL;
  await post(cfg, { jsonrpc: "2.0", method: "notifications/initialized" }, ctx, timeoutMs).catch(() => {});
  return (method: string, params?: unknown) => post(cfg, { jsonrpc: "2.0", id: id++, method, params }, ctx, timeoutMs);
}

// ---------- tool cache (per isolate) ----------
const toolCache = new Map<string, { at: number; tools: Tool[]; error?: string }>();

async function getTools(name: string, cfg: Remote, timeoutMs: number, force = false) {
  const key = `${name}|${cfg.url}`;
  const hit = toolCache.get(key);
  if (!force && hit && Date.now() - hit.at < (hit.error ? ERR_TTL_MS : OK_TTL_MS)) return hit;
  let entry: { at: number; tools: Tool[]; error?: string };
  try {
    const call = await openSession(cfg, timeoutMs);
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await call("tools/list", cursor ? { cursor } : {});
      tools.push(...(page?.tools ?? []));
      cursor = page?.nextCursor;
    } while (cursor);
    entry = { at: Date.now(), tools };
  } catch (e) {
    entry = { at: Date.now(), tools: [], error: e instanceof Error ? e.message : String(e) };
  }
  toolCache.set(key, entry);
  return entry;
}

// ---------- hub tools ----------
const metaTools: Tool[] = [
  {
    name: "hub_list_servers",
    description: "List all MCP servers attached to this hub with status and tool count.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "hub_list_tools",
    description: "List the tools of attached MCP servers. Optionally filter by server name or a search keyword.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Only this server" },
        search: { type: "string", description: "Keyword in tool name/description" },
        refresh: { type: "boolean", description: "Re-fetch tools from the servers first" },
      },
    },
  },
  {
    name: "hub_call_tool",
    description: "Call a tool on an attached MCP server.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object", additionalProperties: true },
      },
      required: ["server", "tool"],
    },
  },
  {
    name: "hub_reconnect",
    description: "Drop the cached tool list of one server (or all) and fetch it again.",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
];

const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], isError });
const json = (v: unknown) => text(JSON.stringify(v, null, 2));

async function callHubTool(name: string, args: Record<string, any>, env: Env): Promise<any> {
  const { servers, skipped } = buildRegistry(env);
  const timeoutMs = Number(env.MCP_HUB_TIMEOUT_MS ?? 55_000); // Render cold starts are slow

  const callDownstream = async (server: string, tool: string, a: unknown) => {
    const cfg = servers[server];
    if (!cfg) return text(`Unknown server "${server}"`, true);
    try {
      const call = await openSession(cfg, timeoutMs);
      return await call("tools/call", { name: tool, arguments: a ?? {} });
    } catch (e) {
      return text(`Server "${server}" failed: ${e instanceof Error ? e.message : String(e)}`, true);
    }
  };

  switch (name) {
    case "hub_list_servers": {
      const rows = await Promise.all(
        Object.entries(servers).map(async ([n, cfg]) => {
          const t = await getTools(n, cfg, timeoutMs);
          return {
            server: n,
            description: cfg.description,
            status: t.error ? "error" : "connected",
            error: t.error,
            toolCount: t.tools.length,
          };
        }),
      );
      for (const [n, why] of Object.entries(skipped)) rows.push({ server: n, description: undefined, status: "skipped", error: why, toolCount: 0 });
      return json(rows);
    }
    case "hub_list_tools": {
      const q = typeof args.search === "string" ? args.search.toLowerCase() : undefined;
      const rows = await Promise.all(
        Object.entries(servers)
          .filter(([n]) => !args.server || n === args.server)
          .map(async ([n, cfg]) => {
            const t = await getTools(n, cfg, timeoutMs, Boolean(args.refresh));
            return {
              server: n,
              error: t.error,
              tools: t.tools
                .filter((x) => !q || x.name.toLowerCase().includes(q) || (x.description ?? "").toLowerCase().includes(q))
                .map((x) => ({ name: x.name, proxyName: `${n}${SEP}${x.name}`, description: x.description, inputSchema: x.inputSchema })),
            };
          }),
      );
      return json(rows);
    }
    case "hub_call_tool":
      return await callDownstream(String(args.server), String(args.tool), args.arguments);
    case "hub_reconnect": {
      const names = args.name ? [String(args.name)] : Object.keys(servers);
      if (args.name && !servers[args.name]) return text(`Unknown server "${args.name}"`, true);
      const rows = await Promise.all(
        names.map(async (n) => {
          const t = await getTools(n, servers[n]!, timeoutMs, true);
          return { server: n, status: t.error ? "error" : "connected", error: t.error, toolCount: t.tools.length };
        }),
      );
      return json(rows);
    }
    case "hub_health":
    case "hub_logs":
    case "hub_ping_now":
      try {
        return json(await callMonitorTool(env, servers, name, args));
      } catch (e) {
        return text(e instanceof Error ? e.message : String(e), true);
      }
    default: {
      if (name.startsWith("github_")) {
        try {
          return json(await callGithubTool(env, name, args));
        } catch (e) {
          return text(e instanceof Error ? e.message : String(e), true);
        }
      }
      const i = name.indexOf(SEP);
      if (i > 0) return await callDownstream(name.slice(0, i), name.slice(i + SEP.length), args);
      return text(`Unknown tool "${name}"`, true);
    }
  }
}

// ---------- JSON-RPC front door ----------
async function handle(m: any, env: Env): Promise<any | null> {
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
    return { jsonrpc: "2.0", id: m?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" } };
  }
  if (m.id === undefined) return null; // notification
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });

  try {
    switch (m.method) {
      case "initialize":
        return ok({
          protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: "lily-integrated-mcp-tool-service", version: "1.0.0" },
        });
      case "ping":
        return ok({});
      case "tools/list": {
        const { servers } = buildRegistry(env);
        const timeoutMs = Number(env.MCP_HUB_TIMEOUT_MS ?? 55_000);
        let proxied: Tool[] = [];
        if (env.MCP_HUB_PROXY_TOOLS !== "false") {
          const lists = await Promise.all(Object.entries(servers).map(async ([n, cfg]) => [n, await getTools(n, cfg, timeoutMs)] as const));
          proxied = lists.flatMap(([n, t]) =>
            t.tools.map((x) => ({ ...x, name: `${n}${SEP}${x.name}`, description: `[${n}] ${x.description ?? ""}`.trim() })),
          );
        }
        return ok({ tools: [...metaTools, ...monitorTools, ...(githubConfigured(env) ? githubTools : []), ...proxied] });
      }
      case "tools/call": {
        const name = typeof m.params?.name === "string" ? m.params.name : "";
        if (!name) return fail(-32602, "Missing params.name for tools/call");
        return ok(await callHubTool(name, (m.params?.arguments ?? {}) as Record<string, any>, env));
      }
      default:
        return fail(-32601, `Method "${m.method}" not found`);
    }
  } catch (e) {
    return fail(-32603, e instanceof Error ? e.message : "Internal error");
  }
}

async function tokenOk(header: string | null, expected: string): Promise<boolean> {
  if (!header?.startsWith("Bearer ")) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(header.slice(7).trim())),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const rpcError = (code: number, message: string, status: number, headers: Record<string, string> = {}) =>
  reply({ jsonrpc: "2.0", id: null, error: { code, message } }, status, headers);

export default {
  // Cron Trigger (wrangler.jsonc): ping every attached server's health endpoint and log the results.
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    if (env.MCP_HUB_PING_ENABLED === "false") return;
    ctx.waitUntil(pingAll(env, buildRegistry(env).servers, "cron"));
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");

    const oauth = await handleOAuth(req, env); // /.well-known/*, /register, /authorize, /callback, /token
    if (oauth) return oauth;

    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });

    if (!env.MCP_HUB_TOKEN && !oauthConfigured(env)) {
      return rpcError(-32001, "Hub is sealed: set MCP_HUB_TOKEN and/or configure OAuth", 503);
    }
    // Accept the static token (scripts, tests) or an OAuth access token issued after GitHub sign-in (Claude).
    const authz = req.headers.get("authorization");
    const staticOk = env.MCP_HUB_TOKEN ? await tokenOk(authz, env.MCP_HUB_TOKEN) : false;
    if (!staticOk && !(await verifyAccessToken(env, authz))) {
      return rpcError(-32001, "Unauthorized", 401, oauthConfigured(env) ? unauthorizedHeaders(url.origin) : {});
    }
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return rpcError(-32700, "Parse error", 400);
    }
    const msgs = Array.isArray(body) ? body : [body];
    const out = (await Promise.all(msgs.map((m) => handle(m, env)))).filter((r) => r !== null);
    if (!out.length) return new Response(null, { status: 202 });
    return reply(Array.isArray(body) ? out : out[0]);
  },
};
