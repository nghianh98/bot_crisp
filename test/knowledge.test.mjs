// Tìm bài help center và câu hỏi thiếu kiến thức (Suggestions). (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { respond } from "../src/bot.js";
import { localNow } from "../src/time.js";
import { withConfig } from "../src/config.js";
import { openGaps } from "../src/stats.js";
import { buildIndex, loadKnowledge, rank, select, splitArticles } from "../src/retrieval.js";
import { KB_TEXT, bot, fakeKV, msg } from "./helpers.mjs";

test("retrieval ranks the matching article first and respects the budget", () => {
  const arts = splitArticles(KB_TEXT);
  assert.equal(arts.length, 4);
  const index = buildIndex(arts);
  const scores = rank(index, "the language switcher is not showing on my store");
  assert.equal(scores.indexOf(Math.max(...scores)), 2);
  assert.deepEqual(select(index, { query: "refund invoice", max: 1 }).chosen, [1]);
  assert.deepEqual(select(index, { query: "zzz", picked: [3], max: 1 }).chosen, [3]); // the AI's pick by title wins
  assert.equal(select(index, { query: "", max: 2 }).chosen.length, 2); // nothing matches → still returns articles
  const tight = select(index, { query: "switcher theme embed install app", budget: 10, max: 5 });
  assert.equal(tight.chosen.length, 1); // always at least one article, never over budget after that
});

test("loadKnowledge: small help center goes in whole, large one is narrowed down", async () => {
  const history = [{ role: "user", content: "language switcher not showing" }];
  const index = buildIndex(splitArticles(KB_TEXT).map((a, i) => ({ ...a, id: "/p" + i })));
  const pages = Object.fromEntries(splitArticles(KB_TEXT).map((a, i) => ["page:/p" + i, a.text]));
  const KB = fakeKV({ "kb:text": KB_TEXT, "kb:index": JSON.stringify(index), ...pages });
  const small = await loadKnowledge({ KB }, history);
  assert.equal(small.text, KB_TEXT);
  assert.equal(small.info, undefined);
  const big = await loadKnowledge({ KB, KB_FULL_CHARS: "100", KB_MAX_ARTICLES: "1" }, history);
  assert.match(big.text, /Language switcher not showing/);
  assert.doesNotMatch(big.text, /Plans and billing/);
  assert.match(big.extra, /Plans and billing: https:\/\/h\/billing/);
  assert.deepEqual([big.info.used, big.info.total], [1, 4]);
  // The AI's rewritten question and picks are used, and a failing refine step falls back to keywords
  const refined = await loadKnowledge({ KB, KB_FULL_CHARS: "100", KB_MAX_ARTICLES: "1" }, [{ role: "user", content: "vẫn không được" }], async () => ({
    question: "How do I get a refund?",
    keywords: ["refund"],
    articles: [1],
  }));
  assert.match(refined.text, /Plans and billing/);
  const failed = await loadKnowledge({ KB, KB_FULL_CHARS: "100", KB_MAX_ARTICLES: "1" }, history, async () => {
    throw new Error("slow");
  });
  assert.match(failed.text, /Language switcher not showing/);
  // Help center synced before the index existed: works from kb:text
  const legacy = await loadKnowledge({ KB: fakeKV({ "kb:text": KB_TEXT }), KB_FULL_CHARS: "100", KB_MAX_ARTICLES: "1" }, history);
  assert.match(legacy.text, /Language switcher not showing/);
});

test("suggestions: one item per issue: a follow-up on the same issue adds none, a different issue adds one", async () => {
  const now = Date.now();
  const KB = fakeKV();
  const messages = [msg("user", "it says my theme needs to be analyzed", now - 9000)];
  const asked = []; // what the AI was sent each time
  let repeat = 0; // the AI's verdict for the next reply
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opt = {}) => {
    url = String(url);
    if (url.includes("/v1/responses")) {
      const req = JSON.parse(opt.body);
      asked.push(req);
      const out = { reply: `Reply ${asked.length}`, action: "ask_info", category: "other", knowledge_gap: true, urgent: false, priority: "P3", sources: [] };
      if (req.text.format.schema.required.includes("gap_repeat")) out.gap_repeat = repeat;
      return new Response(JSON.stringify({ status: "completed", output_text: JSON.stringify(out) }));
    }
    const u = new URL(url);
    if ((opt.method || "GET") === "GET") {
      if (u.pathname.endsWith("/messages")) return new Response(JSON.stringify({ error: false, data: u.searchParams.has("timestamp_before") ? [] : messages }));
      return new Response(JSON.stringify({ error: false, data: { segments: [], data: {} } }));
    }
    return new Response(JSON.stringify({ error: false, data: {} }));
  };
  try {
    const e = await withConfig({ KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", OPENAI_API_KEY: "sk", BOT_MODE: "always", BOT_NAME: "Bot" });
    const month = localNow(e).month;
    const gaps = () => JSON.parse(KB.m.get(`log:${month}`)).items.map((x) => x.gap);
    const say = async (text, t) => {
      if (asked.length) messages.push(bot(`Reply ${asked.length}`, t - 500));
      if (text) messages.push(msg("user", text, t));
      await respond(e, "w", "s", { fingerprint: messages.at(-1).fingerprint });
    };
    // Issue 1, first message: nothing open yet, so the AI is not asked about earlier gaps
    await say(null, 0);
    assert.equal(asked[0].instructions.includes("<open_gaps>"), false);
    assert.equal(asked[0].text.format.schema.required.includes("gap_repeat"), false);
    // Issue 1, the customer sends the details the bot asked for: same issue, no second item
    repeat = 1;
    await say("1. Dawn 2. In switcher page 4. 9128", now - 7000);
    assert.match(asked[1].instructions, /<open_gaps>[\s\S]*1\. it says my theme needs to be analyzed/);
    assert.deepEqual(gaps(), [true, false]);
    // Issue 2 in the same chat, while issue 1 is still open: it gets its own item
    repeat = 0;
    await say("does it support bidirectional translation?", now - 5000);
    assert.deepEqual(gaps(), [true, false, true]);
    // Issue 2, a follow-up message: the AI now sees both open items and points at the second
    repeat = 2;
    await say("I mean Arabic to English and back", now - 3000);
    assert.match(asked[3].instructions, /2\. does it support bidirectional translation\?/);
    assert.deepEqual(gaps(), [true, false, true, false]);
    assert.equal(JSON.parse(KB.m.get(`stats:${month}`)).bot.gaps, 2);
    assert.deepEqual(
      (await openGaps(e, "s")).map((x) => x.q),
      ["it says my theme needs to be analyzed", "does it support bidirectional translation?"]
    );
    assert.deepEqual(await openGaps(e, "other-chat"), []);
  } finally {
    globalThis.fetch = realFetch;
  }
});
