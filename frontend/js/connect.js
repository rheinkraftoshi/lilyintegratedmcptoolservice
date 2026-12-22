import { h } from "./ui.js";
import { setToken, rpc, AuthError } from "./api.js";

// Token form used by the Config page and as the gate in front of Monitor / LilyAi.
export function connectCard(onDone, current = false) {
  const input = h("input", { type: "password", autocomplete: "off", spellcheck: "false", id: "tok", placeholder: "Hub token" });
  const remember = h("input", { type: "checkbox", id: "rem" });
  const msg = h("div", { class: "small muted", "aria-live": "polite" });
  const save = h("button", { class: "btn primary", type: "button" }, current ? "Replace and test" : "Connect");
  save.addEventListener("click", async () => {
    const t = input.value.trim();
    if (!t) { msg.textContent = "Paste the token first."; return; }
    save.disabled = true;
    msg.textContent = "Testing…";
    setToken(t, remember.checked);
    try {
      await rpc("tools/list", {}, 30_000);
      input.value = "";
      onDone();
    } catch (e) {
      if (e instanceof AuthError) setToken("", false);
      msg.textContent = e instanceof Error ? e.message : String(e);
      save.disabled = false;
    }
  });
  return h("section", { class: "card" },
    h("h3", {}, current ? "Hub token" : "Connect to the hub"),
    h("p", { class: "muted small" }, "This is the MCP_HUB_TOKEN secret from Cloudflare. It is kept in this browser only and sent to this hub, nowhere else."),
    h("label", { class: "field", for: "tok" }, h("span", {}, "Token"), input),
    h("label", { class: "check", for: "rem" }, remember, "Remember on this device (otherwise it is forgotten when the tab closes)"),
    h("div", { class: "row" }, save, msg),
  );
}
