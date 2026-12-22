// "auto" model: LilyAi asks the provider which models the key can use and picks one.
const NOT_CHAT = /embed|whisper|tts|audio|realtime|image|dall-e|sora|moderation|transcri|rerank|guard|search|instruct|codex|computer|deep-research|babbage|davinci/i;
const COSTLY = /(^|[-/:])(pro|opus)([-/:]|$)/i;
const LIGHT = /(^|[-/:])(mini|flash|haiku|small|lite)([-/:]|$)/i;

export const isAuto = (model) => !model || model.trim().toLowerCase() === "auto";

/** Candidates, best first: the provider's own auto router, then light chat models, then the rest; newest first. */
export function rankModels(list) {
  const models = list.filter((m) => typeof m?.id === "string" && !NOT_CHAT.test(m.id));
  const rank = (m) => (/(^|\/)auto$/i.test(m.id) ? 0 : COSTLY.test(m.id) ? 3 : LIGHT.test(m.id) ? 1 : 2);
  return models.sort((a, b) => rank(a) - rank(b) || (b.created ?? 0) - (a.created ?? 0)).map((m) => m.id);
}

export async function fetchModels(base, apiKey) {
  const res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(30_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `Model provider answered HTTP ${res.status} when listing models`);
  const ids = rankModels(Array.isArray(body) ? body : body.data ?? []);
  if (!ids.length) throw new Error("Auto found no chat model at this provider. Type a model name in Config.");
  return ids;
}
