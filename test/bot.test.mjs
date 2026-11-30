// Luồng trả lời: shouldAnswer, lịch sử chat, ảnh, tin từ Crisp, chat đã Resolve. (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { capHistory, oddShapes, pauseHours, resolvedSinceLastReply, respond, shouldAnswer, teamNotes, toHistory } from "../src/bot.js";
import { withConfig, effortLevel } from "../src/config.js";
import { freshTimestamp, getMessages, verifySignature } from "../src/crisp.js";
import { notesBlock } from "../src/ai.js";
import { bot, env, fakeKV, msg, resolved } from "./helpers.mjs";

test("shouldAnswer: only when the customer's message is the last one and is the one we were woken for", () => {
  const ms = [msg("user", "hi", 1), bot("hello", 2), msg("user", "help", 3)];
  assert.equal(shouldAnswer(ms, 3), true);
  assert.equal(shouldAnswer(ms, 1), false); // a newer customer message exists
  assert.equal(shouldAnswer([...ms, msg("operator", "on it", 4)], 3), false);
  assert.equal(shouldAnswer([...ms, { from: "operator", type: "note", content: "x", timestamp: 4 }], 3), true); // notes don't count
});

test("toHistory merges turns, keeps images, drops notes", () => {
  const ms = [
    msg("user", "it is broken", 1),
    { from: "user", type: "file", content: { name: "a.png", url: "https://x/a.png", type: "image/png" }, timestamp: 2 },
    { from: "operator", type: "note", content: "secret", timestamp: 3 },
    bot("which page?", 4),
    msg("user", "checkout", 5),
  ];
  const h = toHistory(ms, 20);
  assert.equal(h.length, 3);
  assert.deepEqual(h[0].images, ["https://x/a.png"]);
  assert.ok(!JSON.stringify(h).includes("secret"));
  assert.deepEqual(toHistory([msg("user", "q", 1), bot("a", 2)], 20), []); // nothing to answer
});

test("capHistory drops the oldest turns and starts with the customer", () => {
  const h = [
    { role: "user", content: "a".repeat(50) },
    { role: "assistant", content: "b".repeat(50) },
    { role: "user", content: "c".repeat(50) },
  ];
  assert.deepEqual(capHistory(h, 1000), h);
  assert.deepEqual(
    capHistory(h, 120).map((x) => x.role),
    ["user"]
  );
  assert.equal(capHistory(h, 1).length, 1); // always keeps the last turn
});

test("teamNotes keeps the team's notes, not the bot's", () => {
  const ms = [
    { from: "operator", type: "note", content: "Refunded on Monday", timestamp: 2, user: { nickname: "Linh" } },
    { from: "operator", type: "note", content: "handoff note", timestamp: 3, user: { nickname: "Bot" } },
    msg("user", "hi", 1),
  ];
  const notes = teamNotes(env, ms);
  assert.deepEqual(
    notes.map((n) => n.text),
    ["Refunded on Monday"]
  );
  assert.match(notesBlock("Acme", notes), /Linh, 1970-01-01: Refunded on Monday/);
  assert.equal(notesBlock("Acme", []), "");
});

test("pauseHours measures the gap before the customer's latest messages", () => {
  const H = 3600000;
  assert.equal(pauseHours([msg("user", "a", 0), bot("b", H), msg("user", "c", 4 * H), msg("user", "d", 4 * H + 5)]), 3);
});

