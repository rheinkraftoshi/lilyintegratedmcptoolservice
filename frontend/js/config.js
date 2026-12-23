import { callTool, setToken, hasToken } from "./api.js";
import { h, badge, errBox } from "./ui.js";
import { connectCard } from "./connect.js";
import { loadSettings, saveSettings, DEFAULTS } from "./settings.js";

const CF_VARS = [
  ["MCP_HUB_TOKEN", "Secret", "Token for this site and for scripts."],
  ["LILY_VOICE_STUDIO_KEY / LILY_PUPPETEER_KEY / LILY_DATABASE_ROUTER_KEY / LILY_SANDBOX_KEY", "Secret", "Keys the hub sends to each attached server."],
  ["GITHUB_OAUTH_CLIENT_ID / GITHUB_OAUTH_CLIENT_SECRET", "Secret", "GitHub sign-in used by the Claude connector."],
  ["ALLOWED_GITHUB_USERS", "Secret or Text", "GitHub logins allowed to sign in."],
  ["GITHUB_PAT_<OWNER>", "Secret", "One fine-grained token per GitHub account, e.g. GITHUB_PAT_RHEINKRAFTOSHI."],
  ["MCP_HUB_SERVERS", "Text (JSON)", "Extra servers: {\"name\": {\"url\": \"…\", \"headers\": {…}}}."],
  ["MCP_HUB_PING_ENABLED / _TIMEOUT_MS / _RETRY_MS / MCP_HUB_LOG_RETENTION_DAYS", "Text", "Ping settings (default every 7 min, 7 days of history)."],
  ["MCP_HUB_TIMEOUT_MS / MCP_HUB_PROXY_TOOLS", "Text", "Downstream timeout, and whether every server tool is also listed as its own tool."],
];

