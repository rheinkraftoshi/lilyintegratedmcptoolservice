// Health pings and logs for the Cloudflare Worker hub.
//
// A Cron Trigger (wrangler.jsonc, every 7 minutes) calls pingAll(): every attached server gets a GET on its
// health endpoint. Each result is (1) written as a JSON line with console.log, which shows up in Cloudflare
// Workers Logs, and (2) saved in Workers KV so hub_health / hub_logs can answer without leaving Claude.
//
// KV layout: one key per run, "ping:<inverted timestamp>", so a plain list() returns the NEWEST runs first.
// The key's metadata carries a compact copy of the run, so reading history needs one list() call and no get()s.
// One KV write per run (about 206 a day), kept for MCP_HUB_LOG_RETENTION_DAYS (default 7).

type Env = Record<string, any>;

interface MonitorKV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number; metadata?: unknown }): Promise<void>;
  list(opts: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    keys: { name: string; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export type PingServer = { url: string; headers?: Record<string, string>; healthUrl?: string };
export type State = "up" | "reachable" | "down";
export interface PingResult {
  server: string;
  healthUrl: string;
  state: State; // up = 2xx/3xx, reachable = 4xx (alive, no/locked health route), down = 5xx, timeout or network error
  status?: number;
  ms: number;
  attempts: number;
  error?: string;
}
export interface PingEntry {
  t: string;
  trigger: string;
  results: Omit<PingResult, "healthUrl">[];
}

const PREFIX = "ping:";
const MAX_TS = 9_999_999_999_999;
const STALE_AFTER_MIN = 20; // cron should fire every 7 minutes

const kvOf = (env: Env): MonitorKV | null => (env.OAUTH_KV && typeof env.OAUTH_KV.list === "function" ? env.OAUTH_KV : null);
const keyFor = (ms: number) => PREFIX + String(MAX_TS - ms).padStart(13, "0");

/** The health URL for a server: its healthUrl, else env HEALTH_URL_<NAME>, else <origin>/health. */
export function healthUrlFor(env: Env, name: string, cfg: PingServer): string {
  const envKey = "HEALTH_URL_" + name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return cfg.healthUrl || env[envKey] || new URL("/health", cfg.url).toString();
}

// ---------- key tracking: detect keys that vanish after a deploy ----------
// Only key NAMES are ever stored or logged, never values.
const EXPECTED_KEYS = ["MCP_HUB_TOKEN", "LILY_PUPPETEER_KEY", "LILY_DATABASE_ROUTER_KEY", "GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET", "ALLOWED_GITHUB_USERS"];
const KEY_NAME = /^(MCP_HUB_TOKEN|LILY_[A-Z0-9_]+_KEY|GITHUB_OAUTH_CLIENT_(ID|SECRET)|GITHUB_PAT(_[A-Z0-9_]+)?|ALLOWED_GITHUB_USERS)$/;

export function configStatus(env: Env): { present: string[]; missing: string[] } {
  const present = Object.keys(env)
    .filter((k) => KEY_NAME.test(k) && typeof env[k] === "string" && env[k].trim() !== "")
    .sort();
  const missing = EXPECTED_KEYS.filter((k) => !present.includes(k));
  if (!present.some((k) => k.startsWith("GITHUB_PAT"))) missing.push("GITHUB_PAT_<OWNER>");
  return { present, missing };
}

async function trackConfig(kv: MonitorKV, env: Env): Promise<void> {
  const { present, missing } = configStatus(env);
  if (missing.length) console.warn(JSON.stringify({ event: "mcp_config_missing", missing }));
  const prevRaw = await kv.get("config:names");
  const prev = prevRaw ? (JSON.parse(prevRaw) as { t: string; names: string[] }) : null;
  if (prev && JSON.stringify(prev.names) === JSON.stringify(present)) return; // unchanged: no write
  const now = new Date().toISOString();
  const lost = prev ? prev.names.filter((n) => !present.includes(n)) : [];
  const gained = prev ? present.filter((n) => !prev.names.includes(n)) : [];
  if (lost.length) {
    console.error(JSON.stringify({ event: "mcp_config_lost", lost, last_seen: prev!.t }));
    await kv.put("config:lost", JSON.stringify({ t: now, lost, last_seen: prev!.t }));
  }
  if (gained.length) console.log(JSON.stringify({ event: "mcp_config_added", gained }));
  await kv.put("config:names", JSON.stringify({ t: now, names: present }));
}

async function pingOne(env: Env, name: string, cfg: PingServer): Promise<PingResult> {
  const target = healthUrlFor(env, name, cfg);
  const timeout = Number(env.MCP_HUB_PING_TIMEOUT_MS ?? 60_000); // sleeping Render servers can take ~50s to wake
  const retryMs = Number(env.MCP_HUB_PING_RETRY_MS ?? 3_000);
  // Only send the server's key to its own host.
  const sameOrigin = new URL(target).origin === new URL(cfg.url).origin;
  let last!: PingResult;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now();
    try {
      const res = await fetch(target, {
        method: "GET",
        redirect: "manual",
        headers: { "user-agent": "lily-mcp-hub-monitor", accept: "*/*", ...(sameOrigin ? (cfg.headers ?? {}) : {}) },
        signal: AbortSignal.timeout(timeout),
      });
      await res.body?.cancel().catch(() => {});
      const state: State = res.status < 400 ? "up" : res.status < 500 ? "reachable" : "down";
      last = { server: name, healthUrl: target, state, status: res.status, ms: Date.now() - t0, attempts: attempt, ...(state === "down" ? { error: `HTTP ${res.status}` } : {}) };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      last = { server: name, healthUrl: target, state: "down", ms: Date.now() - t0, attempts: attempt, error: msg.slice(0, 120) };
    }
    if (last.state !== "down") break;
    if (attempt === 1) await new Promise((r) => setTimeout(r, retryMs));
  }
  return last;
}

const CODE: Record<State, string> = { up: "u", reachable: "r", down: "d" };
const STATE: Record<string, State> = { u: "up", r: "reachable", d: "down" };

function toMeta(entry: PingEntry): unknown {
  const full = { t: entry.t, tr: entry.trigger, r: entry.results.map((r) => [r.server, CODE[r.state], r.status ?? 0, r.ms, r.attempts, (r.error ?? "").slice(0, 50)]) };
  if (JSON.stringify(full).length <= 1000) return full;
  // KV metadata is limited to 1024 bytes: drop error texts when many servers are attached
  return { ...full, r: full.r.map((x) => [x[0], x[1], x[2], x[3], x[4], ""]) };
}
function fromMeta(m: any): PingEntry | null {
  if (!m || typeof m.t !== "string" || !Array.isArray(m.r)) return null;
  return {
    t: m.t,
    trigger: m.tr === "m" || m.tr === "manual" ? "manual" : "cron",
    results: m.r.map((x: any[]) => ({ server: x[0], state: STATE[x[1]] ?? "down", status: x[2] || undefined, ms: x[3], attempts: x[4], error: x[5] || undefined })),
  };
}

/** Newest-first history, from one or a few list() calls. */
async function readHistory(kv: MonitorKV, max: number): Promise<PingEntry[]> {
  const out: PingEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: PREFIX, limit: Math.min(1000, max - out.length), cursor });
    for (const k of page.keys) {
      const e = fromMeta(k.metadata);
      if (e) out.push(e);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && out.length < max);
  return out;
}

