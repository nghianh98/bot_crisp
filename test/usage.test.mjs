// Đếm token, ước tính chi phí, prompt cache. (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiAnalytics } from "../src/admin/api.js";
import { localNow } from "../src/time.js";
import { withConfig } from "../src/config.js";
import { buildIndex, loadKnowledge, splitArticles } from "../src/retrieval.js";
import { generateReply } from "../src/ai.js";
import { cacheMarks, callClaude, claudeRequest } from "../src/claude.js";
import { callOpenAI } from "../src/openai.js";
import { costOf, loadUsage, priceOf, tokensOf, usageSummary } from "../src/usage.js";
import { CLAUDE_KEY, KB_TEXT, REPLY, claudeSays, fakeKV, withFetch } from "./helpers.mjs";

test("AI usage: tokens are counted per call from what Claude and OpenAI report, failed calls are not", async () => {
  // Claude's input_tokens leaves out the cached part; OpenAI's already includes it
  assert.deepEqual(tokensOf("anthropic", { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 70 }), {
    i: 1050,
    c: 900,
    w: 50,
    o: 70,
  });
  assert.deepEqual(
    tokensOf("openai", {
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: 800 },
      output_tokens: 60,
      output_tokens_details: { reasoning_tokens: 40 },
    }),
    { i: 1000, c: 800, w: 0, o: 60 }
  );
  assert.deepEqual(tokensOf("openai", undefined), { i: 0, c: 0, w: 0, o: 0 });
  assert.deepEqual(tokensOf("anthropic", { input_tokens: "x", output_tokens: -5 }), { i: 0, c: 0, w: 0, o: 0 });

  const KB = fakeKV();
  const e = await withConfig({ KB, OPENAI_API_KEY: "sk", ANTHROPIC_API_KEY: "ak" });
  const answer = JSON.stringify({ reply: "hi" });
  const replies = [
    [
      "/v1/responses",
      200,
      {
        status: "completed",
        model: "gpt-x",
        output_text: answer,
        usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 60 },
      },
    ],
    ["/v1/responses", 200, { status: "incomplete", model: "gpt-x", output_text: "", usage: { input_tokens: 500, output_tokens: 4000 } }], // ran out of output: still cost tokens
    ["/v1/responses", 500, { error: { message: "boom" } }], // failed: nothing to count
    [
      "/v1/messages",
      200,
      {
        stop_reason: "end_turn",
        model: "claude-y",
        content: [{ type: "text", text: answer }],
        usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 50, output_tokens: 20 },
      },
    ],
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const [path, status, body] = replies.shift();
    assert.ok(String(url).includes(path));
    return new Response(JSON.stringify(body), { status });
  };
  const ask = { instructions: "i", input: [{ role: "user", content: "q" }], schemaName: "r", schema: { type: "object" }, timeoutMs: 5000 };
  try {
    await callOpenAI(e, ask);
    await assert.rejects(callOpenAI(e, ask), /output limit/);
    await assert.rejects(callOpenAI(e, ask), /500/);
    await callClaude(e, ask);
  } finally {
    globalThis.fetch = realFetch;
  }
  const { month } = localNow(e);
  const u = await loadUsage(e, month);
  assert.equal(u.calls, 3);
  assert.equal(u.input, 1000 + 500 + 150);
  assert.equal(u.written, 50);
  assert.equal(u.cached, 400 + 90);
  assert.equal(u.output, 60 + 4000 + 20);
  assert.deepEqual(
    u.models.map((x) => [x.provider, x.model, x.calls]),
    [
      ["OpenAI", "gpt-x", 2],
      ["Claude", "claude-y", 1],
    ]
  );
  assert.equal(u.days.length, 1);
  assert.ok(u.since > 0);
  // The Performance page gets it
  assert.equal((await apiAnalytics(e, month)).usage.calls, 3);
  assert.equal((await loadUsage({ ...e, KB: fakeKV() }, month)).calls, 0); // a month with nothing counted
});

test("AI usage: the cost is an estimate from list prices; models without a known price get none", () => {
  // Opus 5.5: $4 in, $5 cache write, $0.20 cache read, $20 out per million tokens
  const doc = {
    since: 1,
    days: {
      27: { "anthropic:claude-opus-5-5": { n: 2, i: 2000000, c: 500000, w: 300000, o: 100000 }, "openai:gpt-6-luna": { n: 1, i: 1000, c: 0, w: 0, o: 100 } },
    },
  };
  const s = usageSummary(doc);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  near(s.models[0].cost, 1.2 * 4 + 0.3 * 5 + 0.5 * 0.2 + 0.1 * 20); // 1.2M plain input + 0.3M cache write + 0.5M cache read + 0.1M output = 8.4
  assert.equal(s.models[1].cost, null); // no known price for gpt-6-luna: no number rather than a wrong one
  near(s.cost, 8.4);
  assert.deepEqual(s.unpriced, ["gpt-6-luna"]);
  // The model id the API reports may carry a date; an older model is not mistaken for a newer one
  assert.equal(priceOf("anthropic", "claude-opus-5-5-20261201").i, 4);
  assert.equal(priceOf("anthropic", "claude-opus-5").i, 5);
  assert.equal(priceOf("anthropic", "claude-unknown-9"), null);
  assert.equal(costOf(null, { i: 1, c: 0, w: 0, o: 1 }), null);
  // Nothing priced → no total at all (the page shows "–")
  assert.equal(usageSummary({ days: { 1: { "openai:gpt-6-luna": { n: 1, i: 10, c: 0, w: 0, o: 1 } } } }).cost, null);
  // Rows saved before the cache-write count existed still work
  near(usageSummary({ days: { 1: { "anthropic:claude-opus-5-5": { n: 1, i: 1000000, c: 0, o: 0 } } } }).cost, 4);
});

