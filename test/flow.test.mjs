// Luồng chat với 100 kiểu khách: 10 cách mở đầu × 10 cách cư xử sau đó, chạy qua đúng code của bot (handleEvent, respond, cron nhắc khách)
// với Crisp giả và AI giả. AI giả quyết định theo từ khoá trong tin của khách, nên test này kiểm LUỒNG (bot làm gì với từng quyết định của AI),
// không kiểm câu chữ AI viết. Sau mỗi kịch bản, kiểm các luật chung ở checkRules().
import assert from "node:assert/strict";
import { test } from "node:test";
import { handleEvent, respond } from "../src/bot.js";
import { withConfig } from "../src/config.js";
import { processFollowups } from "../src/followup.js";

const W = "w1";
const MIN = 60000;
const HOUR = 60 * MIN;

function fakeKV(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k) };
}

// AI giả: đọc lượt cuối của khách, trả về quyết định như một AI hiểu đúng luật
function brain(req, world) {
  const turns = req.input.map((m) => ({ role: m.role, text: typeof m.content === "string" ? m.content : m.content.map((p) => p.text || "").join("") }));
  const last = turns.at(-1).text.toLowerCase();
  const asked = turns.some((t) => t.role === "assistant" && t.text.startsWith("ASK"));
  const handedOff = req.instructions.includes("ALREADY been handed off");
  const n = ++world.replies;
  const base = { category: "other", knowledge_gap: false, urgent: false, priority: "P4", sources: [], questions: [], solved: false, review_ok: false };
  const out = (kind, action, extra = {}) => ({ ...base, reply: `${kind} #${n}`, action, ...extra });
  if (last.includes("aifail")) return null; // AI hỏng cả hai lần
  if (handedOff) return out("WAIT", "answer");
  if (last.includes("store down")) return out("HANDOFF", "handoff", { urgent: true, priority: "P1" });
  if (last.includes("angry")) return out("HANDOFF", "handoff", { urgent: true, priority: "P2" });
  if (last.includes("refund")) return out("HANDOFF", "handoff", { priority: "P3" });
  if (last.includes("unknown feature")) return out("HANDOFF", "handoff", { knowledge_gap: true });
  if (last.includes("bug:") || last.includes("details:"))
    return asked ? out("HANDOFF", "handoff", { priority: "P3" }) : out("ASK", "ask_info", { priority: "P3" });
  if (last.includes("doesn't work") || last.includes("still need help")) return out("CLARIFY?", "answer");
  if (last.includes("it works, finally")) return out("SMALLTALK", "answer", { solved: true }); // xong, nhưng cả cuộc chat không vui: AI không cho xin review
  if (last.includes("it works")) return out("SMALLTALK", "answer", { solved: true, review_ok: true }); // khách xác nhận đã xong, cuộc chat ổn
  if (last.includes("how do i")) return out("ANSWER", "answer", { sources: ["https://help/a1"] });
  return out("SMALLTALK", "answer"); // chào, cảm ơn, ok
}