/** Ping every server now, log the results and save them. */
export async function pingAll(env: Env, servers: Record<string, PingServer>, trigger: "cron" | "manual"): Promise<PingEntry> {
  const kv = kvOf(env);
  const results = await Promise.all(Object.entries(servers).map(([n, c]) => pingOne(env, n, c)));
  const entry: PingEntry = { t: new Date().toISOString(), trigger, results: results.map(({ healthUrl: _h, ...r }) => r) };

  let previous: PingEntry | undefined;
  if (kv) previous = (await readHistory(kv, 1).catch(() => []))[0];

  for (const r of results) {
    const line = JSON.stringify({ event: "mcp_ping", trigger, ...r });
    if (r.state === "down") console.error(line);
    else console.log(line);
    const before = previous?.results.find((x) => x.server === r.server)?.state;
    if (before && before !== r.state) {
      console.warn(JSON.stringify({ event: "mcp_state_change", server: r.server, from: before, to: r.state, error: r.error }));
    }
  }

  if (kv) {
    const days = Number(env.MCP_HUB_LOG_RETENTION_DAYS ?? 7);
    await kv
      .put(keyFor(Date.now()), JSON.stringify({ ...entry, results }), { expirationTtl: Math.max(60, days * 86_400), metadata: toMeta(entry) })
      .catch((e) => console.error(JSON.stringify({ event: "mcp_log_write_failed", error: String(e) })));
    await trackConfig(kv, env).catch((e) => console.error(JSON.stringify({ event: "mcp_config_track_failed", error: String(e) })));
  }
  return entry;
}