export function configPage(root, { rerender }) {
  const s = loadSettings();
  root.append(h("h2", {}, "Config"));

  // ---- connection
  const conn = h("div");
  root.append(conn);
  const origin = location.origin;
  const copy = (text, btn) => navigator.clipboard?.writeText(text).then(() => { btn.textContent = "Copied"; setTimeout(() => (btn.textContent = "Copy"), 1500); });
  const copyBtn = h("button", { class: "btn", type: "button" }, "Copy");
  copyBtn.addEventListener("click", () => copy(`${origin}/mcp`, copyBtn));
  const forget = h("button", { class: "btn danger", type: "button" }, "Forget token");
  forget.addEventListener("click", () => { setToken("", false); rerender(); });
  conn.append(
    h("section", { class: "card" }, h("h3", {}, "Hub endpoint"),
      h("div", { class: "row" }, h("code", {}, `${origin}/mcp`), copyBtn),
      h("p", { class: "muted small" }, "Use this URL for the Claude custom connector (sign in with GitHub) or for scripts (Bearer token).")),
    hasToken() ? h("section", { class: "card" }, h("div", { class: "row between" }, h("div", {}, h("h3", {}, "Connected"), h("span", { class: "muted small" }, "A token is saved in this browser.")), forget)) : null,
    connectCard(rerender, hasToken()),
  );

  // ---- servers + keys
  const serversBox = h("section", { class: "card" }, h("h3", {}, "Attached servers"), h("p", { class: "muted small" }, hasToken() ? "Loading… (sleeping servers can take a minute)" : "Connect first."));
  const keysBox = h("section", { class: "card" }, h("h3", {}, "Keys"), h("p", { class: "muted small" }, hasToken() ? "Loading…" : "Connect first."));
  root.append(serversBox, keysBox);
  let alive = true;
  if (hasToken()) {
    callTool("hub_list_servers", {}, 120_000).then((rows) => {
      if (!alive) return;
      serversBox.replaceChildren(h("h3", {}, "Attached servers"),
        h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ["Server", "Status", "Tools", "Description / error"].map((t) => h("th", {}, t)))),
          h("tbody", {}, rows.map((r) => h("tr", {}, h("td", {}, h("b", {}, r.server)), h("td", {}, badge(r.status)), h("td", {}, r.toolCount), h("td", { class: "err" }, r.error || r.description || "")))))),
        h("p", { class: "muted small" }, "To add a server: add an entry in src/builtin.ts, or put JSON in the MCP_HUB_SERVERS variable on Cloudflare. It appears here and in Monitor after the next deploy."));
    }).catch((e) => { if (alive) serversBox.replaceChildren(h("h3", {}, "Attached servers"), errBox(e)); });

    callTool("hub_health", { hours: 1 }).then((hh) => {
      if (!alive) return;
      const c = hh.config || {};
      keysBox.replaceChildren(h("h3", {}, "Keys"),
        h("p", { class: "muted small" }, "Names only. Values are never shown or stored here."),
        h("div", { class: "keys" }, (c.keys_present || []).map((k) => h("span", { class: "key" }, k)), (c.keys_missing || []).map((k) => h("span", { class: "key missing" }, `${k} (missing)`))),
        !(c.keys_present || []).length && !(c.keys_missing || []).length ? h("p", { class: "muted small" }, "No key information yet.") : null);
    }).catch((e) => { if (alive) keysBox.replaceChildren(h("h3", {}, "Keys"), errBox(e)); });
  }

  // ---- assistant provider
  const f = (label, id, value, attrs = {}) => {
    const i = h("input", { id, type: "text", autocomplete: "off", spellcheck: "false", ...attrs });
    i.value = value;
    return [h("label", { class: "field", for: id }, h("span", {}, label), i), i];
  };
  const [lBase, iBase] = f("API base URL (OpenAI-compatible)", "ab", s.baseUrl, { placeholder: DEFAULTS.baseUrl, inputmode: "url" });
  const [lKey, iKey] = f("API key", "ak", s.apiKey, { type: "password" });
  const [lModel, iModel] = f("Model", "am", s.model, { placeholder: "model name" });
  const sys = h("textarea", { id: "as", rows: 4, placeholder: "Optional extra instructions for LilyAi" });
  sys.value = s.system;
  const approve = h("input", { type: "checkbox", id: "aa" });
  approve.checked = s.approveWrites;
  const saved = h("span", { class: "small muted", "aria-live": "polite" });
  const saveBtn = h("button", { class: "btn primary", type: "button" }, "Save");
  saveBtn.addEventListener("click", () => {
    saveSettings({ baseUrl: iBase.value.trim(), apiKey: iKey.value.trim(), model: iModel.value.trim(), system: sys.value, approveWrites: approve.checked });
    saved.textContent = "Saved on this device.";
  });
  root.append(h("section", { class: "card" }, h("h3", {}, "LilyAi assistant"),
    h("p", { class: "muted small" }, "LilyAi talks to the model provider straight from your browser, so the key is stored in this browser only. Use a key you can revoke and limit. Without one, LilyAi still understands /health, /servers, /tools, /logs and /ping."),
    lBase, lKey, lModel,
    h("label", { class: "field", for: "as" }, h("span", {}, "Extra instructions"), sys),
    h("label", { class: "check", for: "aa" }, approve, "Ask me before LilyAi runs anything that changes something (recommended)"),
    h("div", { class: "row" }, saveBtn, saved)));

  // ---- reference
  root.append(h("section", { class: "card" }, h("h3", {}, "Settings that live on Cloudflare"),
    h("p", { class: "muted small" }, "Workers → your Worker → Settings → Variables and Secrets. Add keys as type Secret so deploys never replace them."),
    h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ["Name", "Type", "What it does"].map((t) => h("th", {}, t)))),
      h("tbody", {}, CF_VARS.map(([n, t, d]) => h("tr", {}, h("td", {}, h("code", {}, n)), h("td", {}, t), h("td", {}, d))))))));

  return () => { alive = false; };
}
