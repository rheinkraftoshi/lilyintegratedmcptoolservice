#!/usr/bin/env node
// Connection check: `npm run check`
// Connects to every enabled server (built-ins + config file + MCP_HUB_SERVERS), lists its tools,
// and, if the connection fails, sends a raw probe request to explain why (401 = key, 404 = path...).
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { builtinServers, type ServerConfig } from "./builtin.js";

const TIMEOUT_MS = Number(process.env.MCP_HUB_CONNECT_TIMEOUT_MS ?? 60_000);
const configPath =
  process.env.MCP_HUB_CONFIG ?? process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "mcp-hub.config.json";

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

let envServers: Record<string, ServerConfig> = {};
try {
  if (process.env.MCP_HUB_SERVERS) envServers = JSON.parse(process.env.MCP_HUB_SERVERS);
} catch {
  console.log("warning: MCP_HUB_SERVERS is not valid JSON, ignored");
}
const fileConfig = readJson<{ servers?: Record<string, ServerConfig> }>(configPath);
const registry = { ...builtinServers, ...(fileConfig?.servers ?? {}), ...envServers };

function withTimeout<T>(p: Promise<T>, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

async function probe(cfg: ServerConfig): Promise<string> {
  if (!("url" in cfg)) return "";
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(cfg.headers ?? {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "mcp-hub-check", version: "1.0.0" },
        },
      }),
    });
    const body = (await res.text()).replace(/\s+/g, " ").slice(0, 200);
    const hint =
      res.status === 401
        ? " -> key missing or wrong (set this server's key env var)"
        : res.status === 503
          ? " -> server says its own key is not configured"
          : res.status === 404
            ? " -> path not found (wrong URL?)"
            : res.status === 502 || res.status === 504
              ? " -> server is asleep or crashed; retry in a minute"
              : "";
    return `probe: HTTP ${res.status}${hint}${body ? ` | ${body}` : ""}`;
  } catch (e) {
    return `probe: ${e instanceof Error ? e.message : String(e)}`;
  }
}

async function check(name: string, cfg: ServerConfig): Promise<boolean> {
  const client = new Client({ name: "mcp-hub-check", version: "1.0.0" });
  const started = Date.now();
  try {
    const transport =
      "url" in cfg
        ? new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers } })
        : new StdioClientTransport({
            command: cfg.command,
            args: cfg.args ?? [],
            env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) },
            cwd: cfg.cwd,
            stderr: "ignore",
          });
    await withTimeout(client.connect(transport), `connect ${name}`);
    const { tools } = await withTimeout(client.listTools(), `list tools ${name}`);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`OK    ${name}: ${tools.length} tools in ${secs}s`);
    for (const t of tools) console.log(`        - ${t.name}`);
    return true;
  } catch (e) {
    console.log(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`);
    const p = await probe(cfg);
    if (p) console.log(`        ${p}`);
    return false;
  } finally {
    await client.close().catch(() => {});
  }
}

const entries = Object.entries(registry).filter(([, c]) => !c.disabled);
console.log(`Checking ${entries.length} server(s)... (sleeping Render servers can take up to ${TIMEOUT_MS / 1000}s)`);
const results = await Promise.all(entries.map(([n, c]) => check(n, c)));
const ok = results.filter(Boolean).length;
console.log(`\n${ok}/${results.length} connected`);
process.exit(ok === results.length ? 0 : 1);
