// Talks to the hub's own /mcp endpoint (same origin) with the hub token.
const KEY = "lily.hub.token";

export class AuthError extends Error {}

export function getToken() {
  try { return sessionStorage.getItem(KEY) || localStorage.getItem(KEY) || ""; } catch { return ""; }
}
export function setToken(token, remember) {
  try {
    sessionStorage.removeItem(KEY);
    localStorage.removeItem(KEY);
    if (token) (remember ? localStorage : sessionStorage).setItem(KEY, token);
  } catch { /* storage blocked: token only lives until reload */ memToken = token; }
}
let memToken = "";
export const hasToken = () => Boolean(getToken() || memToken);

let nextId = 1;
export async function rpc(method, params, timeoutMs = 120_000) {
  const token = getToken() || memToken;
  if (!token) throw new AuthError("Not connected: enter the hub token in Config.");
  const res = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401) throw new AuthError("The hub rejected the token. Check it in Config.");
  let body;
  try { body = await res.json(); } catch { throw new Error(`Hub answered HTTP ${res.status} with no JSON`); }
  if (body.error) throw new Error(body.error.message || "Hub error");
  return body.result;
}

// Calls a hub tool and returns parsed JSON when the tool returned JSON text, otherwise the text.
export async function callTool(name, args = {}, timeoutMs) {
  const r = await rpc("tools/call", { name, arguments: args }, timeoutMs);
  const text = (r?.content || []).map((c) => c.text ?? "").join("\n");
  if (r?.isError) throw new Error(text || "Tool failed");
  try { return JSON.parse(text); } catch { return text; }
}

export async function listTools() {
  const r = await rpc("tools/list", {});
  return r?.tools || [];
}
