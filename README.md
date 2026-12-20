# Lily Integrated MCP Tool Service

One MCP server that connects to other MCP servers, unifies them behind a single endpoint, and lists every tool they offer.

## Built-in servers

| Name | URL |
| --- | --- |
| `lily-voice-studio` | https://lilyaivoicesrudio.onrender.com/mcp |
| `lily-puppeteer-chromium` | https://lilyaipuppeteerpluschromium.onrender.com/mcp |
| `lily-database-router` | https://lilydatabaserouter.onrender.com/mcp (needs `LILY_DATABASE_ROUTER_KEY`) |

`lily-database-router` requires a Bearer key. Set `LILY_DATABASE_ROUTER_KEY` to the same value as `LILY_MCP_API_KEY` on that service. Override the URL with `LILY_DATABASE_ROUTER_URL`. Note: the lilydatabaserouter repo mounts its MCP endpoint at `/api/mcp`; if the `/mcp` URL doesn't connect, set `LILY_DATABASE_ROUTER_URL` to the `/api/mcp` one.

Render free instances sleep, so the first connection can take up to a minute. The hub waits (`MCP_HUB_CONNECT_TIMEOUT_MS`, default 60000) and reconnects automatically when a call finds a server down.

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
- `LILY_DATABASE_ROUTER_KEY`: Bearer key for lily-database-router.
- `PORT`: set by Render. The endpoint is `/mcp` (POST only) and `/health` is open.

Without `MCP_HUB_TOKEN` the hub refuses to start in HTTP mode, because it can reach your other tools. Local `command` servers can't be added over HTTP.
