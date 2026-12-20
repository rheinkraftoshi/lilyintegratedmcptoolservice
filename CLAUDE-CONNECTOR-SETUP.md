# Connect the hub to Claude (OAuth) and enable the GitHub tools

Claude's custom connectors sign in with OAuth. The Worker is its own OAuth server: Claude registers itself,
sends you to GitHub to sign in, the Worker checks your GitHub username against an allowlist, then issues its own
short-lived tokens (access 1 hour, refresh 30 days, rotated on every refresh). Your GitHub tokens never leave the Worker.

## 1. One GitHub OAuth app (sign-in only)

GitHub, Settings, Developer settings, OAuth Apps, New OAuth App (create it on either account; it can sign in both).

- Homepage URL: `https://<your-worker>.workers.dev`
- Authorization callback URL: `https://<your-worker>.workers.dev/callback`

Copy the Client ID and generate a Client secret.

## 2. One token per GitHub account (for the GitHub tools)

Create a fine-grained token under each account that owns repos (rheinkraftoshi and Seizethewind). Repository access: the repos you want
Claude to manage. Permissions: Contents (read and write), Pull requests (read and write), Actions (read and write),
Workflows (read and write), Variables (read and write), Metadata (read). To create new repositories also add
Administration (write) or Repository creation (write); a token limited to selected repos usually cannot create a repo
that does not exist yet, so for repo creation a classic token with `repo` is simpler.

## 3. Worker secrets

```bash
npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
npx wrangler secret put ALLOWED_GITHUB_USERS        # rheinkraftoshi,Seizethewind
npx wrangler secret put GITHUB_PAT_RHEINKRAFTOSHI
npx wrangler secret put GITHUB_PAT_SEIZETHEWIND
npx wrangler secret put MCP_HUB_TOKEN               # still works as a static Bearer token for scripts
```

The secret name for an owner is `GITHUB_PAT_` + the owner in upper case (non-alphanumerics become `_`), so a new account `foo-bar` uses
`GITHUB_PAT_FOO_BAR`. `GITHUB_PAT` is an optional fallback for any owner.

The first deploy creates the `OAUTH_KV` namespace automatically. If your wrangler version doesn't, run
`npx wrangler kv namespace create OAUTH_KV` and put the returned id in `wrangler.jsonc` under `kv_namespaces`.

## 4. Add it to Claude

Settings, Connectors, Add custom connector. URL: `https://<your-worker>.workers.dev/mcp`. Leave the OAuth client ID and secret empty
(Claude registers itself). Click Connect, sign in with GitHub, approve. Then start a new chat so the tools load.

## GitHub tools

`github_create_repo`, `github_get_file`, `github_write_file`, `github_push_files` (many files, one commit), `github_create_branch`,
`github_create_pr`, `github_get_pr`, `github_merge_pr` (needs `confirm: true`), `github_list_runs`, `github_get_run`,
`github_get_job_logs`, `github_dispatch_workflow`, `github_set_variable`.

Deliberately not included: deleting repositories, and Actions secrets (setting one needs libsodium sealed-box encryption,
which needs an extra dependency). Use `github_set_variable` for non-secret config.

## Security notes

- Only usernames in `ALLOWED_GITHUB_USERS` can complete sign-in. Redirect URIs are limited to Claude's callback
  (`https://claude.ai/api/mcp/auth_callback`) and loopback addresses; add more with `ALLOWED_REDIRECT_URIS` (comma separated).
- PKCE (S256) is required, authorization codes are single use, and refresh tokens rotate.
- Tokens are stored hashed in KV. GitHub tokens are only used server side and never returned.
- Use fine-grained tokens limited to the repos you need, set an expiry, and rotate them with `wrangler secret put`.
