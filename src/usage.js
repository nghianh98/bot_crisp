// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// Lượng AI bot đã dùng. Mỗi lần gọi Claude/OpenAI có kết quả thì cộng 1 lần gọi và số token vào/ra, theo ngày và theo model.
// Mỗi tháng 1 tài liệu "usage:YYYY-MM": { since: lúc ghi lần gọi đầu tiên, days: { "27": { "openai:model": { n, i, c, o } } } }
// n = số lần gọi, i = token đầu vào (đã gồm phần đọc từ cache), c = phần đầu vào đọc từ cache, o = token đầu ra (đã gồm phần AI nghĩ).
// Số này là bot tự đếm từ phản hồi của nhà cung cấp, để đối chiếu với trang Usage của họ, không phải hoá đơn.
import { localNow } from "./time.js";
import { loadDoc, updateDoc } from "./store.js";

export const usageKey = (month) => `usage:${month}`;

const int = (v) => {
  const x = Math.round(Number(v));
  return Number.isFinite(x) && x > 0 ? x : 0;
};

/* Token của một lần gọi, từ object `usage` mà nhà cung cấp trả về.
   Claude: input_tokens không gồm phần cache, nên đầu vào = input + cache đọc + cache ghi. OpenAI: input_tokens đã gồm phần cache. */
export function tokensOf(provider, usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  if (provider === "anthropic") {
    const read = int(u.cache_read_input_tokens);
    return { i: int(u.input_tokens) + read + int(u.cache_creation_input_tokens), c: read, o: int(u.output_tokens) };
  }
  return { i: int(u.input_tokens), c: int(u.input_tokens_details?.cached_tokens), o: int(u.output_tokens) };
}

// Không bao giờ ném lỗi: không ghi được số liệu thì bot vẫn phải trả lời khách.
export async function recordUsage(env, provider, model, usage) {
  if (!env.KB) return;
  try {
    const t = tokensOf(provider, usage);
    const { month, day } = localNow(env);
    const key = `${provider}:${model || "?"}`;
    await updateDoc(env, usageKey(month), (cur) => {
      const doc = cur && typeof cur === "object" ? cur : {};
      doc.since ||= Date.now();
      const row = ((doc.days ||= {})[day] ||= {})[key] ||= { n: 0, i: 0, c: 0, o: 0 };
      row.n += 1;
      row.i += t.i;
      row.c += t.c;
      row.o += t.o;
      return doc;
    });
  } catch (e) {
    console.warn("[usage] Lỗi:", e?.message || e);
  }
}

const PROVIDER_LABEL = { anthropic: "Claude", openai: "OpenAI" };

// Tài liệu của một tháng → số liệu cho trang Performance. Tháng chưa có lần gọi nào → calls = 0.
export function usageSummary(doc) {
  const sum = { since: Number(doc?.since) || 0, calls: 0, input: 0, cached: 0, output: 0, models: [], days: [] };
  const models = {};
  for (const [d, rows] of Object.entries(doc?.days && typeof doc.days === "object" ? doc.days : {})) {
    const day = { d: Number(d), calls: 0, input: 0, output: 0 };
    for (const [key, r] of Object.entries(rows || {})) {
      const calls = int(r?.n), input = int(r?.i), cached = int(r?.c), output = int(r?.o);
      const at = key.indexOf(":");
      const provider = key.slice(0, at);
      const m = (models[key] ||= { provider: PROVIDER_LABEL[provider] || provider, model: key.slice(at + 1), calls: 0, input: 0, cached: 0, output: 0 });
      m.calls += calls; m.input += input; m.cached += cached; m.output += output;
      day.calls += calls; day.input += input; day.output += output;
      sum.calls += calls; sum.input += input; sum.cached += cached; sum.output += output;
    }
    sum.days.push(day);
  }
  sum.days.sort((a, b) => a.d - b.d);
  sum.models = Object.values(models).sort((a, b) => b.input + b.output - (a.input + a.output));
  return sum;
}

export const loadUsage = async (env, month) => usageSummary(await loadDoc(env, usageKey(month), null));
