import { hasToken } from "./api.js";
import { monitorPage } from "./monitor.js";
import { configPage } from "./config.js";
import { assistantPage } from "./assistant.js";
import { connectCard } from "./connect.js";
import { h } from "./ui.js";

const pages = {
  monitor: { title: "Monitor", render: monitorPage, needsToken: true },
  config: { title: "Config", render: configPage, needsToken: false },
  lilyai: { title: "LilyAi", render: assistantPage, needsToken: true },
};

const view = document.getElementById("view");
const drawer = document.getElementById("drawer");
const scrim = document.getElementById("scrim");
const menuBtn = document.getElementById("menuBtn");
let cleanup = null;

function setDrawer(open) {
  drawer.classList.toggle("open", open);
  drawer.setAttribute("aria-hidden", String(!open));
  scrim.hidden = !open;
  menuBtn.setAttribute("aria-expanded", String(open));
  if (open) drawer.querySelector("a")?.focus();
  else if (document.activeElement && drawer.contains(document.activeElement)) menuBtn.focus();
}
menuBtn.addEventListener("click", () => setDrawer(!drawer.classList.contains("open")));
scrim.addEventListener("click", () => setDrawer(false));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") setDrawer(false); });
drawer.addEventListener("click", (e) => { if (e.target.closest("a")) setDrawer(false); });

function route() {
  const name = (location.hash.match(/^#\/(\w+)/) || [])[1];
  const key = pages[name] ? name : "monitor";
  const page = pages[key];
  if (typeof cleanup === "function") cleanup();
  cleanup = null;
  document.getElementById("pageTitle").textContent = page.title;
  document.title = `${page.title} · Lily MCP Hub`;
  for (const a of drawer.querySelectorAll("a")) {
    if (a.dataset.route === key) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  view.replaceChildren();
  if (page.needsToken && !hasToken()) {
    view.append(h("h2", {}, page.title), connectCard(route));
    return;
  }
  cleanup = page.render(view, { rerender: route });
}
addEventListener("hashchange", route);
route();
