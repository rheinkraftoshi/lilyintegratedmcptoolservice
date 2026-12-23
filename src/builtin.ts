export type ServerConfig = (
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { url: string; headers?: Record<string, string> }
) & {
  description?: string;
  /** Health endpoint the monitor pings (default: <origin>/health). */
  healthUrl?: string;
  /** Set true (in a config file) to switch a built-in server off. */
  disabled?: boolean;
};

export type EnvLike = Record<string, string | undefined>;

// Optional Bearer keys come from env so they are never committed.
const bearer = (key?: string) => (key?.trim() ? { Authorization: `Bearer ${key.trim()}` } : undefined);

/**
 * Built-in servers, always attached unless disabled. Shared by the Node hub (src/index.ts)
 * and the Cloudflare Worker (src/worker.ts), which pass in their own env.
 *
 * To integrate a new server later, add one entry here, or put it in
 * mcp-hub.config.json (Node), or set MCP_HUB_SERVERS (both), or call hub_add_server (Node).
 * Server names may only contain letters, digits and "-".
 */
export function makeBuiltinServers(env: EnvLike): Record<string, ServerConfig> {
  const sandboxUrl = env.LILY_SANDBOX_URL ?? "https://lilyaisandbox.onrender.com/api/mcp";
  // The sandbox serves its health check at /api/health, not the default <origin>/health.
  const sandboxHealthUrl =
    env.HEALTH_URL_LILY_SANDBOX ||
    (/\/api\/mcp\/?$/.test(sandboxUrl) ? sandboxUrl.replace(/\/api\/mcp\/?$/, "/api/health") : undefined);

  return {
    // Its /mcp enforces STUDIO_API_KEY as a Bearer token. Set that same value here as LILY_VOICE_STUDIO_KEY.
    "lily-voice-studio": {
      url: env.LILY_VOICE_STUDIO_URL ?? env.LILY_VOICESTUDIO_URL ?? "https://lilyaivoicesrudio.onrender.com/mcp",
      headers: bearer(env.LILY_VOICE_STUDIO_KEY ?? env.LILY_VOICESTUDIO_KEY),
      description: "LilyAi voice studio",
    },
    // Its /mcp enforces LILY_API_KEY (Bearer or x-api-key). Set that same value here as LILY_PUPPETEER_KEY.
    "lily-puppeteer-chromium": {
      url: env.LILY_PUPPETEER_URL ?? "https://lilyaipuppeteerpluschromium.onrender.com/mcp",
      headers: bearer(env.LILY_PUPPETEER_KEY),
      description: "LilyAi Puppeteer + Chromium browser tools",
    },
    // Requires its Bearer key (LILY_MCP_API_KEY on that service) as LILY_DATABASE_ROUTER_KEY.
    "lily-database-router": {
      url: env.LILY_DATABASE_ROUTER_URL ?? "https://lilydatabaserouter.onrender.com/api/mcp",
      headers: bearer(env.LILY_DATABASE_ROUTER_KEY),
      description: "LilyAi database router (credential vault and storage router)",
    },
    // If this service needs a Bearer key, set LILY_SANDBOX_KEY.
    "lily-sandbox": {
      url: sandboxUrl,
      healthUrl: sandboxHealthUrl,
      headers: bearer(env.LILY_SANDBOX_KEY),
      description: "LilyAi sandbox",
    },
  };
}

export const builtinServers: Record<string, ServerConfig> = makeBuiltinServers(
  typeof process !== "undefined" ? (process.env as EnvLike) : {},
);
