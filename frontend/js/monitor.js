import { callTool, AuthError } from "./api.js";
import { h, badge, fmtTime, ago, errBox } from "./ui.js";

const STRIP = 30;

export function monitorPage(root, { rerender }) {
  let timer;
  let alive = true;
  const f = { server: "", state: "", hours: 24, limit: 50 };

  const banners = h("div");
  const stats = h("div", { class: "grid" });
  const serversBox = h("section", { class: "card" });
  const logsBox = h("section", { class: "card" });
  const status = h("span", { class: "small muted", "aria-live": "polite" });
  const pingBtn = h("button", { class: "btn primary", type: "button" }, "Ping now");
  const refreshBtn = h("button", { class: "btn", type: "button" }, "Refresh");

  const sel = (key, opts) => {
    const s = h("select", { "aria-label": key }, opts.map(([v, l]) => h("option", { value: v }, l)));
    s.value = String(f[key]);
    s.addEventListener("change", () => { f[key] = key === "hours" || key === "limit" ? Number(s.value) : s.value; load(); });
    return s;
  };
  const serverSel = sel("server", [["", "All servers"]]);

  root.append(
    h("div", { class: "row between" }, h("h2", {}, "Monitor"), h("div", { class: "row" }, status, refreshBtn, pingBtn)),
    banners, stats, serversBox,
    h("div", { class: "card" }, h("div", { class: "row between" }, h("h3", {}, "Ping log"),
      h("div", { class: "row" }, serverSel, sel("state", [["", "Any state"], ["up", "up"], ["reachable", "reachable"], ["down", "down"]]),
        sel("hours", [[1, "1 h"], [6, "6 h"], [24, "24 h"], [72, "3 days"], [168, "7 days"]]), sel("limit", [[25, "25 lines"], [50, "50 lines"], [100, "100 lines"], [200, "200 lines"]]))),
      logsBox),
  );
  logsBox.className = "table-wrap";

  const fail = (e) => {
    if (e instanceof AuthError) { rerender(); return; }
    banners.replaceChildren(errBox(e));
  };

  async function load() {
    status.textContent = "Loading…";
    try {
      const [health, recent, logs] = await Promise.all([
        callTool("hub_health", { hours: f.hours }),
        callTool("hub_logs", { hours: 24, limit: 200 }),
        callTool("hub_logs", { ...(f.server && { server: f.server }), ...(f.state && { state: f.state }), hours: f.hours, limit: f.limit }),
      ]);
      if (!alive) return;
      draw(health, recent, logs);
      status.textContent = `Updated ${new Date().toLocaleTimeString()}`;
    } catch (e) {
      if (alive) { status.textContent = ""; fail(e); }
    }
  }

  function draw(health, recent, logs) {
    const b = [];
    if (health.stale) b.push(h("div", { class: "banner warn", role: "status" }, health.stale_hint || "Pings look stale."));
    const lost = health.config?.last_lost;
    if (lost) {
      b.push(h("div", { class: `banner ${lost.restored ? "ok" : "bad"}`, role: "status" },
        lost.restored ? "Keys disappeared earlier but are back: " : "Keys are missing after a deploy: ", lost.lost.join(", "), ` (${fmtTime(lost.t)})`));
    } else if (health.config?.keys_missing?.length) {
      b.push(h("div", { class: "banner warn", role: "status" }, "Keys not set: ", health.config.keys_missing.join(", ")));
    }
    banners.replaceChildren(...b);

    const rows = health.servers || [];
    const upCount = rows.filter((r) => r.state === "up" || r.state === "reachable").length;
    stats.replaceChildren(
      stat(`${upCount} / ${rows.length}`, "servers answering"),
      stat(health.last_run ? ago(health.last_run) : "never", "last ping run"),
      stat(String(health.config?.keys_present?.length ?? 0), "keys set"),
      stat(health.config?.keys_missing?.length ? String(health.config.keys_missing.length) : "0", "keys missing"),
    );

    // dots per server: oldest -> newest, last STRIP results
    const by = {};
    for (const r of [...recent].reverse()) (by[r.server] ||= []).push(r.state);

    const known = new Set(rows.map((r) => r.server));
    if (serverSel.options.length - 1 !== known.size) {
      serverSel.replaceChildren(h("option", { value: "" }, "All servers"), ...[...known].map((n) => h("option", { value: n }, n)));
      serverSel.value = f.server;
    }

    serversBox.replaceChildren(
      h("h3", {}, `Servers · last ${f.hours} h`),
      h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Server", "State", "Recent", "Uptime", "Avg", "Last OK", "Fails in a row", "Last error"].map((t) => h("th", {}, t)))),
        h("tbody", {}, rows.length ? rows.map((r) => h("tr", {},
          h("td", {}, h("b", {}, r.server)),
          h("td", {}, badge(r.state), r.status ? h("span", { class: "small muted" }, ` ${r.status}`) : null),
          h("td", {}, h("div", { class: "strip", role: "img", "aria-label": `Last results for ${r.server}` },
            cells(by[r.server]))),
          h("td", {}, r.uptime_pct == null ? "–" : `${r.uptime_pct}%`),
          h("td", {}, r.avg_ms == null ? "–" : `${r.avg_ms} ms`),
          h("td", {}, r.last_ok ? ago(r.last_ok) : "–"),
          h("td", {}, String(r.consecutive_failures)),
          h("td", { class: "err" }, r.last_error || ""),
        )) : h("tr", {}, h("td", { colspan: 8, class: "muted" }, "No servers attached.")))))
    );

    logsBox.replaceChildren(h("table", {},
      h("thead", {}, h("tr", {}, ["Time", "Server", "State", "HTTP", "ms", "Tries", "Trigger", "Error"].map((t) => h("th", {}, t)))),
      h("tbody", {}, logs.length ? logs.map((l) => h("tr", {},
        h("td", {}, fmtTime(l.t)), h("td", {}, l.server), h("td", {}, badge(l.state)), h("td", {}, l.status ?? "–"),
        h("td", {}, l.ms ?? "–"), h("td", {}, l.attempts ?? "–"), h("td", {}, l.trigger ?? ""), h("td", { class: "err" }, l.error || ""),
      )) : h("tr", {}, h("td", { colspan: 8, class: "muted" }, "No log lines for this filter.")))));
  }

  const cells = (states = []) => {
    const last = states.slice(-STRIP);
    const pad = STRIP - last.length;
    return Array.from({ length: STRIP }, (_, i) => h("i", { class: i < pad ? "" : last[i - pad] }));
  };
  const stat = (big, small) => h("div", { class: "stat" }, h("b", {}, big), h("span", {}, small));

  refreshBtn.addEventListener("click", load);
  pingBtn.addEventListener("click", async () => {
    pingBtn.disabled = true;
    status.textContent = "Pinging every server (sleeping ones can take a minute)…";
    try { await callTool("hub_ping_now", {}); } catch (e) { fail(e); }
    pingBtn.disabled = false;
    load();
  });

  load();
  timer = setInterval(() => { if (!document.hidden) load(); }, 60_000);
  return () => { alive = false; clearInterval(timer); };
}
