export type ServerConfig = (
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { url: string; headers?: Record<string, string> }
) & {
  description?: string;
  /** Set true (in a config file) to switch a built-in server off. */
  disabled?: boolean;
};

// Optional Bearer keys, read from env so they are never committed.
const bearer = (key?: string) => (key?.trim() ? { Authorization: `Bearer ${key.trim()}` } : undefined);

/**
 * Built-in servers, always attached unless disabled.
 *
 * To integrate a new server later, add one line here, or put it in
 * mcp-hub.config.json, or set MCP_HUB_SERVERS, or call the hub_add_server tool.
 * Server names may only contain letters, digits and "-".
 */
export const builtinServers: Record<string, ServerConfig> = {
  "lily-voice-studio": {
    url: "https://lilyaivoicesrudio.onrender.com/mcp",
    description: "LilyAi voice studio",
  },
  "lily-puppeteer-chromium": {
    url: "https://lilyaipuppeteerpluschromium.onrender.com/mcp",
    description: "LilyAi Puppeteer + Chromium browser tools",
  },
  // Requires its Bearer key (LILY_MCP_API_KEY on that service) as LILY_DATABASE_ROUTER_KEY.
  "lily-database-router": {
    url: process.env.LILY_DATABASE_ROUTER_URL ?? "https://lilydatabaserouter.onrender.com/api/mcp",
    headers: bearer(process.env.LILY_DATABASE_ROUTER_KEY),
    description: "LilyAi database router (credential vault and storage router)",
  },
  // If this service needs a Bearer key, set LILY_SANDBOX_KEY.
  "lily-sandbox": {
    url: process.env.LILY_SANDBOX_URL ?? "https://lilyaisandbox.onrender.com/api/mcp",
    headers: bearer(process.env.LILY_SANDBOX_KEY),
    description: "LilyAi sandbox",
  },
};