export async function makeWorld(settings = {}) {
  const KB = fakeKV({ "cfg:settings": JSON.stringify({ v: 3, mode: "always", botName: "Bot", ...settings }) });
  const base = { KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", OPENAI_API_KEY: "sk", DEBOUNCE_MS: "0", AI_FIRST_MS: "500", AI_TOTAL_MS: "1000" };
  const w = {
    KB,
    sid: "s1",
    messages: [],
    segments: [],
    online: false,
    replies: 0,
    ai: new Map(),
    aiCalls: 0,
    hooks: [],
    onAI: null,
    t: Date.UTC(2026, 10, 23, 3, 0, 0),
    fp: 0,
  };
  const stamp = () => ({ timestamp: (w.t += 1), fingerprint: ++w.fp });
  w.cfg = await withConfig({ ...base });
  const fu = w.cfg.__fu;
  w.fixed = { [fu.nudgeText]: "NUDGE", [fu.infoNudgeText]: "INFO_NUDGE", [fu.thanksText]: "THANKS", [fu.fallbackText]: "FALLBACK" };
  w.fetch = async (url, opt = {}) => {
    url = String(url);
    const method = opt.method || "GET";
    const body = opt.body ? JSON.parse(opt.body) : null;
    const ok = (data) => new Response(JSON.stringify({ error: false, data }));
    if (url.includes("/v1/responses")) {
      w.aiCalls++;
      const name = body.text.format.name;
      if (name === "classification") return new Response(JSON.stringify({ status: "completed", output_text: JSON.stringify({ category: "other" }) }));
      if (name === "review_check") {
        w.judged = (w.judged || 0) + 1;
        return new Response(JSON.stringify({ status: "completed", output_text: JSON.stringify({ ok: !w.judgeNo, reason: "test" }) }));
      }
      if (name === "search_plan")
        return new Response(JSON.stringify({ status: "completed", output_text: JSON.stringify({ question: "", keywords: [], articles: [] }) }));
      if (w.onAI) {
        const f = w.onAI;
        w.onAI = null;
        f();
      }
      const r = brain(body, w);
      if (!r) return new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 500 });
      const need = body.text.format.schema.required;
      if (need.includes("handoff_brief"))
        r.handoff_brief = {
          reason: r.action === "handoff" ? "needs a person" : "",
          summary: "",
          impact: "",
          details: [],
          repro: [],
          tried: [],
          missing: [],
          next_step: "",
        };
      if (need.includes("gap_repeat")) r.gap_repeat = 0;
      w.ai.set(r.reply, { ...r, handedOff: body.instructions.includes("ALREADY been handed off") });
      return new Response(JSON.stringify({ status: "completed", output_text: JSON.stringify(r) }));
    }
    const u = new URL(url);
    const p = u.pathname;
    if (p.endsWith("/messages")) return ok(u.searchParams.has("timestamp_before") ? [] : w.messages.map((x) => structuredClone(x)));
    if (p.endsWith("/message") && method === "POST") {
      w.messages.push({ from: body.from, type: body.type, content: body.content, automated: body.automated, user: body.user, origin: body.origin, ...stamp() });
      return ok({});
    }
    if (p.endsWith("/meta")) {
      if (method === "PATCH") w.segments = body.segments;
      return ok({ segments: [...w.segments], data: { shop: "demo.myshopify.com" }, nickname: "Ana" });
    }
    if (p.endsWith("/availability/status")) return ok({ status: w.online ? "online" : "offline" });
    if (p.endsWith("/state") && method === "PATCH") {
      w.messages.push({ from: "operator", type: "event", content: { namespace: "state:resolved" }, ...stamp() });
      w.hooks.push({ event: "session:set_state", data: { website_id: W, session_id: w.sid, state: "resolved" } });
      return ok({});
    }
    return ok({});
  };
  const fire = async (body) => handleEvent(body, await withConfig({ ...base }));
  const flush = async () => {
    while (w.hooks.length) await fire(w.hooks.shift());
  };
  const push = (from, type, content, extra = {}) => {
    const m = { from, type, content, origin: "chat", ...extra, ...stamp() };
    w.messages.push(m);
    return m;
  };
  const sendEvent = (m) => ({
    event: "message:send",
    data: {
      website_id: W,
      session_id: w.sid,
      from: "user",
      origin: "chat",
      type: m.type,
      content: m.content,
      fingerprint: m.fingerprint,
      timestamp: m.timestamp,
    },
  });
  w.user = async (text, type = "text") => {
    const m = push("user", type, type === "file" ? { name: text, url: `https://storage.crisp.chat/${text}`, type: "image/png" } : text);
    await fire(sendEvent(m));
    await flush();
  };
  w.burst = async (texts) => {
    const ms = texts.map((t) =>
      t.file ? push("user", "file", { name: t.file, url: `https://storage.crisp.chat/${t.file}`, type: "image/png" }) : push("user", "text", t)
    );
    await Promise.all(ms.map((m) => fire(sendEvent(m))));
    await flush();
  };
  // Khách nhắn thêm đúng lúc AI đang nghĩ câu trả lời cho tin trước
  w.interrupt = async (first, second) => {
    let late;
    w.onAI = () => (late = push("user", "text", second));
    await w.user(first);
    if (late) {
      await fire(sendEvent(late));
      await flush();
    }
  };
  w.operator = async (text) => {
    const m = push("operator", "text", text, { user: { nickname: "Helen" } });
    await fire({
      event: "message:received",
      data: { website_id: W, session_id: w.sid, from: "operator", type: "text", content: text, user: m.user, fingerprint: m.fingerprint },
    });
  };
  w.picker = () => w.messages.findLast((x) => x.type === "picker" && x.from === "operator" && !x.content.choices.some((c) => c.selected));
  w.click = async (value) => {
    const pk = w.picker();
    if (!pk) return false;
    pk.content.choices.find((c) => c.value === value).selected = true;
    pk.clickedAt = w.t += 1;
    await fire({
      event: "message:send",
      data: {
        website_id: W,
        session_id: w.sid,
        from: "user",
        origin: "chat",
        type: "picker",
        content: structuredClone(pk.content),
        fingerprint: pk.fingerprint,
      },
    });
    await flush();
    return true;
  };
  w.resolve = async () => {
    w.messages.push({ from: "operator", type: "event", content: { namespace: "state:resolved" }, ...stamp() });
    await fire({ event: "session:set_state", data: { website_id: W, session_id: w.sid, state: "resolved" } });
  };
  // Thời gian trôi: cron chạy đều trong lúc đó
  w.wait = async (ms, steps = 6) => {
    for (let i = 0; i < steps; i++) {
      w.t += ms / steps;
      await processFollowups({ ...base }, { reply: respond });
      await flush();
    }
  };
  // Số lời nhắc bot đã gửi kể từ tin gần nhất của khách hoặc câu trả lời gần nhất của AI, tính tới tin thứ i
  w.fixedCount = (ms, i) => {
    let n = 0;
    for (let j = i; j >= 0; j--) {
      const k = kindOf(w, ms[j]);
      if (k === "NUDGE" || k === "INFO_NUDGE") n++;
      else if (k === "AI" || k === "USER") break;
    }
    return n;
  };
  w.state = () => KB.m.get(`state:${w.sid}`) || null;
  w.queue = () => JSON.parse(KB.m.get("fu:queue") || "{}")[w.sid] || null;
  return w;
}

