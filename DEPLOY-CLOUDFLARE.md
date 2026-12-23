# Deploy to Cloudflare Workers

The Worker (`src/worker.ts`) is a separate, dependency-free entry point. It supports **remote (URL) servers only**: Workers have no stdio, no local filesystem and no Node http server. So on Cloudflare there is no `hub_add_server`; add servers in `src/builtin.ts` or with the `MCP_HUB_SERVERS` variable.

Endpoint: `POST https://lily-integrated-mcp-tool-service.<your-subdomain>.workers.dev/mcp` with `Authorization: Bearer <MCP_HUB_TOKEN>`. `GET /health` is open.

## One-time setup

```bash
npm install
npx wrangler login
npx wrangler deploy                                  # first deploy creates the Worker
npx wrangler secret put MCP_HUB_TOKEN                # long random string; clients send it as Bearer
npx wrangler secret put LILY_VOICE_STUDIO_KEY         # same value as STUDIO_API_KEY on the voice studio service
npx wrangler secret put LILY_PUPPETEER_KEY           # same value as LILY_API_KEY on the puppeteer service
npx wrangler secret put LILY_DATABASE_ROUTER_KEY     # same value as LILY_MCP_API_KEY on the database router
npx wrangler secret put LILY_SANDBOX_KEY             # only if the sandbox needs a key
```

Until `MCP_HUB_TOKEN` is set the Worker answers 503 (sealed), so a first deploy is safe.

## Test locally

```bash
cp .dev.vars.example .dev.vars    # fill in the values
npm run worker:dev                # http://localhost:8787/mcp
```

```bash
curl -s localhost:8787/mcp -H "Authorization: Bearer $MCP_HUB_TOKEN" -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hub_list_servers","arguments":{}}}'
```

## Deploying from GitHub

Cloudflare's own Git integration (Workers Builds: your Worker, Settings, Builds) deploys `main` on every push. Build command `npm run build`, deploy command `npx wrangler deploy`. Nothing else is needed.

`.github/workflows/deploy-cloudflare.yml` is only a manual fallback (Actions tab, Run workflow); it does not run on push. It needs the repository secrets `CLOUDFLARE_API_TOKEN` (template "Edit Cloudflare Workers") and `CLOUDFLARE_ACCOUNT_ID`; without them it fails with "set a CLOUDFLARE_API_TOKEN". You can delete the file if you don't need it.

Worker secrets are set once with `wrangler secret put` (or type Secret in the dashboard); deploys keep them. See `MONITORING.md` if keys ever disappear.

## Variables

| Name | Type | Purpose |
| --- | --- | --- |
| `MCP_HUB_TOKEN` | secret | Bearer token clients must send (required) |
| `LILY_VOICE_STUDIO_KEY` | secret | Key for lily-voice-studio (its `STUDIO_API_KEY`) |
| `LILY_PUPPETEER_KEY` | secret | Key for lily-puppeteer-chromium (its `LILY_API_KEY`) |
| `LILY_DATABASE_ROUTER_KEY` | secret | Key for lily-database-router (its `LILY_MCP_API_KEY`) |
| `LILY_SANDBOX_KEY` | secret | Key for lily-sandbox, if needed |
| `MCP_HUB_SERVERS` | var | Extra servers as JSON, e.g. `{"new":{"url":"https://.../mcp"}}`; add `"disabled":true` to turn a built-in off |
| `MCP_HUB_TIMEOUT_MS` | var | Per-request wait for downstream servers (default 55000, for Render cold starts) |
| `MCP_HUB_PROXY_TOOLS` | var | `false` to expose only the `hub_*` tools |

## Notes

- Each call opens a fresh session to the downstream server (stateless). Tool lists are cached per Worker instance for 5 minutes (30 seconds after an error); `hub_reconnect` or `hub_list_tools` with `refresh` clears the cache.
- A sleeping Render server delays the first call (up to the timeout). Cloudflare waits on fetches without using CPU time, but the free plan caps CPU per request at 10 ms, which is enough for this workload.
- The Node server (`npm start`) and `npm run check` are unchanged and still work for Termux, Render or local use.
