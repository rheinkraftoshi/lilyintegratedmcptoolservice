# Lily Integrated MCP Tool Service

One MCP server that connects to other MCP servers, unifies them behind a single endpoint, and lists every tool they offer.

## Built-in servers

| Name | URL | Key env var |
| --- | --- | --- |
| `lily-voice-studio` | https://lilyaivoicesrudio.onrender.com/mcp | `LILY_VOICE_STUDIO_KEY` (its `STUDIO_API_KEY`) |
| `lily-puppeteer-chromium` | https://lilyaipuppeteerpluschromium.onrender.com/mcp | `LILY_PUPPETEER_KEY` (its `LILY_API_KEY`) |
| `lily-database-router` | https://lilydatabaserouter.onrender.com/api/mcp | `LILY_DATABASE_ROUTER_KEY` (its `LILY_MCP_API_KEY`) |
| `lily-sandbox` | https://lilyaisandbox.onrender.com/api/mcp | `LILY_SANDBOX_KEY` (if it needs one) |

Each key must equal the key set on that service. Override a URL with `LILY_VOICE_STUDIO_URL`, `LILY_PUPPETEER_URL`, `LILY_DATABASE_ROUTER_URL` or `LILY_SANDBOX_URL`.

Render free instances sleep, so the first connection can take up to a minute. The hub waits (`MCP_HUB_CONNECT_TIMEOUT_MS`, default 60000) and reconnects automatically when a call finds a server down.

## Check the connections

```bash
npm run build
LILY_VOICE_STUDIO_KEY=... LILY_PUPPETEER_KEY=... LILY_DATABASE_ROUTER_KEY=... npm run check
```

Prints OK or FAIL for each server with its tool names. On failure it probes the URL and explains the likely cause (401 = key missing or wrong, 404 = wrong path, 502/504 = server asleep). Keys are never printed.

## Tools exposed

- `hub_list_servers`: attached servers, status, tool count
- `hub_list_tools`: every tool of every server (`server`, `search`, `refresh` options)
- `hub_call_tool`: call any attached tool (`server`, `tool`, `arguments`)
- `hub_add_server` / `hub_remove_server` / `hub_reconnect`: manage servers at runtime
- `<server>__<tool>`: each downstream tool is also exposed directly (set `"proxyTools": false` in the config to turn off)

## Adding a server that isn't finished yet

Pick any one:

1. **Code:** add one entry to `src/builtin.ts`.
2. **Config file:** add it to `servers` in `mcp-hub.config.json` (also use this to set `"disabled": true` on a built-in).
3. **Env var:** `MCP_HUB_SERVERS='{"new-one":{"url":"https://.../mcp"}}'` (handy on Render, no commit needed).
4. **At runtime:** call `hub_add_server` with `name` and `url`. Saved to `servers.local.json` (not persistent on Render free).

Server names: letters, digits and `-` only. Servers can be remote (`url`, optional `headers`) or local (`command`, `args`, `env`; stdio mode only).

## Run

```bash
npm install
npm run build
npm start                      # stdio, for local MCP clients
```

Client config (stdio):

```json
{ "mcpServers": { "lily-hub": { "command": "node", "args": ["/path/to/dist/index.js"] } } }
```

### Deploy as an HTTP service (Render)

Build command `npm install && npm run build`, start command `npm start`. Set:

- `MCP_HUB_TOKEN`: required in HTTP mode. Clients send `Authorization: Bearer <token>`.
- `LILY_VOICE_STUDIO_KEY`, `LILY_PUPPETEER_KEY`, `LILY_DATABASE_ROUTER_KEY` and, if needed, `LILY_SANDBOX_KEY`.
- `PORT`: set by Render. The endpoint is `/mcp` (POST only) and `/health` is open.

Without `MCP_HUB_TOKEN` the hub refuses to start in HTTP mode, because it can reach your other tools. Local `command` servers can't be added over HTTP.

### Deploy to Cloudflare Workers

See [DEPLOY-CLOUDFLARE.md](DEPLOY-CLOUDFLARE.md).
