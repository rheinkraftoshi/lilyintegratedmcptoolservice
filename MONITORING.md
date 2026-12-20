# Health pings and logs

Every 7 minutes a Cloudflare Cron Trigger (`triggers.crons` in `wrangler.jsonc`) makes the hub send a GET to the health
endpoint of every attached MCP server. This also keeps sleeping Render servers awake and shows you when one is down.
(Cron fires at :00 :07 :14 ... :56 and then :00 again, so there is one 4-minute gap per hour.)

## What counts as healthy

| State | Meaning |
| --- | --- |
| `up` | 2xx or 3xx from the health URL |
| `reachable` | 4xx: the server answered, but has no health route or it needs a key. Alive, counted as up in uptime |
| `down` | 5xx, timeout or network error. A failure is retried once after 3 seconds before it is recorded |

The health URL is `<origin>/health` by default. Change it per server with `healthUrl` in the server's config
(`MCP_HUB_SERVERS`), or with an env var `HEALTH_URL_<NAME>` (name upper-cased, `-` becomes `_`), for example
`HEALTH_URL_LILY_DATABASE_ROUTER=https://lilydatabaserouter.onrender.com/api/mcp-status`.
A server's key is only sent to its own host, never to a different `healthUrl` host.

The puppeteer service has a real `/health`. The others may not; a 4xx there is still recorded as `reachable`.

## Logs

1. **Cloudflare Workers Logs** (observability is on in `wrangler.jsonc`): one JSON line per server per ping,
   `{"event":"mcp_ping","server":"...","state":"up","status":200,"ms":212,"attempts":1,...}`.
   Failures are logged as errors. A change of state (for example down to up) also writes
   `{"event":"mcp_state_change","server":"...","from":"down","to":"up"}` as a warning.
   Find them in the Cloudflare dashboard: Workers & Pages, your Worker, Logs. You can filter on `mcp_state_change`.
2. **KV history**: the same results, one entry per run, kept for 7 days (`MCP_HUB_LOG_RETENTION_DAYS`). About 206 KV writes a day,
   inside the free plan's 1,000.

## Monitor from Claude

| Tool | Use |
| --- | --- |
| `hub_health` | Current state, uptime %, average latency, consecutive failures and last good time per server (`hours` window, default 24). Flags `stale` if pings stopped |
| `hub_logs` | Ping lines, newest first. Filters: `server`, `state` (`down` for failures only), `hours`, `limit` |
| `hub_ping_now` | Ping everything immediately (also wakes sleeping servers) and log it |

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `MCP_HUB_PING_ENABLED` | on | Set `false` to stop the scheduled pings |
| `MCP_HUB_PING_TIMEOUT_MS` | 60000 | Wait per request (a sleeping Render server can need about 50 s to wake) |
| `MCP_HUB_PING_RETRY_MS` | 3000 | Pause before the single retry |
| `MCP_HUB_LOG_RETENTION_DAYS` | 7 | How long history is kept |

To change the interval edit `crons` in `wrangler.jsonc` (for example `*/5 * * * *`) and redeploy.

## Limits

- History needs the `OAUTH_KV` binding (created on deploy). Without it pings still run and log to Workers Logs, but `hub_health` and `hub_logs` return an error.
- This covers the Cloudflare Worker. The Node server (`npm start`) does not ping.
- Nothing sends alerts yet; you see failures in the logs or by asking Claude for `hub_health`.