const kindOf = (w, m) => {
  if (m.type === "event") return "RESOLVED";
  if (m.from === "user") return "USER";
  if (m.user?.nickname !== "Bot") return "TEAM";
  if (m.type === "note") return "NOTE";
  if (m.type === "picker") return m.content.choices.some((c) => c.selected) ? "CLICKED" : "PICKER";
  return w.fixed[m.content] || (w.ai.has(m.content) ? "AI" : "OTHER");
};

/* Các luật mọi cuộc chat phải giữ. → danh sách vi phạm (chuỗi). */
function checkRules(w) {
  const bad = [];
  const ms = w.messages;
  const kinds = ms.map((m) => kindOf(w, m));
  let human = false; // có người trong team đang lo cuộc chat
  let lastAI = null;
  for (let i = 0; i < ms.length; i++) {
    const k = kinds[i];
    const prev = kinds
      .slice(0, i)
      .filter((x) => x !== "NOTE")
      .at(-1);
    if (k === "TEAM") human = true;
    if (k === "RESOLVED") human = false;
    if (human && ["AI", "PICKER", "NUDGE", "INFO_NUDGE", "FALLBACK", "THANKS"].includes(k)) bad.push(`bot nói (${k}) sau khi người trong team đã vào`);
    if (k === "AI") {
      if (prev === "AI" || prev === "PICKER" || prev === "FALLBACK" || prev === "NUDGE" || prev === "INFO_NUDGE")
        bad.push("bot trả lời hai lần liền cho một loạt tin của khách");
      lastAI = w.ai.get(ms[i].content);
    }
    if (k === "PICKER" || k === "CLICKED") {
      if (prev !== "AI") bad.push(`nút hỏi ý kiến không nằm ngay sau câu trả lời (sau ${prev})`);
      else if (lastAI.action !== "answer" || lastAI.urgent || lastAI.knowledge_gap || lastAI.handedOff)
        bad.push("nút hỏi ý kiến sau một câu không phải câu trả lời bình thường");
      else if (!lastAI.sources.length) bad.push(`nút "Did that answer your question?" sau câu không có nội dung trả lời (${ms[i - 1].content})`);
    }
    if (k === "NUDGE" || k === "INFO_NUDGE") {
      if (!["AI", "PICKER"].includes(prev)) bad.push(`lời nhắc sau ${prev}`);
      if (w.fixedCount(ms, i) > 1) bad.push("nhắc hai lần cho cùng một câu trả lời");
      if (k === "NUDGE" && lastAI && lastAI.action === "answer" && !lastAI.sources.length)
        bad.push(`nhắc "did that work for you?" sau câu không có nội dung trả lời (${[...w.ai.entries()].find(([, v]) => v === lastAI)[0]})`);
      if (lastAI && (lastAI.action === "handoff" || lastAI.handedOff)) bad.push("lời nhắc sau khi đã chuyển người");
    }
  }
  // Mỗi lần chuyển người: có ghi chú cho team ngay sau đó
  ms.forEach((m, i) => {
    if (kinds[i] === "AI" && w.ai.get(m.content).action === "handoff" && !w.ai.get(m.content).handedOff && kinds[i + 1] !== "NOTE")
      bad.push("chuyển người mà không để lại ghi chú cho team");
  });
  // Không bỏ rơi khách: loạt tin cuối của khách phải có bot (hoặc team) trả lời, hoặc đang có lịch trả lời
  const lastUser = kinds.lastIndexOf("USER");
  if (lastUser >= 0 && !human && w.state() !== "human") {
    const after = kinds.slice(lastUser + 1);
    if (!after.some((k) => ["AI", "FALLBACK", "TEAM"].includes(k)) && w.queue()?.step !== "reply" && !(w.state() === "handoff" && w.failedTwice))
      bad.push("tin cuối của khách không được trả lời và không có lịch trả lời");
  }
  return bad;
}

