// Đồ dùng chung cho các file test: KV giả, tin nhắn Crisp giả, câu trả lời AI giả.
// Chạy test: npm test. `npm run build` chạy test trước, nên test lỗi thì không deploy được.

export const env = { BOT_NAME: "Bot" };
export const msg = (from, content, t, extra = {}) => ({ from, type: "text", content, timestamp: t, fingerprint: t, ...extra });
export const bot = (content, t, extra = {}) => msg("operator", content, t, { user: { nickname: "Bot" }, ...extra });

export function fakeKV(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k) };
}

export const article = (url, title, body) => `<article url="${url}" title="${title}">\n${body}\n</article>`;
export const KB_TEXT = [
  article("https://h/install", "Install the app", "Open the Shopify App Store and click Add app. Approve the permissions."),
  article("https://h/billing", "Plans and billing", "Upgrade or downgrade your plan. Refunds are handled by the team. Invoices are in Shopify."),
  article(
    "https://h/switcher",
    "Language switcher not showing",
    "If the switcher does not appear on the storefront, enable the app embed in the theme editor."
  ),
  article("https://h/glossary", "Glossary", "Keep brand names untranslated with glossary rules."),
].join("\n\n");

export const resolved = (t, from = "operator") => ({ from, type: "event", content: { namespace: "state:resolved" }, timestamp: t });

/* ------------------------------ AI providers: OpenAI and Claude ------------------------------ */

export const CLAUDE_KEY = `sk-ant-test-${"k".repeat(32)}`; // made up for the tests
export const OPENAI_KEY = `sk-test-${"k".repeat(32)}`;
export const claudeSays = (obj, extra = {}) =>
  new Response(
    JSON.stringify({
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "" },
        { type: "text", text: JSON.stringify(obj) },
      ],
      ...extra,
    })
  );
export const openaiSays = (obj) => new Response(JSON.stringify({ status: "completed", output_text: JSON.stringify(obj) }));
export const REPLY = { reply: "Hi there.", action: "answer", category: "other", knowledge_gap: false, urgent: false, priority: "P4", sources: [] };
/** Run fn with fetch replaced by handler(url, options); → every call the code made */
export async function withFetch(handler, fn) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opt = {}) => {
    const call = { url: String(url), method: opt.method || "GET", headers: opt.headers || {}, body: opt.body ? JSON.parse(opt.body) : null };
    calls.push(call);
    return handler(call);
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
  return calls;
}

/* ------------------------------ Report: the bot alone, or a person was needed ------------------------------ */

/* ------------------------------ Export customer questions (from Crisp) ------------------------------ */
