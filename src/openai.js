// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// Gọi OpenAI (Responses API). Một trong hai nhà cung cấp AI của bot, chọn trên /admin → Settings → AI: xem ai.js → callAI.
import { aiModel, cfg, effortLevel, sideModel } from "./config.js";
import { recordUsage } from "./usage.js";
import { UserError, aiError, isTimeout } from "./util.js";

// Mức nghĩ cài trong Settings → giá trị gửi cho OpenAI ("off" = không nghĩ)
const EFFORT_API = { off: "none", low: "low", medium: "medium", high: "high" };

export async function callOpenAI(env, { instructions, input, schemaName, schema, maxTokens, effort, timeoutMs = 25000, side = false }) {
  if (!env.OPENAI_API_KEY) throw aiError("OPENAI_API_KEY is missing in Cloudflare", false);
  const body = {
    model: side ? sideModel(env, "openai") : aiModel(env, "openai"),
    instructions,
    input,
    // Tính cả phần AI nghĩ. Không bao giờ để dưới 4000: thấp hơn thì AI dễ nghĩ hết hạn mức trước khi viết câu trả lời.
    max_output_tokens: maxTokens || Math.max(4000, Number(cfg(env, "OPENAI_MAX_OUTPUT_TOKENS")) || 0),
    store: false,
    text: { format: { type: "json_schema", name: schemaName, schema, strict: true } },
    reasoning: { effort: EFFORT_API[effort] || EFFORT_API[effortLevel(env)] },
  };
  const send = async (payload) => {
    try {
      const res = await fetch(`${cfg(env, "OPENAI_BASE_URL")}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch((e) => {
        if (isTimeout(e)) throw e;
        return {};
      });
      return { res, data };
    } catch (e) {
      throw aiError(isTimeout(e) ? `the AI took longer than ${Math.round(timeoutMs / 1000)} s` : `could not reach OpenAI (${e?.message || e})`, true);
    }
  };
  let { res, data } = await send(body);
  // Model không nhận mức nghĩ này (vd model không có mức "none") → gửi lại, để model dùng mức mặc định của nó
  if (res.status === 400 && /reasoning|effort/i.test(data?.error?.message || "")) {
    const { reasoning, ...rest } = body;
    ({ res, data } = await send(rest));
  }
  if (res.ok) await recordUsage(env, "openai", data.model || body.model, data.usage); // lần gọi này đã tốn token, kể cả khi câu trả lời cụt
  if (!res.ok) throw aiError(`OpenAI ${res.status}: ${data?.error?.message || "unknown error"}`, res.status >= 500 || res.status === 429 || res.status === 408);
  const text =
    (typeof data.output_text === "string" && data.output_text) ||
    (data.output || [])
      .filter((o) => o.type === "message")
      .flatMap((o) => o.content || [])
      .filter((c) => c.type === "output_text")
      .map((c) => c.text)
      .join("");
  // status "incomplete": AI dùng hết hạn mức đầu ra, thường là khi còn đang nghĩ, chưa viết câu trả lời
  if (data.status === "incomplete" || !text)
    throw aiError(
      data.status === "incomplete" ? "the AI used up its output limit while thinking" : `OpenAI returned no text (status: ${data.status || "?"})`,
      true
    );
  try {
    return JSON.parse(text);
  } catch {
    throw aiError("the AI's answer was cut off", true);
  }
}

// Các model OpenAI mà khoá này dùng được, mới nhất trước. Bỏ model không phải để chat (embedding, ảnh, giọng nói, kiểm duyệt…).
const NOT_CHAT = /(embed|moderation|tts|whisper|dall-e|image|audio|realtime|transcribe|sora|babbage|davinci|search|computer-use|speech)/i;

export async function listOpenAIModels(env, key) {
  let res;
  try {
    res = await fetch(`${cfg(env, "OPENAI_BASE_URL")}/v1/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
  } catch (e) {
    throw Object.assign(new UserError(`Couldn't reach OpenAI (${e?.message || e})`), { status: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401)
    throw Object.assign(new UserError("OpenAI didn't accept this key. Check that you copied the whole key and that it hasn't been deleted."), { status: 401 });
  if (!res.ok) throw Object.assign(new UserError(`OpenAI ${res.status}: ${data?.error?.message || "unknown error"}`), { status: res.status });
  return (data.data || [])
    .filter((m) => typeof m?.id === "string" && !NOT_CHAT.test(m.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id))
    .map((m) => ({ id: m.id, created: m.created || 0 }));
}