// 10 cách mở đầu
const OPENINGS = {
  greeting: async (w) => w.user("hi"),
  howto: async (w) => w.user("how do i add a language"),
  vague: async (w) => {
    await w.user("it doesn't work");
    await w.user("how do i fix the switcher");
  },
  bug: async (w) => {
    await w.user("bug: translation not showing");
    await w.user("details: store demo, code 1234");
  },
  refund: async (w) => w.user("i want a refund"),
  angry: async (w) => w.user("i am angry!!"),
  down: async (w) => w.user("my store down because of you"),
  unknown: async (w) => w.user("unknown feature please"),
  aifail: async (w) => w.user("AIFAIL question"),
  image: async (w) => w.burst([{ file: "shot.png" }, "how do i remove this"]),
};

// 10 cách cư xử sau đó
const BEHAVIORS = {
  silent: async (w) => w.wait(2 * 24 * HOUR, 12),
  thanks: async (w) => {
    await w.user("thanks");
    await w.wait(2 * HOUR);
  },
  thumbsUp: async (w) => {
    if (!(await w.click("yes"))) await w.user("ok thanks");
    await w.wait(HOUR);
  },
  thumbsDown: async (w) => {
    if (!(await w.click("no"))) await w.user("it still doesn't work");
    await w.wait(10 * MIN);
  },
  burst: async (w) => {
    await w.burst(["one more thing", "how do i change currency", "on mobile"]);
    await w.wait(10 * MIN);
  },
  interrupt: async (w) => {
    await w.interrupt("how do i hide the flag", "and how do i rename it");
    await w.wait(10 * MIN);
  },
  teamJoins: async (w) => {
    await w.operator("Hi, Helen here");
    await w.user("thanks Helen");
    await w.user("how do i add a language");
    await w.wait(HOUR);
  },
  comesBack: async (w) => {
    await w.wait(3 * HOUR);
    await w.user("hi");
    await w.wait(10 * MIN);
  },
  resolved: async (w) => {
    await w.resolve();
    await w.wait(24 * HOUR);
    await w.user("how do i export");
    await w.wait(10 * MIN);
  },
  spam: async (w) => {
    for (let i = 0; i < 5; i++) {
      await w.user(`hello? ${i}`);
      await w.wait(10000, 1);
    }
    await w.wait(10 * MIN);
  },
};

