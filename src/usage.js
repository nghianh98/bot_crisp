// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// Lượng AI bot đã dùng. Mỗi lần gọi Claude/OpenAI có kết quả thì cộng 1 lần gọi và số token vào/ra, theo ngày và theo model.
// Mỗi tháng 1 tài liệu "usage:YYYY-MM": { since: lúc ghi lần gọi đầu tiên, days: { "27": { "openai:model": { n, i, c, o } } } }
// n = số lần gọi, i = token đầu vào (đã gồm phần cache), c = phần đọc từ cache, w = phần ghi vào cache (chỉ Claude), o = token đầu ra (đã gồm phần AI nghĩ).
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
    const wrote = int(u.cache_creation_input_tokens);
    return { i: int(u.input_tokens) + read + wrote, c: read, w: wrote, o: int(u.output_tokens) };
  }
  return { i: int(u.input_tokens), c: int(u.input_tokens_details?.cached_tokens), w: 0, o: int(u.output_tokens) };
}

/* Giá niêm yết, USD cho 1 triệu token: đầu vào, ghi cache, đọc cache, đầu ra. Lấy từ trang giá của Claude và OpenAI ngày 27/11/2026.
   Chỉ để ƯỚC TÍNH trên trang Performance (không tính giảm giá, gói riêng…): giá đổi thì sửa ở đây. Model không có trong bảng thì không có giá.
   Haiku 5.5: lấy giá cho prompt ≤ 100k token (bot gửi cỡ vài chục nghìn). OpenAI không tính riêng phần ghi cache. */
const P = (i, w, r, o) => ({ i, w, r, o });
const CLAUDE_OPUS = P(5, 6.25, 0.5, 25);
const CLAUDE_SONNET4 = P(3, 3.75, 0.3, 15);
const PRICES = {
  anthropic: {
    "claude-fable-5-2": P(8, 10, 0.2, 40),
    "claude-mythos-5-2": P(8, 10, 0.2, 40),
    "claude-fable-5-1": P(10, 12.5, 0.25, 50),
    "claude-mythos-5-1": P(10, 12.5, 0.25, 50),
    "claude-fable-5": P(10, 12.5, 1, 50),
    "claude-mythos-5": P(10, 12.5, 1, 50),
    "claude-opus-5-5": P(4, 5, 0.2, 20),
    "claude-opus-5": CLAUDE_OPUS,
    "claude-opus-4-8": CLAUDE_OPUS,
    "claude-opus-4-7": CLAUDE_OPUS,
    "claude-opus-4-6": CLAUDE_OPUS,
    "claude-opus-4-5": CLAUDE_OPUS,
    "claude-opus-4-1": P(15, 18.75, 1.5, 75),
    "claude-opus-4": P(15, 18.75, 1.5, 75),
    "claude-sonnet-5-5": P(2, 2.5, 0.1, 10),
    "claude-sonnet-5": P(2, 2.5, 0.2, 10),
    "claude-sonnet-4-6": CLAUDE_SONNET4,
    "claude-sonnet-4-5": CLAUDE_SONNET4,
    "claude-sonnet-4": CLAUDE_SONNET4,
    "claude-haiku-5-5": P(0.1, 0.125, 0.01, 0.5),
    "claude-haiku-4-5": P(1, 1.25, 0.1, 5),
  },
  openai: {
    "gpt-6.2-astra": P(8, 8, 0.4, 40),
    "gpt-6.2-sol": P(2, 2, 0.1, 10),
    "gpt-6-astra": P(10, 10, 1, 50),
    "gpt-6.1-sol": P(2, 2, 0.1, 10),
  },
};

// Id model có thể kèm ngày ("claude-opus-5-5-20261201") hoặc "-latest": bỏ phần đó rồi tra bảng. Không có → null.
export function priceOf(provider, model) {
  const id = String(model || "")
    .toLowerCase()
    .replace(/-(latest|\d{8})$/, "");
  return PRICES[provider]?.[id] || null;
}

// Tiền ước tính (USD) của một số token: đầu vào không cache + ghi cache + đọc cache + đầu ra. Không có giá → null.
export const costOf = (price, t) => (price ? (Math.max(0, t.i - t.c - t.w) * price.i + t.w * price.w + t.c * price.r + t.o * price.o) / 1e6 : null);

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
      const row = (((doc.days ||= {})[day] ||= {})[key] ||= { n: 0, i: 0, c: 0, w: 0, o: 0 });
      row.n += 1;
      row.i += t.i;
      row.c += t.c;
      row.w = (row.w || 0) + t.w; // số liệu ghi trước khi có phần ghi cache thì chưa có w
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
  const sum = { since: Number(doc?.since) || 0, calls: 0, input: 0, cached: 0, written: 0, output: 0, cost: null, unpriced: [], models: [], days: [] };
  const models = {};
  for (const [d, rows] of Object.entries(doc?.days && typeof doc.days === "object" ? doc.days : {})) {
    const day = { d: Number(d), calls: 0, input: 0, output: 0 };
    for (const [key, r] of Object.entries(rows || {})) {
      const calls = int(r?.n),
        input = int(r?.i),
        cached = int(r?.c),
        written = int(r?.w),
        output = int(r?.o);
      const at = key.indexOf(":");
      const provider = key.slice(0, at);
      const m = (models[key] ||= {
        provider: PROVIDER_LABEL[provider] || provider,
        model: key.slice(at + 1),
        code: provider,
        calls: 0,
        input: 0,
        cached: 0,
        written: 0,
        output: 0,
        cost: null,
      });
      m.calls += calls;
      m.input += input;
      m.cached += cached;
      m.written += written;
      m.output += output;
      day.calls += calls;
      day.input += input;
      day.output += output;
      sum.calls += calls;
      sum.input += input;
      sum.cached += cached;
      sum.written += written;
      sum.output += output;
    }
    sum.days.push(day);
  }
  sum.days.sort((a, b) => a.d - b.d);
  sum.models = Object.values(models).sort((a, b) => b.input + b.output - (a.input + a.output));
  for (const m of sum.models) {
    m.cost = costOf(priceOf(m.code, m.model), { i: m.input, c: m.cached, w: m.written, o: m.output });
    delete m.code;
    if (m.cost == null) sum.unpriced.push(m.model);
    else sum.cost = (sum.cost || 0) + m.cost;
  }
  return sum;
}

export const loadUsage = async (env, month) => usageSummary(await loadDoc(env, usageKey(month), null));