test("getMessages pages back through the whole conversation", async () => {
  const pages = { "": [msg("user", "c", 30), msg("user", "d", 40)], 30: [msg("user", "a", 10), msg("user", "b", 20)], 10: [] };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const before = new URL(url).searchParams.get("timestamp_before") || "";
    calls.push(before);
    return new Response(JSON.stringify({ error: false, data: pages[before] }), { status: 200 });
  };
  try {
    const all = await getMessages({ CRISP_IDENTIFIER: "i", CRISP_KEY: "k" }, "w", "s");
    assert.deepEqual(
      all.map((x) => x.content),
      ["a", "b", "c", "d"]
    );
    assert.deepEqual(calls, ["", "30", "10"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("verifySignature accepts Crisp's signature on the raw body and rejects others", async () => {
  const raw = '{"event":"message:send","data":{"content":"xin chào"}}';
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("s3cret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`[123;${raw}]`));
  const sig = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(await verifySignature("s3cret", raw, JSON.parse(raw), "123", sig), true);
  assert.equal(await verifySignature("other", raw, JSON.parse(raw), "123", sig), false);
  assert.equal(await verifySignature("s3cret", raw, JSON.parse(raw), "124", sig), false);
  assert.equal(await verifySignature("", raw, JSON.parse(raw), "123", sig), false);
});

test("freshTimestamp rejects old requests, in seconds or milliseconds", () => {
  const now = 1_800_000_000_000;
  assert.equal(freshTimestamp(String(now - 60000), now), true);
  assert.equal(freshTimestamp(String(now - 11 * 60000), now), false);
  assert.equal(freshTimestamp(String((now - 60000) / 1000), now), true);
  assert.equal(freshTimestamp("garbage", now), true);
});

test("effort 'high' only when replies can run long", () => {
  assert.equal(effortLevel({ OPENAI_REASONING_EFFORT: "high" }), "medium");
  assert.equal(effortLevel({ OPENAI_REASONING_EFFORT: "high", __long: true }), "high");
});

test("resolvedSinceLastReply: a customer who writes again after Resolve starts a new chat", () => {
  const human = (c, t) => msg("operator", c, t, { user: { nickname: "Linh" } });
  assert.equal(resolvedSinceLastReply([msg("user", "a", 1), human("done", 2), resolved(3), msg("user", "hi again", 4)]), true);
  assert.equal(resolvedSinceLastReply([msg("user", "a", 1), human("done", 2), msg("user", "thanks", 3)]), false); // never resolved
  assert.equal(resolvedSinceLastReply([msg("user", "a", 1), resolved(2), human("one more thing", 3), msg("user", "ok", 4)]), false); // team wrote after the resolve
  assert.equal(resolvedSinceLastReply([msg("user", "a", 1), human("done", 2), resolved(3)]), false); // no new customer message
  // The resolve event itself must not count as "someone already replied"
  assert.equal(shouldAnswer([msg("user", "a", 1), human("done", 2), resolved(3, "user"), msg("user", "hi again", 4), resolved(5)], 4), true);
});

test("respond: bot answers again in a resolved chat even when the resolve webhook never arrived", async () => {
  const now = Date.now();
  const history = [
    msg("user", "old question", now - 5000),
    msg("operator", "fixed it", now - 4000, { user: { nickname: "Linh" } }),
    resolved(now - 3000),
    msg("user", "new question", now - 1000),
  ];
  const run = async (messages) => {
    const KB = fakeKV({ "state:s": "human" });
    const sent = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opt = {}) => {
      url = String(url);
      if (url.includes("/v1/responses"))
        return new Response(
          JSON.stringify({
            status: "completed",
            output_text: JSON.stringify({
              reply: "Here you go.",
              action: "answer",
              category: "how-to",
              knowledge_gap: false,
              urgent: false,
              priority: "P4",
              sources: [],
            }),
          })
        );
      const u = new URL(url);
      if ((opt.method || "GET") === "GET") {
        if (u.pathname.endsWith("/messages"))
          return new Response(JSON.stringify({ error: false, data: u.searchParams.has("timestamp_before") ? [] : messages }));
        return new Response(JSON.stringify({ error: false, data: { segments: ["bot-paused"], data: {} } }));
      }
      const body = JSON.parse(opt.body || "{}");
      if (opt.method === "POST" && body.type === "text") sent.push(body.content);
      return new Response(JSON.stringify({ error: false, data: {} }));
    };
    try {
      const e = await withConfig({ KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", OPENAI_API_KEY: "sk", BOT_MODE: "always", BOT_NAME: "Bot" });
      await respond(e, "w", "s", { fingerprint: messages.at(-1).fingerprint });
    } finally {
      globalThis.fetch = realFetch;
    }
    return { sent, state: KB.m.get("state:s") ?? null };
  };
  assert.deepEqual(await run(history), { sent: ["Here you go."], state: null });
  // Not resolved: a teammate is still handling it, the bot stays quiet
  assert.deepEqual(await run(history.filter((x) => x.type !== "event")), { sent: [], state: "human" });
});

test("respond: the 'Did that answer your question?' buttons go out only once the answer is in the chat", async () => {
  const now = Date.now();
  const messages = [msg("user", "How do I add a language?", now - 1000)];
  const run = async (answerShowsUpAfter) => {
    const calls = [];
    let checks = 0;
    const json = (data, status = 200) =>
      new Response(JSON.stringify(status === 200 ? { error: false, data } : { error: true, reason: "message_not_found" }), { status });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opt = {}) => {
      url = String(url);
      const method = opt.method || "GET";
      if (url.includes("/v1/responses")) {
        const r = { reply: "Open Languages and click Add.", action: "answer", category: "how-to", knowledge_gap: false, urgent: false, priority: "P4" };
        return new Response(
          JSON.stringify({ status: "completed", output_text: JSON.stringify({ ...r, sources: ["s1"], questions: [], solved: false, review_ok: false }) })
        );
      }
      const u = new URL(url);
      if (method === "POST" && u.pathname.endsWith("/message")) {
        const body = JSON.parse(opt.body);
        calls.push(body.type);
        return json(body.type === "text" ? { fingerprint: 777 } : {});
      }
      if (method === "GET" && u.pathname.endsWith("/message/777")) {
        calls.push("check");
        return ++checks < answerShowsUpAfter ? json(null, 404) : json({ fingerprint: 777 });
      }
      if (method === "GET" && u.pathname.endsWith("/messages")) return json(u.searchParams.has("timestamp_before") ? [] : messages);
      return json({ segments: [], data: {} });
    };
    try {
      const e = await withConfig({
        KB: fakeKV(),
        CRISP_IDENTIFIER: "i",
        CRISP_KEY: "k",
        OPENAI_API_KEY: "sk",
        BOT_MODE: "always",
        BOT_NAME: "Bot",
        ORDER_WAIT_MS: "1",
      });
      await respond(e, "w", "s", { fingerprint: messages.at(-1).fingerprint });
    } finally {
      globalThis.fetch = realFetch;
    }
    return calls;
  };
  // Crisp has the answer on the second check: then the buttons go out
  assert.deepEqual(await run(2), ["text", "check", "check", "picker"]);
  // Crisp still doesn't show it after a few checks: the buttons go out anyway, never before the answer
  assert.deepEqual(await run(99), ["text", "check", "check", "check", "check", "picker"]);
});

test("toHistory reads every way Crisp can send an image with a message", () => {
  const user = (extra, t) => ({ from: "user", timestamp: t, fingerprint: t, ...extra });
  // 1. text typed together with an attached image: the message carries an attachments list
  let h = toHistory(
    [
      user(
        { type: "text", content: "what is wrong?", attachments: [{ name: "image.png", url: "https://storage.crisp.chat/a/image.png", type: "image/png" }] },
        1
      ),
    ],
    20
  );
  assert.equal(h[0].content, "what is wrong?\n[sent a file: image.png]");
  assert.deepEqual(h[0].images, ["https://storage.crisp.chat/a/image.png"]);
  // 2. attachments wrapped as { content: {...} }, or inside content
  h = toHistory([user({ type: "text", content: "see", attachments: [{ content: { name: "s.jpg", url: "https://x/s.jpg", type: "image/jpeg" } }] }, 1)], 20);
  assert.deepEqual(h[0].images, ["https://x/s.jpg"]);
  h = toHistory([user({ type: "text", content: { text: "see", attachments: [{ name: "s.webp", url: "https://x/s.webp", type: "image/webp" }] } }, 1)], 20);
  assert.equal(h[0].content, "see\n[sent a file: s.webp]");
  assert.deepEqual(h[0].images, ["https://x/s.webp"]);
  // 3. markdown image in the text: only on Crisp's own host
  h = toHistory([user({ type: "text", content: "look ![shot.png](https://storage.crisp.chat/u/shot.png)" }, 1)], 20);
  assert.equal(h[0].content, "look [sent a file: shot.png]");
  assert.deepEqual(h[0].images, ["https://storage.crisp.chat/u/shot.png"]);
  h = toHistory([user({ type: "text", content: "look ![x](https://evil.example/x.png)" }, 1)], 20);
  assert.equal(h[0].content, "look ![x](https://evil.example/x.png)");
  assert.equal(h[0].images, undefined);
  // 4. a "file" message with no type: the file name or link says it is an image; a pdf is not
  h = toHistory([user({ type: "file", content: { name: "Screenshot.PNG", url: "https://x/y" } }, 1)], 20);
  assert.deepEqual(h[0].images, ["https://x/y"]);
  h = toHistory([user({ type: "file", content: { name: "invoice.pdf", url: "https://x/invoice.pdf", type: "application/pdf" } }, 1)], 20);
  assert.equal(h[0].content, "[sent a file: invoice.pdf]");
  assert.equal(h[0].images, undefined);
  // an image sent by the team is never shown to the AI as the customer's
  h = toHistory(
    [
      msg("user", "hi", 1),
      { from: "operator", type: "file", content: { name: "g.png", url: "https://x/g.png", type: "image/png" }, timestamp: 2 },
      msg("user", "ok", 3),
    ],
    20
  );
  assert.ok(h.every((x) => !x.images));
});

test("oddShapes reports message shapes the bot does not fully read, without any link or text", () => {
  const ms = [
    { from: "user", type: "text", content: "hi", timestamp: 1 },
    { from: "user", type: "text", content: "x", attachments: [{ url: "https://secret.example/a.png" }], timestamp: 2 },
    { from: "user", type: "sticker", content: { url: "https://secret.example/s" }, timestamp: 3 },
    { from: "operator", type: "weird", timestamp: 4 },
  ];
  const odd = oddShapes(ms);
  assert.equal(odd.length, 2);
  assert.deepEqual(odd[0].keys, ["attachments", "content", "from", "timestamp", "type"]);
  assert.equal(odd[1].type, "sticker");
  assert.ok(!JSON.stringify(odd).includes("secret.example"));
});
