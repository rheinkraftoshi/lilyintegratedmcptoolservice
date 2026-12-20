#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { builtinServers, type ServerConfig } from "./builtin.js";

// ---------- configuration ----------
const SEP = "__";
const NAME_RE = /^[A-Za-z0-9-]+$/;
const CONNECT_TIMEOUT_MS = Number(process.env.MCP_HUB_CONNECT_TIMEOUT_MS ?? 60_000); // Render cold starts are slow
const configPath = process.env.MCP_HUB_CONFIG ?? process.argv[2] ?? "mcp-hub.config.json";
const localPath = process.env.MCP_HUB_LOCAL ?? "servers.local.json"; // servers added at runtime
const httpPort = process.env.PORT ? Number(process.env.PORT) : undefined;
const httpMode = httpPort !== undefined;
const authToken = process.env.MCP_HUB_TOKEN;

const log = (...a: unknown[]) => console.error("[mcp-hub]", ...a); // stdout belongs to MCP in stdio mode

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const fileConfig = readJson<{ proxyTools?: boolean; servers?: Record<string, ServerConfig> }>(configPath);
const proxyTools = fileConfig?.proxyTools !== false;
const localServers: Record<string, ServerConfig> = readJson(localPath) ?? {};
let envServers: Record<string, ServerConfig> = {};
try {
  if (process.env.MCP_HUB_SERVERS) envServers = JSON.parse(process.env.MCP_HUB_SERVERS);
} catch (e) {
  log("MCP_HUB_SERVERS is not valid JSON, ignored");
}

// later sources override earlier ones
const registry: Record<string, ServerConfig> = {
  ...builtinServers,
  ...(fileConfig?.servers ?? {}),
  ...envServers,
  ...localServers,
};

// ---------- downstream connections ----------
interface Downstream {
  name: string;
  cfg: ServerConfig;
  client?: Client;
  tools: Tool[];
  error?: string;
  connecting?: Promise<void>;
}
const downstreams = new Map<string, Downstream>();

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

async function fetchTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function connect(name: string): Promise<void> {
  const d = downstreams.get(name);
  if (!d) return Promise.resolve();
  if (d.connecting) return d.connecting;
  d.connecting = (async () => {
    await d.client?.close().catch(() => {});
    const client = new Client({ name: `mcp-hub->${name}`, version: "1.0.0" });
    try {
      const cfg = d.cfg;
      const transport =
        "url" in cfg
          ? new StreamableHTTPClientTransport(new URL(cfg.url), {
              requestInit: { headers: cfg.headers },
            })
          : new StdioClientTransport({
              command: cfg.command,
              args: cfg.args ?? [],
              env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) },
              cwd: cfg.cwd,
              stderr: "ignore",
            });
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `connect ${name}`);
      d.tools = await withTimeout(fetchTools(client), CONNECT_TIMEOUT_MS, `list tools ${name}`);
      d.client = client;
      d.error = undefined;
      log(`connected ${name}: ${d.tools.length} tools`);
    } catch (e) {
      d.error = e instanceof Error ? e.message : String(e);
      d.client = undefined;
      d.tools = [];
      await client.close().catch(() => {});
      log(`failed ${name}: ${d.error}`);
    } finally {
      d.connecting = undefined;
    }
  })();
  return d.connecting;
}

function attach(name: string, cfg: ServerConfig): Promise<void> {
  downstreams.set(name, { name, cfg, tools: [] });
  return connect(name);
}

async function detach(name: string): Promise<void> {
  const d = downstreams.get(name);
  downstreams.delete(name);
  await d?.client?.close().catch(() => {});
}

function saveLocal() {
  try {
    writeFileSync(localPath, JSON.stringify(localServers, null, 2));
  } catch (e) {
    log("could not save", localPath, e instanceof Error ? e.message : e);
  }
}

// ---------- MCP server (what clients see) ----------
const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  isError,
});
const json = (v: unknown) => text(JSON.stringify(v, null, 2));

const metaTools: Tool[] = [
  {
    name: "hub_list_servers",
    description: "List all MCP servers attached to this hub with status and tool count.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "hub_list_tools",
    description:
      "List the tools of attached MCP servers. Optionally filter by server name or a search keyword.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Only this server" },
        search: { type: "string", description: "Keyword in tool name/description" },
        refresh: { type: "boolean", description: "Reconnect and re-fetch tools first" },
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
    name: "hub_add_server",
    description:
      "Attach another MCP server at runtime. Give a url (remote) or a command (local, stdio mode only). Name: letters, digits, '-'.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        url: { type: "string" },
        headers: { type: "object", additionalProperties: { type: "string" } },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        env: { type: "object", additionalProperties: { type: "string" } },
        description: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "hub_remove_server",
    description: "Detach an MCP server from the hub.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "hub_reconnect",
    description: "Reconnect one server (or all if no name) and refresh its tool list.",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
];

const activeServers = new Set<Server>();
function notifyToolsChanged() {
  for (const s of activeServers) s.sendToolListChanged().catch(() => {});
}

async function callDownstream(serverName: string, tool: string, args: Record<string, unknown>) {
  const d = downstreams.get(serverName);
  if (!d) return text(`Unknown server "${serverName}"`, true);
  if (!d.client) await connect(serverName); // retry servers that were down or cold
  if (!d.client) return text(`Server "${serverName}" is unavailable: ${d.error}`, true);
  try {
    return (await d.client.callTool({ name: tool, arguments: args })) as any;
  } catch (e) {
    // connection may have dropped (e.g. Render instance restarted): reconnect once
    await connect(serverName);
    if (!d.client) return text(`Server "${serverName}" is unavailable: ${d.error}`, true);
    return (await d.client.callTool({ name: tool, arguments: args })) as any;
  }
}