export async function runAll(settings = {}) {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const results = [];
  try {
    for (const [o, open] of Object.entries(OPENINGS)) {
      for (const [b, behave] of Object.entries(BEHAVIORS)) {
        const w = await makeWorld(settings);
        globalThis.fetch = w.fetch;
        Date.now = () => w.t;
        await open(w);
        await behave(w);
        results.push({
          name: `${o} → ${b}`,
          bad: checkRules(w),
          script: w.messages.map((m) => `${kindOf(w, m)}${m.from !== "user" && w.ai.has(m.content) ? `(${m.content})` : ""}`).join(" · "),
          state: w.state(),
        });
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
  return results;
}

test("flow: 100 kinds of customers keep every rule of the chat flow", async () => {
  const results = await runAll();
  assert.equal(results.length, 100);
  if (process.env.FLOW_DUMP) for (const r of results) console.log(`DUMP ${r.name} [${r.state || "-"}] ${r.script}`); // FLOW_DUMP=1 node --test test/flow.test.mjs: in ra từng kịch bản
  const failed = results.filter((r) => r.bad.length);
  assert.equal(failed.length, 0, failed.map((r) => `\n${r.name}: ${[...new Set(r.bad)].join("; ")}\n   ${r.script}`).join(""));
});

test("flow: the same 100 customers with the bot closing and resolving quiet chats, a short cooldown and a short reset", async () => {
  const results = await runAll({ followup: { nudgeMin: 5, close: true, closeHours: 1, autoResolve: true }, escalation: { cooldownMin: 1, resetHours: 1 } });
  const failed = results.filter((r) => r.bad.length);
  assert.equal(failed.length, 0, failed.map((r) => `\n${r.name}: ${[...new Set(r.bad)].join("; ")}\n   ${r.script}`).join(""));
  // Khách im sau một câu trả lời: nhắc một lần, rồi bot tự Resolve
  assert.match(results.find((r) => r.name === "howto → silent").script, /PICKER · NUDGE · RESOLVED$/);
});

// Chạy một cuộc chat với Crisp giả và AI giả, trả về thế giới đó để kiểm
async function chat(settings, run) {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const w = await makeWorld(settings);
  try {
    globalThis.fetch = w.fetch;
    Date.now = () => w.t;
    await run(w);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
  return w;
}

test("review ask: a customer who types that it works is asked like one who taps Helpful, once, and only in a clean chat", async () => {
  const on = { followup: { review: true, reviewLink: "https://apps.shopify.com/demo" } };
  const asks = (w) => w.messages.filter((m) => typeof m.content === "string" && m.content.includes("apps.shopify.com/demo")).length;
  const sent = (w, text) => w.messages.some((m) => m.from === "operator" && typeof m.content === "string" && m.content.startsWith(text));
  const Q = "how do i add a language";

  // Answered, then "thanks, it works!": the review message goes out instead of the AI's "you're welcome"
  let w = await chat(on, async (w) => {
    await w.user(Q);
    await w.user("thanks, it works!");
  });
  assert.equal(asks(w), 1);
  assert.equal(sent(w, "SMALLTALK"), false);
  assert.equal(w.picker()?.clickedAt, undefined);
  const month = [...w.KB.m.keys()].find((k) => k.startsWith("stats:"));
  assert.equal(JSON.parse(w.KB.m.get(month)).out.s1, "confirmed");

  // Saying it again, or tapping Helpful afterwards, does not ask a second time
  w = await chat(on, async (w) => {
    await w.user(Q);
    await w.user("it works");
    await w.user("really, it works");
    await w.click("yes");
  });
  assert.equal(asks(w), 1);
  assert.equal(sent(w, "SMALLTALK"), true);

  // No real answer in the chat yet (a greeting, then "it works"): no ask
  w = await chat(on, async (w) => {
    await w.user("hi");
    await w.user("it works");
  });
  assert.equal(asks(w), 0);

  // Not a clean chat: the customer tapped Not helpful earlier, the bot had no answer, or it was handed off
  w = await chat(on, async (w) => {
    await w.user(Q);
    await w.click("no");
    await w.user(Q);
    await w.user("ok now it works");
  });
  assert.equal(asks(w), 0);
  w = await chat(on, async (w) => {
    await w.user("i want a refund");
    await w.user("it works");
  });
  assert.equal(asks(w), 0);
  // Someone on the team is in the chat: the bot stays silent
  w = await chat(on, async (w) => {
    await w.user(Q);
    await w.operator("Hi");
    await w.user("it works");
  });
  assert.equal(asks(w), 0);

  // Solved, but the AI read the whole chat and found it not a good moment (the customer struggled): no ask, the normal reply goes out
  w = await chat(on, async (w) => {
    await w.user(Q);
    await w.user("it works, finally");
  });
  assert.equal(asks(w), 0);
  assert.equal(sent(w, "SMALLTALK"), true);

  // Tapping Helpful: the AI reads the whole chat first. It says no → only the thank-you; it says yes → the review ask
  w = await chat(on, async (w) => {
    w.judgeNo = true;
    await w.user(Q);
    await w.click("yes");
  });
  assert.equal(w.judged, 1);
  assert.equal(asks(w), 0);
  assert.equal(sent(w, w.cfg.__fu.thanksText), true);
  w = await chat(on, async (w) => {
    await w.user(Q);
    await w.click("yes");
  });
  assert.equal(w.judged, 1);
  assert.equal(asks(w), 1);

  // Review ask switched off: the AI's own reply is sent, and the chat still counts as confirmed
  w = await chat({}, async (w) => {
    await w.user(Q);
    await w.user("it works");
  });
  assert.equal(asks(w), 0);
  assert.equal(sent(w, "SMALLTALK"), true);
});
