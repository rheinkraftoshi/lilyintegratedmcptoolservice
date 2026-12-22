const KEY = "lily.assistant";
export const DEFAULTS = { baseUrl: "https://api.openai.com/v1", apiKey: "", model: "auto", system: "", approveWrites: true };

export function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { return { ...DEFAULTS }; }
}
export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage blocked */ }
}