async function handleCall(name: string, args: Record<string, any>) {
  switch (name) {
    case "hub_list_servers":
      return json(
        [...downstreams.values()].map((d) => ({
          server: d.name,
          description: d.cfg.description,
          type: "url" in d.cfg ? "remote" : "local",
          status: d.client ? "connected" : "error",
          error: d.error,
          toolCount: d.tools.length,
        })),
      );
    case "hub_list_tools": {
      if (args.refresh) {
        await Promise.all(
          [...downstreams.keys()].filter((n) => !args.server || n === args.server).map(connect),
        );
        notifyToolsChanged();
      }
      const q = typeof args.search === "string" ? args.search.toLowerCase() : undefined;
      return json(
        [...downstreams.values()]
          .filter((d) => !args.server || d.name === args.server)
          .map((d) => ({
            server: d.name,
            error: d.error,
            tools: d.tools
              .filter(
                (t) =>
                  !q ||
                  t.name.toLowerCase().includes(q) ||
                  (t.description ?? "").toLowerCase().includes(q),
              )
              .map((t) => ({
                name: t.name,
                proxyName: `${d.name}${SEP}${t.name}`,
                description: t.description,
                inputSchema: t.inputSchema,
              })),
          })),
      );
    }
    case "hub_call_tool":
      return await callDownstream(args.server, args.tool, args.arguments ?? {});
    case "hub_add_server": {
      const { name: n, url, command, headers, args: cmdArgs, env, description } = args;
      if (!NAME_RE.test(n ?? "")) return text("Name must be letters, digits and '-' only", true);
      if (downstreams.has(n)) return text(`Server "${n}" already exists; remove it first`, true);
      let cfg: ServerConfig;
      if (url) {
        try {
          const u = new URL(url);
          if (!/^https?:$/.test(u.protocol)) throw new Error();
        } catch {
          return text("url must be a valid http(s) URL", true);
        }
        cfg = { url, headers, description };
      } else if (command) {
        if (httpMode) return text("Local command servers can't be added over HTTP; use a url or the config file", true);
        cfg = { command, args: cmdArgs, env, description };
      } else {
        return text("Provide a url or a command", true);
      }
      localServers[n] = cfg;
      saveLocal();
      await attach(n, cfg);
      notifyToolsChanged();
      const d = downstreams.get(n)!;
      return json({ server: n, status: d.client ? "connected" : "error", error: d.error, toolCount: d.tools.length });
    }
    case "hub_remove_server": {
      if (!downstreams.has(args.name)) return text(`Unknown server "${args.name}"`, true);
      await detach(args.name);
      delete localServers[args.name];
      saveLocal();
      notifyToolsChanged();
      return text(`Removed ${args.name}. (Built-in or config-file servers return on restart unless "disabled": true is set in the config.)`);
    }
    case "hub_reconnect": {
      const names = args.name ? [args.name] : [...downstreams.keys()];
      if (args.name && !downstreams.has(args.name)) return text(`Unknown server "${args.name}"`, true);
      await Promise.all(names.map(connect));
      notifyToolsChanged();
      return json(names.map((n) => ({ server: n, status: downstreams.get(n)?.client ? "connected" : "error", error: downstreams.get(n)?.error })));
    }
    default: {
      const i = name.indexOf(SEP);
      if (i > 0) return await callDownstream(name.slice(0, i), name.slice(i + SEP.length), args);
      return text(`Unknown tool "${name}"`, true);
    }
  }
}

function buildServer(): Server {
  const server = new Server(
    { name: "lily-integrated-mcp-tool-service", version: "1.0.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const proxied: Tool[] = proxyTools
      ? [...downstreams.values()].flatMap((d) =>
          d.tools.map((t) => ({
            ...t,
            name: `${d.name}${SEP}${t.name}`,
            description: `[${d.name}] ${t.description ?? ""}`.trim(),
          })),
        )
      : [];
    return { tools: [...metaTools, ...proxied] };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      return await handleCall(req.params.name, (req.params.arguments ?? {}) as Record<string, any>);
    } catch (e) {
      return text(e instanceof Error ? e.message : String(e), true);
    }
  });
  return server;
}

// ---------- startup ----------
async function main() {
  const enabled = Object.entries(registry).filter(([n, c]) => {
    if (!NAME_RE.test(n)) {
      log(`skipping "${n}": name must be letters, digits and '-'`);
      return false;
    }
    return !c.disabled;
  });

  if (httpMode) {
    if (!authToken) {
      log("PORT is set (HTTP mode) but MCP_HUB_TOKEN is not. Set a token so the hub isn't open to the internet.");
      process.exit(1);
    }
    for (const [n, c] of enabled) downstreams.set(n, { name: n, cfg: c, tools: [] });
    // connect in the background so the port opens right away (Render health checks)
    void Promise.all(enabled.map(([n]) => connect(n))).then(() => log("downstream connections attempted"));

    createHttpServer(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/health") {
        res.writeHead(200, { "content-type": "text/plain" }).end("ok");
        return;
      }
      if (path !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${authToken}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }),
        );
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" }).end();
        return;
      }
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const server = buildServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          transport.close().catch(() => {});
          server.close().catch(() => {});
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (e) {
        log("request error", e instanceof Error ? e.message : e);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }),
          );
        }
      }
    }).listen(httpPort, () => log(`listening on :${httpPort}/mcp`));
  } else {
    await Promise.all(enabled.map(([n, c]) => attach(n, c)));
    const server = buildServer();
    activeServers.add(server);
    await server.connect(new StdioServerTransport());
    log(`ready with ${downstreams.size} server(s)`);
  }

  const shutdown = async () => {
    await Promise.allSettled([...downstreams.values()].map((d) => d.client?.close()));
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  log("fatal:", e);
  process.exit(1);
});