test("cache: Claude gets one cache mark after the fixed rules and one after the help center articles of the conversation", () => {
  assert.deepEqual(cacheMarks([10, 5, 5, 0, -3, Infinity], 11), [5, 10, 11]);
  assert.deepEqual([cacheMarks(11, 11), cacheMarks(undefined, 10), cacheMarks(0, 10), cacheMarks([7, 7], 10)], [[11], [], [], [7]]);
  assert.equal(cacheMarks([1, 2, 3, 4, 5], 10).length, 3); // Claude allows 4 marks, the bot never uses more than 3
  const schema = { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } };
  const input = [{ role: "user", content: "hi" }];
  const { body } = claudeRequest({ ANTHROPIC_MODEL: "claude-opus-5-5" }, { instructions: "FIXED|HEAD|rest", cacheChars: [5, 10], input, schema });
  assert.deepEqual(body.system, [
    { type: "text", text: "FIXED", cache_control: { type: "ephemeral" } },
    { type: "text", text: "|HEAD", cache_control: { type: "ephemeral" } },
    { type: "text", text: "|rest" },
  ]);
  // Nothing after the last mark: no empty block
  assert.deepEqual(
    claudeRequest({ ANTHROPIC_MODEL: "claude-opus-5-5" }, { instructions: "ABCD", cacheChars: [2, 4], input, schema }).body.system.map((b) => b.text),
    ["AB", "CD"]
  );
});

test("cache: the help center articles of a conversation stay the same while it is active", async () => {
  const arts = splitArticles(KB_TEXT).map((a, i) => ({ ...a, id: "/p" + i }));
  const pages = Object.fromEntries(arts.map((a, i) => ["page:/p" + i, a.text]));
  const KB = fakeKV({ "kb:text": KB_TEXT, "kb:index": JSON.stringify(buildIndex(arts)), ...pages });
  const switcher = [{ role: "user", content: "language switcher not showing" }];
  const refund = [{ role: "user", content: "refund invoice" }];
  const env = { KB, KB_FULL_CHARS: "100", KB_MAX_ARTICLES: "1" };

  const first = await loadKnowledge(env, switcher);
  assert.deepEqual(first.info.ids, ["/p2"]);
  // The next question needs another article: the kept one is unchanged (so Claude reads it from its cache) and the new one comes after it
  const next = await loadKnowledge(env, refund, null, { keep: first.info.ids });
  assert.equal(next.text, first.text);
  assert.match(next.more, /Plans and billing/);
  assert.doesNotMatch(next.extra, /Language switcher not showing: https|Plans and billing: https/); // both are loaded, so neither is listed as "not loaded"
  assert.deepEqual([next.info.ids, next.info.used], [["/p2"], 2]);
  assert.equal((await loadKnowledge(env, switcher, null, { keep: first.info.ids })).more, ""); // the same article again: nothing extra
  // Too many new articles, or the kept article is gone: choose again from scratch
  const reset = await loadKnowledge({ ...env, KB_STICKY_EXTRA: "0" }, refund, null, { keep: first.info.ids });
  assert.deepEqual([/Plans and billing/.test(reset.text), reset.more, reset.info.ids], [true, "", ["/p1"]]);
  assert.match((await loadKnowledge(env, refund, null, { keep: ["/gone"] })).text, /Plans and billing/);

  // The whole reply path, with Claude: the same two cache marks and the same cached text on every reply of the conversation
  const kv = fakeKV({
    "cfg:settings": JSON.stringify({ v: 3, aiProvider: "anthropic", claudeModel: "claude-opus-5-5" }),
    "secret:anthropic": JSON.stringify({ key: CLAUDE_KEY }),
    "kb:text": KB_TEXT,
    "kb:index": JSON.stringify(buildIndex(arts)),
    ...pages,
  });
  const e = await withConfig({ KB: kv, KB_FULL_CHARS: "100", KB_MAX_ARTICLES: "1" });
  const ask = async (history, session) =>
    (
      await withFetch(
        () => claudeSays(REPLY),
        () => generateReply(e, history, { session })
      )
    )[0].body.system;
  const one = await ask(switcher, "s1");
  assert.deepEqual(
    one.map((b) => !!b.cache_control),
    [true, true, false]
  );
  assert.match(one[1].text, /Language switcher not showing/);
  assert.deepEqual(JSON.parse(kv.m.get("kbsel:s1")).ids, ["/p2"]);
  const two = await ask(refund, "s1");
  assert.deepEqual([two[0].text, two[1].text], [one[0].text, one[1].text]); // byte for byte, so it is a cache hit
  assert.match(two[2].text, /Plans and billing[\s\S]*<\/help_center>/);
  assert.doesNotMatch(two[2].text, /Language switcher not showing/);
  // Another conversation, or the same one after the cache has expired, gets articles chosen for its own question
  assert.match((await ask(refund, "other"))[1].text, /Plans and billing/);
  kv.m.set("kbsel:s1", JSON.stringify({ ids: ["/p2"], at: Date.now() - 5 * 60000 }));
  const late = await ask(refund, "s1");
  assert.match(late[1].text, /Plans and billing/);
  assert.doesNotMatch(late[1].text, /Language switcher not showing/);
  assert.equal(late[0].text, one[0].text); // the rules are still the same for every customer
  // Without a session (the Test the bot box) nothing is remembered
  await ask(switcher, "");
  assert.equal(kv.m.has("kbsel:"), false);
});
