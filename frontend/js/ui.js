// Tiny DOM helpers. Everything is built with textContent/createTextNode, never innerHTML,
// because log lines and tool output come from remote servers.
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export function badge(state) {
  const s = String(state || "no data");
  const cls = ["up", "reachable", "down", "connected", "error", "skipped"].includes(s) ? s : "none";
  return h("span", { class: `badge b-${cls}` }, s);
}

export function fmtTime(iso) {
  if (!iso) return "never";
  const d = new Date(iso);
  return isNaN(d) ? String(iso) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function ago(iso) {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export const pretty = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

export function errBox(e, kind = "bad") {
  return h("div", { class: `banner ${kind}`, role: "alert" }, e instanceof Error ? e.message : String(e));
}