export async function getHealth(env: Env, servers: Record<string, PingServer>, hours = 24) {
  const kv = kvOf(env);
  if (!kv) throw new Error("History needs the OAUTH_KV namespace (wrangler.jsonc binds it automatically on deploy)");
  const history = await readHistory(kv, 1000);
  const cfg = configStatus(env);
  const lostRaw = await kv.get("config:lost").catch(() => null);
  const lostRec = lostRaw ? (JSON.parse(lostRaw) as { t: string; lost: string[]; last_seen: string }) : null;
  const cutoff = Date.now() - Math.max(1, hours) * 3_600_000;
  const window = history.filter((e) => Date.parse(e.t) >= cutoff);
  const newest = history[0];
  const ageMin = newest ? Math.round((Date.now() - Date.parse(newest.t)) / 60_000) : null;

  const rows = Object.keys(servers).map((name) => {
    const series = window.map((e) => e.results.find((r) => r.server === name)).filter((r): r is NonNullable<typeof r> => Boolean(r));
    const times = window.filter((e) => e.results.some((r) => r.server === name));
    const current = history.find((e) => e.results.some((r) => r.server === name))?.results.find((r) => r.server === name);
    let consecutiveFailures = 0;
    for (const e of history) {
      const r = e.results.find((x) => x.server === name);
      if (!r) continue;
      if (r.state !== "down") break;
      consecutiveFailures++;
    }
    const lastOkIdx = window.findIndex((e) => e.results.some((r) => r.server === name && r.state !== "down"));
    const alive = series.filter((r) => r.state !== "down");
    return {
      server: name,
      state: current?.state ?? "no data",
      status: current?.status,
      last_error: current?.error,
      consecutive_failures: consecutiveFailures,
      last_ok: lastOkIdx >= 0 ? window[lastOkIdx]!.t : null,
      uptime_pct: series.length ? Math.round((alive.length / series.length) * 1000) / 10 : null,
      avg_ms: alive.length ? Math.round(alive.reduce((s, r) => s + r.ms, 0) / alive.length) : null,
      checks: times.length,
    };
  });
  return {
    window_hours: hours,
    last_run: newest?.t ?? null,
    minutes_since_last_run: ageMin,
    stale: ageMin === null ? true : ageMin > STALE_AFTER_MIN,
    config: {
      keys_present: cfg.present,
      keys_missing: cfg.missing,
      // set when a key that used to exist disappeared (typically right after a deploy)
      last_lost: lostRec ? { ...lostRec, restored: lostRec.lost.every((n) => cfg.present.includes(n)) } : null,
    },
    stale_hint: ageMin === null || ageMin > STALE_AFTER_MIN ? "No recent ping: check that the Cron Trigger is deployed (wrangler.jsonc triggers.crons) or call hub_ping_now." : undefined,
    servers: rows,
  };
}

export async function getLogs(env: Env, args: Record<string, any>) {
  const kv = kvOf(env);
  if (!kv) throw new Error("History needs the OAUTH_KV namespace");
  const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 200);
  const hours = Number(args.hours) || 0;
  const history = await readHistory(kv, 1000);
  const rows: Record<string, unknown>[] = [];
  for (const e of history) {
    if (hours && Date.parse(e.t) < Date.now() - hours * 3_600_000) break;
    for (const r of e.results) {
      if (args.server && r.server !== args.server) continue;
      if (args.state && r.state !== args.state) continue;
      rows.push({ t: e.t, trigger: e.trigger, server: r.server, state: r.state, status: r.status, ms: r.ms, attempts: r.attempts, error: r.error });
      if (rows.length >= limit) return rows;
    }
  }
  return rows;
}

export const monitorTools = [
  {
    name: "hub_health",
    description: "Health of every attached MCP server from the 7-minute pings: current state, uptime %, average latency, consecutive failures, last good time. Also lists which key NAMES are set or missing and whether any key was lost after a deploy. Flags `stale` when pings have stopped.",
    inputSchema: { type: "object", properties: { hours: { type: "integer", description: "Window for uptime/latency (default 24)" } } },
  },
  {
    name: "hub_logs",
    description: "Ping log lines, newest first. Filter by server, state (up, reachable, down) or hours back. Use state=down to see only failures.",
    inputSchema: {
      type: "object",
      properties: { server: { type: "string" }, state: { type: "string", enum: ["up", "reachable", "down"] }, hours: { type: "integer" }, limit: { type: "integer", description: "Default 30, max 200" } },
    },
  },
  {
    name: "hub_ping_now",
    description: "Ping all servers right now (this also wakes sleeping servers) and log the result.",
    inputSchema: { type: "object", properties: {} },
  },
];

export async function callMonitorTool(env: Env, servers: Record<string, PingServer>, name: string, args: Record<string, any>): Promise<unknown> {
  if (name === "hub_ping_now") {
    const e = await pingAll(env, servers, "manual");
    return { t: e.t, results: e.results };
  }
  if (name === "hub_logs") return await getLogs(env, args);
  if (name === "hub_health") return await getHealth(env, servers, Number(args.hours) || 24);
  throw new Error(`Unknown monitor tool "${name}"`);
}
