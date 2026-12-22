# Website (frontend/)

A small site served by the same Worker as the hub, so it needs no extra hosting. Plain HTML, CSS and JavaScript, no build step.

Open your Worker URL (`https://<worker>.workers.dev/`). Tap the gear icon at the top left to switch pages:

| Page | What it does |
| --- | --- |
| **Monitor** | Health of every attached MCP server: state, recent results, uptime, average speed, last error, key-loss warnings, and the ping log with filters. Refreshes every minute; **Ping now** pings all servers immediately. |
| **Config** | Hub endpoint (copy for the Claude connector), the hub token for this browser, attached servers, key names (never values), the LilyAi model settings, and a list of the settings that live on Cloudflare. |
| **LilyAi** | Assistant for the hub. Works with any OpenAI-compatible chat API set in Config. It can read health and logs, list and call tools on attached servers, and use the GitHub tools. Anything that changes something asks for your approval first. |

## Signing in

The site calls `/mcp` on the same origin with the `MCP_HUB_TOKEN` secret. Paste it once on the Config page (or on the Monitor / LilyAi page when asked). It stays in this browser (forgotten when the tab closes unless you tick "Remember").

## Model

The model is `auto` by default: with only an API key set, LilyAi reads the provider's `/models` list and picks a chat model (the provider's own `auto` router if it has one, otherwise a light model such as a "mini" or "flash"). If the provider rejects it, the next one is tried. Type a model name in Config to fix it.

## LilyAi without a model

Slash commands work with no model: `/health`, `/servers`, `/tools [word]`, `/logs [server] [up|reachable|down]`, `/ping`.

## Notes

- The model key is stored in this browser only and sent from the browser to the provider you entered. Use a key you can revoke and limit.
- `frontend/_headers` sets security headers (no inline scripts, same-origin scripts only).
- `wrangler.jsonc` has `"assets": { "directory": "./frontend" }`. Files in `frontend/` are served first; `/mcp`, `/health` and the OAuth routes are not files, so they still reach `src/worker.ts`.
- Servers are added in `src/builtin.ts` or the `MCP_HUB_SERVERS` variable, not in the site.
