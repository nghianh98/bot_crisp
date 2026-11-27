// Test các hàm lõi (chạy: npm test). `npm run build` chạy test trước, nên test lỗi thì không deploy được.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  capHistory,
  oddShapes,
  onOperatorMessage,
  onVisitorMessage,
  pauseHours,
  resolvedSinceLastReply,
  respond,
  reviewAsk,
  shouldAnswer,
  teamNotes,
  toHistory,
} from "../src/bot.js";
import { apiAi, apiAnalytics, apiAnalyticsPeople, apiLogUpdate, apiSettings, apiSnippets, apiState, apiTest } from "../src/admin/api.js";
import { localNow, parseBusinessHours, parseDaysOff, teamAvailabilityNote, teamStatus, tzLabel } from "../src/time.js";
import { statusPage } from "../src/admin/pages.js";
import { REVIEW_TEXT_MAX, normFollowup, reviewMessage, reviewProblem, withConfig } from "../src/config.js";
import { effortLevel } from "../src/config.js";
import { freshTimestamp, getMessages, merchantKey, verifySignature } from "../src/crisp.js";
import { alreadyNudged, claimDue, processFollowups, scheduleFollowup, unscheduleFollowup } from "../src/followup.js";
import { appendLog, knownWebsite, openGaps, recordStats } from "../src/stats.js";
import { loadDoc, updateDoc } from "../src/store.js";
import { buildIndex, loadKnowledge, rank, select, splitArticles } from "../src/retrieval.js";
import { actionRules, callAI, generateReply, noImagesNote, normQuestions, notesBlock, replySchema } from "../src/ai.js";
import { cacheMarks, callClaude, claudeRequest, listClaudeModels } from "../src/claude.js";
import { callOpenAI } from "../src/openai.js";
import { costOf, loadUsage, priceOf, tokensOf, usageSummary } from "../src/usage.js";
import { UserError } from "../src/util.js";
import { BUDGET, contactRows, emailBody, exportQuestions, hideCodes, isSkipped, skipList } from "../src/questions.js";
import { csvCell, questionsCsv } from "../admin-ui/src/lib/questions.js";
import { groupByChat } from "../admin-ui/src/lib/chats.js";

const env = { BOT_NAME: "Bot" };
const msg = (from, content, t, extra = {}) => ({ from, type: "text", content, timestamp: t, fingerprint: t, ...extra });
const bot = (content, t, extra = {}) => msg("operator", content, t, { user: { nickname: "Bot" }, ...extra });

function fakeKV(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k) };
}

test("shouldAnswer: only when the customer's message is the last one and is the one we were woken for", () => {
  const ms = [msg("user", "hi", 1), bot("hello", 2), msg("user", "help", 3)];
  assert.equal(shouldAnswer(ms, 3), true);
  assert.equal(shouldAnswer(ms, 1), false); // a newer customer message exists
  assert.equal(shouldAnswer([...ms, msg("operator", "on it", 4)], 3), false);
  assert.equal(shouldAnswer([...ms, { from: "operator", type: "note", content: "x", timestamp: 4 }], 3), true); // notes don't count
});

test("Conversations: all replies of one customer become one entry, oldest message first", () => {
  const at = (day, h, mi) => new Date(2026, 10, day, h, mi).getTime();
  // newest first, as the page lists them
  const list = [
    { id: "a4", sid: "s1", t: at(27, 6, 5), q: "7790" },
    { id: "b1", sid: "s2", t: at(27, 6, 2), q: "other customer" },
    { id: "a3", sid: "s1", t: at(27, 6, 0), q: "2." },
    { id: "a2", sid: "s1", t: at(27, 5, 59), q: "1." },
    { id: "a1", sid: "s1", t: at(26, 23, 30), q: "yesterday, same chat" },
    { id: "old", t: at(26, 9, 0), q: "from the old report, no conversation id" },
    { id: "old2", t: at(26, 8, 0), q: "another old one" },
  ];
  const g = groupByChat(list);
  assert.deepEqual(
    g.map((x) => x.items.map((i) => i.id)),
    [["a1", "a2", "a3", "a4"], ["b1"], ["old"], ["old2"]]
  ); // a1 is from the day before: still the same customer
  assert.deepEqual(groupByChat([]), []);
});

test("questions: one customer, several questions, each with its own topic and mood", () => {
  const keys = ["bug", "billing"];
  assert.ok(replySchema(keys).required.includes("questions"));
  assert.deepEqual(replySchema(keys).properties.questions.items.properties.category.enum, keys);
  const got = normQuestions(
    [
      { text: "  Why is it $45?  ", category: "billing", mood: "frustrated" },
      { text: "geo location does not change", category: "made-up", mood: "sleepy" },
      { text: "   ", category: "bug", mood: "angry" },
      null,
      { text: "3", category: "bug", mood: "happy" },
      { text: "4", category: "bug", mood: "happy" },
      { text: "5", category: "bug", mood: "happy" },
    ],
    keys
  );
  assert.deepEqual(got.slice(0, 2), [
    { q: "Why is it $45?", cat: "billing", mood: "frustrated" },
    { q: "geo location does not change", cat: undefined, mood: "neutral" },
  ]);
  assert.equal(got.length, 4); // at most 4, empty ones dropped
  assert.deepEqual(normQuestions(undefined, keys), []);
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

test("claimDue takes due items out of the queue", () => {
  const now = 1_000_000_000_000;
  const q = { a: { due: now - 1, from: now - 10 }, b: { due: now + 1000, from: now }, old: { due: now + 1, from: now - 9 * 86400000 } };
  const [due, rest, changed] = claimDue(q, now, 8);
  assert.deepEqual(
    due.map((x) => x[0]),
    ["a"]
  );
  assert.deepEqual(Object.keys(rest), ["b"]);
  assert.equal(changed, true);
  assert.equal(claimDue({ b: q.b }, now, 8)[2], false);
});

test("processFollowups saves the queue before working, and never nudges twice", async () => {
  const now = Date.now();
  const KB = fakeKV({ "fu:queue": JSON.stringify({ s1: { w: "w", step: "nudge", kind: "answer", from: now - 60000, due: now - 1 } }) });
  const sent = [];
  let queueDuringSend = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opt) => {
    if (opt.method === "POST") {
      queueDuringSend = KB.m.get("fu:queue");
      sent.push(JSON.parse(opt.body).content);
      return new Response(JSON.stringify({ error: false, data: {} }));
    }
    const history = [msg("user", "q", 1), bot("answer", 2), ...sent.map((c, i) => bot(c, 3 + i))];
    return new Response(JSON.stringify({ error: false, data: history }));
  };
  try {
    const e = { KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", BOT_MODE: "always", BOT_NAME: "Bot" };
    await processFollowups(e);
    assert.equal(sent.length, 1);
    assert.equal(queueDuringSend, "{}"); // the due item was already out of the saved queue while the nudge was being sent
    // A second, overlapping run that still holds the old item must not nudge again
    KB.m.set("fu:queue", JSON.stringify({ s1: { w: "w", step: "nudge", kind: "answer", from: now - 60000, due: now - 1 } }));
    await processFollowups(e);
    assert.equal(sent.length, 1);
    assert.equal(alreadyNudged(e, [bot(sent[0], 5)], sent[0]), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const article = (url, title, body) => `<article url="${url}" title="${title}">\n${body}\n</article>`;
const KB_TEXT = [
  article("https://h/install", "Install the app", "Open the Shopify App Store and click Add app. Approve the permissions."),
  article("https://h/billing", "Plans and billing", "Upgrade or downgrade your plan. Refunds are handled by the team. Invoices are in Shopify."),
  article(
    "https://h/switcher",
    "Language switcher not showing",
    "If the switcher does not appear on the storefront, enable the app embed in the theme editor."
  ),
  article("https://h/glossary", "Glossary", "Keep brand names untranslated with glossary rules."),
].join("\n\n");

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

test("effort 'high' only when replies can run long", () => {
  assert.equal(effortLevel({ OPENAI_REASONING_EFFORT: "high" }), "medium");
  assert.equal(effortLevel({ OPENAI_REASONING_EFFORT: "high", __long: true }), "high");
});

const resolved = (t, from = "operator") => ({ from, type: "event", content: { namespace: "state:resolved" }, timestamp: t });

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

test("apiLogUpdate: delete removes a question from Suggestions for good, the reply stays in the log", async () => {
  const items = [
    { id: "old", t: 1, q: "old report question", gap: true, legacy: true },
    { id: "a", t: 2, sid: "s1", q: "junk", a: "reply", gap: true, st: "dismissed" },
    { id: "b", t: 3, sid: "s2", q: "real gap", a: "reply", gap: true },
  ];
  const KB = fakeKV({ "log:2026-11": JSON.stringify({ items, legacy: true }) });
  const r = await apiLogUpdate({ KB }, { month: "2026-11", ids: ["old", "a"], del: true });
  assert.equal(r.items.length, 2);
  const saved = JSON.parse(KB.m.get("log:2026-11"));
  assert.equal(saved.legacy, true); // old gaps:YYYY-MM entries aren't merged in again
  assert.deepEqual(saved.items, [
    { id: "a", t: 2, sid: "s1", q: "junk", a: "reply", gap: false },
    { id: "b", t: 3, sid: "s2", q: "real gap", a: "reply", gap: true },
  ]);
  // Dismiss still only marks the question
  await apiLogUpdate({ KB }, { month: "2026-11", ids: ["b"], st: "dismissed" });
  assert.equal(JSON.parse(KB.m.get("log:2026-11")).items[1].st, "dismissed");
  await assert.rejects(apiLogUpdate({ KB }, { month: "2026-11", ids: ["old"], del: true }), /not found/);
});

// The note the AI gets about working hours, as it was before days off existed: with no days off it must not change by a single character
function oldAvailabilityNote(env, ms) {
  const WD = { 1: "Monday", 2: "Tuesday", 3: "Wednesday", 4: "Thursday", 5: "Friday", 6: "Saturday", 7: "Sunday" };
  const bh = parseBusinessHours(env.BUSINESS_HOURS);
  if (!bh) return "";
  const now = localNow(env, ms);
  const inHours = bh.days.has(now.weekday) && now.minutes >= bh.open && now.minutes < bh.close;
  const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  const tz = tzLabel(env.UTC_OFFSET_HOURS);
  if (inHours) return `Team support works ${env.BUSINESS_HOURS} (${tz}); it is within working hours now, so a teammate usually replies within a few hours.`;
  let wait = 0;
  let when = "";
  for (let i = 0; i < 8; i++) {
    const wd = ((now.weekday - 1 + i) % 7) + 1;
    if (!bh.days.has(wd)) continue;
    const startToday = i * 1440 + bh.open - now.minutes;
    if (startToday > 0) {
      wait = startToday;
      when = i === 0 ? "today" : i === 1 ? `tomorrow (${WD[wd]})` : `on ${WD[wd]}`;
      break;
    }
  }
  const hours = Math.max(1, Math.round(wait / 60));
  const at = `${when} at ${hhmm(bh.open)} ${tz}`;
  const say = hours <= 3 ? `"${at}" or "in about ${hours} hour${hours > 1 ? "s" : ""}"` : `"${at}", not a number of hours`;
  return `Team support works ${env.BUSINESS_HOURS} (${tz}). It is outside working hours now; the team is back ${at} (about ${hours} hour${hours > 1 ? "s" : ""} from now). Tell the customer this when you hand off: say ${say}.`;
}

test("working hours note: unchanged when there are no days off", () => {
  const start = Date.UTC(2026, 10, 16); // a Monday
  for (const BUSINESS_HOURS of ["Mon-Fri 08:00-24:00", "Mon-Sun 08:00-24:00", "Mon-Sat 09:00-18:30", "Wed 10:00-12:00", "Tue,Thu,Sun 00:00-24:00", ""]) {
    for (const UTC_OFFSET_HOURS of ["7", "0", "-5", "5.5"]) {
      const e = { BUSINESS_HOURS, UTC_OFFSET_HOURS };
      for (let h = 0; h < 9 * 24; h += 1.5) {
        const ms = start + h * 3600000;
        assert.equal(teamAvailabilityNote(e, ms), oldAvailabilityNote(e, ms), `${BUSINESS_HOURS} ${UTC_OFFSET_HOURS} +${h}h`);
        // Days off that are already over don't change anything either
        assert.equal(teamAvailabilityNote({ ...e, DAYS_OFF: "2026-11-01,2026-11-10" }, ms), oldAvailabilityNote(e, ms));
      }
    }
  }
});

test("days off: the team is off all day and the bot skips them when saying when the team is back", () => {
  assert.deepEqual(parseDaysOff(" 2026-12-25, 2026-12-24,2026-12-25 "), ["2026-12-24", "2026-12-25"]);
  assert.deepEqual(parseDaysOff(""), []);
  for (const bad of [
    "tomorrow",
    "2026-02-30",
    "2026-1-5",
    "24/12/2026",
    Array.from({ length: 61 }, (_, i) => `2027-${String(1 + Math.floor(i / 28)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`).join(","),
  ])
    assert.equal(parseDaysOff(bad), null, bad);

  const e = { BUSINESS_HOURS: "Mon-Fri 08:00-24:00", UTC_OFFSET_HOURS: "7" };
  const at = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+07:00`);
  // A normal Tuesday morning: open
  assert.deepEqual(teamStatus(e, at("2026-11-24", "10:00")), { open: true });
  // The same moment with that Tuesday marked as a day off
  const off = { ...e, DAYS_OFF: "2026-11-24" };
  assert.deepEqual(teamStatus(off, at("2026-11-24", "10:00")), { open: false, dayOff: true, wait: 22 * 60, at: "tomorrow (Wednesday) at 08:00 GMT+7" });
  const note = teamAvailabilityNote(off, at("2026-11-24", "10:00"));
  assert.match(
    note,
    /The team has a day off today, so it is outside working hours now; the team is back tomorrow \(Wednesday\) at 08:00 GMT\+7 \(about 22 hours from now\)/
  );
  // The evening before a day off: back the day after it, not "tomorrow"
  assert.equal(
    teamStatus({ ...e, BUSINESS_HOURS: "Mon-Fri 08:00-18:00", DAYS_OFF: "2026-11-24" }, at("2026-11-23", "19:00")).at,
    "on Wednesday at 08:00 GMT+7"
  );
  // Thursday and Friday off, then the weekend: back on Monday
  const long = { ...e, DAYS_OFF: "2026-11-26,2026-11-27" };
  assert.equal(teamStatus(long, at("2026-11-26", "09:00")).at, "on Monday at 08:00 GMT+7");
  assert.equal(teamStatus(long, at("2026-11-28", "09:00")).dayOff, false); // Saturday is a normal day off, not a "day off"
  // A break of a week or more: the date is included, because "on Monday" alone would be unclear
  const days = Array.from({ length: 9 }, (_, i) => `2026-12-${String(21 + i).padStart(2, "0")}`).join(","); // 21 to 29 December
  assert.equal(teamStatus({ ...e, DAYS_OFF: days }, at("2026-12-21", "09:00")).at, "on Wednesday, 30 December at 08:00 GMT+7");
  // The day off is over at midnight in the team's time zone
  assert.deepEqual(teamStatus(off, at("2026-11-25", "08:00")), { open: true });
});

test("snippets: turn many on or off in one go", async () => {
  const sn = (id, enabled) => ({ id, q: `Q ${id}`, a: `A ${id}`, enabled, src: "manual", at: 1, upd: 1, by: "Chloe" });
  const KB = fakeKV({ "cfg:snippets": JSON.stringify([sn("sn_aaa", true), sn("sn_bbb", true), sn("sn_ccc", false)]) });
  const env = { KB };
  const r = await apiSnippets(env, { op: "enable", ids: ["sn_aaa", "sn_bbb", "sn_ccc"], enabled: false }, "Linh");
  assert.deepEqual(r.changed, ["sn_aaa", "sn_bbb"]); // the third one was already off
  assert.deepEqual(
    r.snippets.map((s) => [s.id, s.enabled, s.by]),
    [
      ["sn_aaa", false, "Linh"],
      ["sn_bbb", false, "Linh"],
      ["sn_ccc", false, "Chloe"],
    ]
  );
  assert.equal(JSON.parse(KB.m.get("cfg:changelog")).at(-1).what, "Turned off 2 snippets");
  const back = await apiSnippets(env, { op: "enable", ids: r.changed, enabled: true }, "Linh"); // what Undo sends
  assert.deepEqual(
    back.snippets.map((s) => s.enabled),
    [true, true, false]
  );
  await assert.rejects(apiSnippets(env, { op: "enable", ids: [], enabled: true }, "Linh"), /Select at least one/);
  await assert.rejects(apiSnippets(env, { op: "enable", ids: ["sn_zzz"], enabled: true }, "Linh"), /not found/);
});

test("settings: days off are saved and checked", async () => {
  const KB = fakeKV({ "cfg:settings": JSON.stringify({ v: 4, botName: "Bot" }) });
  const env = await withConfig({ KB });
  await apiSettings(env, { settings: { daysOff: "2026-12-24,2026-12-25" } }, "Linh");
  assert.equal(JSON.parse(KB.m.get("cfg:settings")).daysOff, "2026-12-24,2026-12-25");
  assert.equal((await withConfig({ KB })).DAYS_OFF, "2026-12-24,2026-12-25");
  await assert.rejects(apiSettings(env, { settings: { daysOff: "next friday" } }, "Linh"), /Days off/);
  await apiSettings(env, { settings: { daysOff: "" } }, "Linh");
  assert.equal(JSON.parse(KB.m.get("cfg:settings")).daysOff, "");
});

test("apiLogUpdate remove: deleted replies leave the log and the month's numbers", async () => {
  const at = (d, h) => Date.UTC(2026, 10, d, h);
  const items = [
    { id: "a1", t: at(20, 3), sid: "test", q: "hi", a: "…", act: "answer", gap: false, urg: false },
    { id: "a2", t: at(20, 4), sid: "test", q: "it is broken!!", a: "…", act: "handoff", gap: true, urg: true },
    { id: "a3", t: at(21, 4), sid: "test", q: "hello?", a: "…", act: "handoff", ho: true },
    { id: "b1", t: at(21, 5), sid: "real", q: "how do I…", a: "…", act: "ask_info" },
    { id: "b2", t: at(21, 6), sid: "real", q: "ok", a: "…", act: "answer" },
  ];
  const stats = {
    conv: { test: "20", real: "21", other: "21" },
    botConv: { test: "handoff", real: "bot" },
    cat: { test: "other", real: "how-to" },
    cls: { test: "bug" },
    fb: { test: "down" },
    out: { real: "assumed" },
    bot: { answers: 5, askInfo: 1, handoffs: 1, gaps: 1, urgent: 1, nudges: 2 },
    days: { 20: { answers: 2, handoffs: 1, involved: 1 }, 21: { answers: 3, handoffs: 0, involved: 1 } },
  };
  const KB = fakeKV({ "log:2026-11": JSON.stringify({ items }), "stats:2026-11": JSON.stringify(stats) });
  const read = (k) => JSON.parse(KB.m.get(k));

  // One reply of a conversation that has more: only the per-reply numbers go down
  await apiLogUpdate({ KB }, { month: "2026-11", ids: ["b1"], remove: true }, "Linh");
  assert.deepEqual(
    read("log:2026-11").items.map((x) => x.id),
    ["a1", "a2", "a3", "b2"]
  );
  let s = read("stats:2026-11");
  assert.deepEqual(s.bot, { answers: 4, askInfo: 0, handoffs: 1, gaps: 1, urgent: 1, nudges: 2 });
  assert.deepEqual(s.days[21], { answers: 2, handoffs: 0, involved: 1 });
  assert.equal(s.botConv.real, "bot");
  assert.equal(read("cfg:changelog").at(-1).what, "Deleted 1 bot reply from Conversations");

  // Every reply of the test chat: the conversation leaves the numbers completely
  const r = await apiLogUpdate({ KB }, { month: "2026-11", ids: ["a1", "a2", "a3"], remove: true }, "Linh");
  assert.deepEqual(r.removed, ["a1", "a2", "a3"]);
  assert.deepEqual(
    read("log:2026-11").items.map((x) => x.id),
    ["b2"]
  );
  s = read("stats:2026-11");
  assert.deepEqual(s.bot, { answers: 1, askInfo: 0, handoffs: 0, gaps: 0, urgent: 0, nudges: 2 });
  assert.deepEqual(s.days, { 20: { answers: 0, handoffs: 0, involved: 0 }, 21: { answers: 1, handoffs: 0, involved: 1 } });
  assert.deepEqual(
    [s.conv, s.botConv, s.cat, s.cls, s.fb, s.out],
    [{ real: "21", other: "21" }, { real: "bot" }, { real: "how-to" }, {}, {}, { real: "assumed" }]
  );
  assert.equal(read("cfg:changelog").at(-1).what, "Deleted 3 bot replies from Conversations (1 whole conversation)");
  const a = await apiAnalytics({ KB }, "2026-11");
  assert.deepEqual([a.customers, a.involved, a.resolved, a.handoff, a.feedback.down], [2, 1, 1, 0, 0]);

  // Numbers never go below zero, and an unknown id is refused
  KB.m.set("stats:2026-11", JSON.stringify({ bot: { answers: 0 }, days: {} }));
  await apiLogUpdate({ KB }, { month: "2026-11", ids: ["b2"], remove: true }, "Linh");
  assert.equal(read("stats:2026-11").bot.answers, 0);
  await assert.rejects(apiLogUpdate({ KB }, { month: "2026-11", ids: ["b2"], remove: true }, "Linh"), /not found/);
});

test("apiState: questions from the old report are not listed as bot replies on Overview", async () => {
  const month = localNow({}).month;
  const old = (id, t) => ({ id, t, q: `old ${id}`, gap: true, legacy: true, st: "dismissed" });
  const run = async (items) => {
    const KB = fakeKV({ [`log:${month}`]: JSON.stringify({ items, legacy: true }), "cfg:guidance": "[]", "cfg:snippets": "[]" });
    return apiState(await withConfig({ KB }), new URL("https://bot.example/api/state"), "Linh");
  };
  // Only old-report questions left (every real reply was deleted): Overview shows no replies, Suggestions still counts open ones
  let s = await run([old("g1", 1), old("g2", 2), { ...old("g3", 3), st: undefined }]);
  assert.deepEqual([s.recent, s.lastReply, s.pending], [[], null, 1]);
  s = await run([old("g1", 1), { id: "r1", t: 5, sid: "s", q: "hi", a: "hello", act: "answer", gap: false }, old("g2", 9)]);
  assert.deepEqual([s.recent.map((x) => x.id), s.lastReply], [["r1"], 5]);
});

test("apiLogUpdate remove: a deleted conversation's waiting nudge is cancelled, other chats keep theirs", async () => {
  const items = [
    { id: "t1", t: 1, sid: "test", q: "hi", a: "…", act: "answer" },
    { id: "t2", t: 2, sid: "test", q: "more", a: "…", act: "answer" },
    { id: "r1", t: 3, sid: "real", q: "how", a: "…", act: "answer" },
    { id: "r2", t: 4, sid: "real", q: "ok", a: "…", act: "answer" },
  ];
  const nudge = (sid) => ({ w: "w", step: "nudge", kind: "answer", from: 1, due: Date.now() + 60000, sid });
  const KB = fakeKV({
    "log:2026-11": JSON.stringify({ items }),
    "fu:queue": JSON.stringify({ test: nudge("test"), real: nudge("real"), other: nudge("other") }),
    "state:test": "handoff",
  });
  const queue = () => Object.keys(JSON.parse(KB.m.get("fu:queue")));
  // One reply of a chat that has more left: its nudge stays
  let r = await apiLogUpdate({ KB }, { month: "2026-11", ids: ["r1", "t1"], remove: true }, "Linh");
  assert.deepEqual([r.nudges, queue()], [0, ["test", "real", "other"]]);
  // The last reply of the test chat: its nudge goes, the others stay; the chat's handed-off state is kept
  r = await apiLogUpdate({ KB }, { month: "2026-11", ids: ["t2"], remove: true }, "Linh");
  assert.deepEqual([r.nudges, queue()], [1, ["real", "other"]]);
  assert.equal(KB.m.get("state:test"), "handoff");
  // No queue at all is fine
  KB.m.delete("fu:queue");
  r = await apiLogUpdate({ KB }, { month: "2026-11", ids: ["r2"], remove: true }, "Linh");
  assert.equal(r.nudges, 0);
});

test("status page: working hours come with the time zone, the days off and the state right now", async () => {
  const today = localNow({ UTC_OFFSET_HOURS: "7" }).date;
  const KB = fakeKV({ "kb:meta": JSON.stringify({ pages: 84, total: 84, builtAt: "2026-11-21T11:27:50.002Z" }) });
  const page = async (extra) => (await statusPage({ KB, BOT_NAME: "Bot", UTC_OFFSET_HOURS: "7", ...extra }, new URL("https://bot.example/"))).text();
  // Every day is a working day but today is a day off: the page says so instead of only printing the hours
  let t = await page({ BUSINESS_HOURS: "Mon-Sun 00:00-24:00", DAYS_OFF: `2020-01-01,${today}` });
  assert.match(t, /<td>Working hours<\/td><td><code>Mon-Sun 00:00-24:00<\/code> <span class="muted">\(GMT\+7\)<\/span>/);
  assert.match(t, /<td>Days off<\/td><td>[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}<\/td>/); // only today: the 2020 date is over
  assert.match(t, /<td>Right now<\/td><td>Day off\. The bot tells customers the team is back tomorrow \([A-Z][a-z]+\) at 00:00 GMT\+7\./);
  assert.match(t, /built 2026-11-21 18:27 GMT\+7/);
  // No days off, always open
  t = await page({ BUSINESS_HOURS: "Mon-Sun 00:00-24:00" });
  assert.match(t, /<td>Right now<\/td><td>Within working hours<\/td>/);
  assert.doesNotMatch(t, /Days off/);
  // Working hours not set: nothing to say about now
  t = await page({});
  assert.match(t, /<td>Working hours<\/td><td>Not set<\/td>/);
  assert.doesNotMatch(t, /Right now/);
});

// Binding STORE giả, cùng cách hoạt động với Durable Object Store (store-object.js): mỗi tài liệu có số phiên bản,
// write chỉ ghi khi phiên bản vẫn là ifVer. Mỗi lệnh gọi nhường lượt một nhịp, như một lệnh gọi qua mạng thật.
function fakeStore(KB) {
  const docs = new Map();
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const obj = {
    writes: 0,
    conflicts: 0,
    async read(key) {
      await tick();
      if (!docs.has(key)) docs.set(key, { ver: 1, json: (await KB.get(key)) ?? null });
      return { ...docs.get(key) };
    },
    async write(key, json, ifVer) {
      await tick();
      const ver = docs.get(key)?.ver || 0;
      if (ifVer != null && ifVer !== ver) return (obj.conflicts++, { ok: false, ver });
      docs.set(key, { ver: ver + 1, json });
      obj.writes++;
      return { ok: true, ver: ver + 1 };
    },
  };
  return { obj, idFromName: (n) => n, get: () => obj };
}

test("store: many conversations changing the same data at once lose nothing", async () => {
  const KB = fakeKV({ "fu:queue": JSON.stringify({ old: { w: "w", step: "nudge", due: 1, from: 1 } }) });
  const STORE = fakeStore(KB);
  const e = { KB, STORE, UTC_OFFSET_HOURS: "7" };
  const sids = Array.from({ length: 5 }, (_, i) => `s${i}`);
  // 5 hội thoại cùng lúc: đặt lịch nhắc, đếm khách, ghi nhật ký; và lịch cũ (đang nằm trong KV) bị huỷ
  await Promise.all([
    unscheduleFollowup(e, "old"),
    ...sids.map((sid) => scheduleFollowup(e, sid, { w: "w", step: "nudge", due: 2, from: 2 })),
    ...sids.map((sid) => recordStats(e, (s, day) => ((s.conv[sid] = day), s.bot.answers++, true))),
    ...sids.map((sid) => appendLog(e, { id: sid, sid, t: 1 })),
  ]);
  assert.ok(STORE.obj.conflicts > 0); // có lần ghi bị từ chối vì nơi khác vừa sửa, và đã được làm lại
  assert.deepEqual(Object.keys(await loadDoc(e, "fu:queue")).sort(), sids);
  const { month } = localNow(e);
  const stats = await loadDoc(e, `stats:${month}`);
  assert.deepEqual([Object.keys(stats.conv).sort(), stats.bot.answers], [sids, 5]);
  assert.deepEqual((await loadDoc(e, `log:${month}`)).items.map((x) => x.id).sort(), sids);
  assert.equal(JSON.parse(KB.m.get("fu:queue")).old.due, 1); // bản cũ trong KV không bị đụng tới
});

test("store: nothing is written when the change returns undefined", async () => {
  const STORE = fakeStore(fakeKV());
  const e = { KB: fakeKV(), STORE };
  assert.equal(await updateDoc(e, "k", () => undefined), undefined);
  await unscheduleFollowup(e, "nobody");
  assert.equal(STORE.obj.writes, 0);
  assert.deepEqual(await updateDoc(e, "k", (v) => ({ n: (v?.n || 0) + 1 })), { n: 1 });
  assert.deepEqual(await loadDoc(e, "k"), { n: 1 });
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

/* ------------------------------ AI providers: OpenAI and Claude ------------------------------ */

const CLAUDE_KEY = `sk-ant-test-${"k".repeat(32)}`; // made up for the tests
const OPENAI_KEY = `sk-test-${"k".repeat(32)}`;
const claudeSays = (obj, extra = {}) =>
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
const openaiSays = (obj) => new Response(JSON.stringify({ status: "completed", output_text: JSON.stringify(obj) }));
const REPLY = { reply: "Hi there.", action: "answer", category: "other", knowledge_gap: false, urgent: false, priority: "P4", sources: [] };
/** Run fn with fetch replaced by handler(url, options); → every call the code made */
async function withFetch(handler, fn) {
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

test("claude: the request follows the Messages API (bearer key, schema output, adaptive thinking, cached prefix, images)", () => {
  const e = { ANTHROPIC_MODEL: "claude-opus-5-5", OPENAI_REASONING_EFFORT: "medium" };
  const schema = { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } };
  const input = [
    {
      role: "user",
      content: [
        { type: "input_text", text: "see this" },
        { type: "input_image", image_url: "https://img.example/a.png", detail: "high" },
        { type: "input_image", image_url: "data:image/jpeg;base64,QUJD", detail: "high" },
      ],
    },
    { role: "assistant", content: "ok" },
    { role: "user", content: "and now?" },
  ];
  const { body, beta } = claudeRequest(e, { instructions: "FIXED RULES\n\nabout this customer", cacheChars: 11, input, schema });
  assert.equal(body.model, "claude-opus-5-5");
  assert.deepEqual(body.system, [
    { type: "text", text: "FIXED RULES", cache_control: { type: "ephemeral" } },
    { type: "text", text: "\n\nabout this customer" },
  ]);
  assert.deepEqual(body.messages[0].content, [
    { type: "image", source: { type: "url", url: "https://img.example/a.png" } },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
    { type: "text", text: "see this" },
  ]);
  assert.deepEqual(body.messages.slice(1), [
    { role: "assistant", content: "ok" },
    { role: "user", content: "and now?" },
  ]);
  assert.deepEqual(body.thinking, { type: "adaptive" });
  assert.deepEqual(body.output_config, { effort: "medium", format: { type: "json_schema", schema } });
  assert.ok(body.max_tokens >= 4096);
  assert.deepEqual([body.fallbacks, beta], ["default", "server-side-fallback-2026-07-01"]); // a safety-filter decline is retried on a fallback model
  // No sampling parameters: API version 2026-10-21 rejects them
  assert.deepEqual(
    ["temperature", "top_p", "top_k"].filter((k) => k in body),
    []
  );
  // "Off" has no equivalent on Claude: it runs at low effort. No cached part → plain system text. Haiku has no server-side fallback.
  const quick = claudeRequest({ ANTHROPIC_MODEL: "claude-haiku-5-5" }, { instructions: "x", input: [{ role: "user", content: "hi" }], schema, effort: "off" });
  assert.deepEqual([quick.body.output_config.effort, quick.body.system, quick.body.fallbacks, quick.beta], ["low", "x", undefined, null]);
});

test("claude: answers are read from the text block; refusals, limits and rejected options are handled", async () => {
  const e = { ANTHROPIC_API_KEY: CLAUDE_KEY, ANTHROPIC_WORKSPACE_ID: "wrkspc_abc123", ANTHROPIC_MODEL: "claude-opus-5-5" };
  const req = { instructions: "rules", input: [{ role: "user", content: "hi" }], schema: { type: "object" } };
  // A normal answer: the thinking block is skipped, the key goes in Authorization, the workspace in its header
  let calls = await withFetch(
    () => claudeSays({ ok: true }),
    async () => assert.deepEqual(await callClaude(e, req), { ok: true })
  );
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.deepEqual(
    [calls[0].headers.Authorization, calls[0].headers["anthropic-version"], calls[0].headers["anthropic-workspace-id"], calls[0].headers["x-api-key"]],
    [`Bearer ${CLAUDE_KEY}`, "2026-10-21", "wrkspc_abc123", undefined]
  );
  // The organization doesn't have the fallback beta, and the model doesn't take a thinking setting: each is dropped and the request sent again
  const errors = [
    "Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header.",
    "thinking: adaptive thinking is not supported on this model",
  ];
  calls = await withFetch(
    () =>
      errors.length
        ? new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: errors.shift() } }), { status: 400 })
        : claudeSays({ ok: true }),
    async () => assert.deepEqual(await callClaude(e, req), { ok: true })
  );
  assert.deepEqual(
    calls.map((c) => [!!c.body.fallbacks, !!c.headers["anthropic-beta"], !!c.body.thinking, c.body.output_config.effort]),
    [
      [true, true, true, "low"],
      [false, false, true, "low"],
      [false, false, false, undefined],
    ]
  );
  assert.equal(calls[2].body.output_config.format.type, "json_schema"); // the schema is never dropped
  const fails = async (response, check) =>
    withFetch(
      () => response(),
      () => assert.rejects(callClaude(e, req), check)
    );
  // The safety filter declined: not retried (the bot hands the customer to the team)
  await fails(
    () => new Response(JSON.stringify({ stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" }, content: [] })),
    (err) => err.retry === false && /declined.*cyber/.test(err.message)
  );
  // Out of output tokens, or the service is busy: worth another try
  await fails(
    () => claudeSays({ ok: true }, { stop_reason: "max_tokens" }),
    (err) => err.retry === true
  );
  await fails(
    () => new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), { status: 529 }),
    (err) => err.retry === true && /Claude 529: Overloaded/.test(err.message)
  );
  // A key that works in several workspaces, with no workspace ID: the error says where to add it
  const noWs = "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.";
  await fails(
    () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: noWs } }), { status: 400 }),
    (err) => err.retry === false && /Settings → AI → Claude → Workspace ID/.test(err.message)
  );
  await assert.rejects(callClaude({ ANTHROPIC_MODEL: "claude-opus-5-5" }, req), /key is missing/);
});

test("claude: the model list keeps the models that can answer in the bot's format, newest first", async () => {
  const model = (id, day, ok) => ({
    type: "model",
    id,
    display_name: id.toUpperCase(),
    created_at: `2026-0${day}-01T00:00:00Z`,
    capabilities: ok == null ? undefined : { structured_outputs: { supported: ok } },
  });
  const pages = [
    { data: [model("claude-a", 1, true), model("claude-old", 2, false)], has_more: true, last_id: "claude-old" },
    { data: [model("claude-b", 3, true), model("claude-c", 4)], has_more: false },
  ];
  const calls = await withFetch(
    () => new Response(JSON.stringify(pages.shift())),
    async () =>
      assert.deepEqual(
        (await listClaudeModels({}, CLAUDE_KEY, "wrkspc_abc123")).map((m) => [m.id, m.name]),
        [
          ["claude-c", "CLAUDE-C"],
          ["claude-b", "CLAUDE-B"],
          ["claude-a", "CLAUDE-A"],
        ]
      )
  );
  assert.deepEqual(
    calls.map((c) => c.url.replace("https://api.anthropic.com/v1/models", "")),
    ["?limit=1000", "?limit=1000&after_id=claude-old"]
  );
  assert.equal(calls[0].headers["anthropic-workspace-id"], "wrkspc_abc123");
  const noWs = {
    type: "error",
    error: {
      type: "invalid_request_error",
      message: "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header.",
    },
  };
  await withFetch(
    () => new Response(JSON.stringify(noWs), { status: 400 }),
    () => assert.rejects(listClaudeModels({}, CLAUDE_KEY), (err) => err instanceof UserError && err.code === "workspace")
  );
  await withFetch(
    () => new Response("{}", { status: 401 }),
    () => assert.rejects(listClaudeModels({}, CLAUDE_KEY), (err) => err instanceof UserError && err.status === 401)
  );
});

test("ai provider: the bot answers with the provider saved in Settings; each provider keeps its own key and model", async () => {
  const kv = (settings) =>
    fakeKV({
      "cfg:settings": JSON.stringify({ v: 3, ...settings }),
      "secret:openai": JSON.stringify({ key: OPENAI_KEY }),
      "secret:anthropic": JSON.stringify({ key: CLAUDE_KEY, workspace: "wrkspc_abc123" }),
    });
  const history = [{ role: "user", content: "hello" }];
  const about = { customer: { plan: "Pro" } }; // something that differs per customer, so the prompt has a part that can't be cached
  const answer = (c) => (c.url.includes("anthropic.com") ? claudeSays(REPLY) : openaiSays(REPLY));
  // Nothing chosen yet (every bot before this change): OpenAI, exactly as before
  let e = await withConfig({ KB: kv({ model: "gpt-6-luna" }) });
  let calls = await withFetch(answer, async () => assert.equal((await generateReply(e, history, about)).reply, "Hi there."));
  assert.deepEqual(
    [calls.length, calls[0].url, calls[0].headers.Authorization, calls[0].body.model],
    [1, "https://api.openai.com/v1/responses", `Bearer ${OPENAI_KEY}`, "gpt-6-luna"]
  );
  assert.equal(typeof calls[0].body.instructions, "string");
  // Claude chosen: same prompt text, sent to Claude with its own key, model and workspace. The OpenAI key and model are still there.
  const openaiPrompt = calls[0].body.instructions;
  e = await withConfig({ KB: kv({ model: "gpt-6-luna", aiProvider: "anthropic", claudeModel: "claude-sonnet-5-5" }) });
  calls = await withFetch(answer, async () => assert.equal((await generateReply(e, history, about)).reply, "Hi there."));
  assert.deepEqual(
    [calls.length, calls[0].url, calls[0].headers.Authorization, calls[0].body.model, calls[0].headers["anthropic-workspace-id"]],
    [1, "https://api.anthropic.com/v1/messages", `Bearer ${CLAUDE_KEY}`, "claude-sonnet-5-5", "wrkspc_abc123"]
  );
  assert.equal(calls[0].body.system.map((b) => b.text).join(""), openaiPrompt);
  assert.deepEqual(
    calls[0].body.system.map((b) => !!b.cache_control),
    [true, false]
  ); // rules, snippets and help center are cached; what changes per customer comes after
  assert.deepEqual([e.OPENAI_API_KEY, e.OPENAI_MODEL, e.__ai.openai.from, e.__ai.anthropic.workspace], [OPENAI_KEY, "gpt-6-luna", "admin", "wrkspc_abc123"]);
  // Every other AI call (tags, image reading, grouping) follows the same switch
  calls = await withFetch(answer, () => callAI(e, { instructions: "x", input: history, schemaName: "t", schema: { type: "object" } }));
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
});

test("settings → AI: a key is saved for its own provider and never touches the other one", async () => {
  const KB = fakeKV({ "secret:openai": JSON.stringify({ key: OPENAI_KEY, by: "Linh", at: 5 }) });
  const e = await withConfig({ KB });
  const models = {
    data: [
      { id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-09-01T00:00:00Z", capabilities: { structured_outputs: { supported: true } } },
    ],
    has_more: false,
  };
  // The wrong kind of key is refused before anything is sent
  await withFetch(
    () => assert.fail("no request expected"),
    async () => {
      await assert.rejects(apiAi(e, { op: "saveKey", provider: "anthropic", key: OPENAI_KEY }, "An"), /Claude API key/);
      await assert.rejects(apiAi(e, { op: "saveKey", provider: "openai", key: CLAUDE_KEY }, "An"), /That is a Claude key/);
      await assert.rejects(apiAi(e, { op: "saveKey", provider: "anthropic", key: CLAUDE_KEY, workspace: "not a workspace!" }, "An"), /workspace ID/);
    }
  );
  // A key that needs a workspace ID: not saved, and the page is told which box to open
  const noWs = {
    type: "error",
    error: {
      type: "invalid_request_error",
      message: "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header.",
    },
  };
  await withFetch(
    () => new Response(JSON.stringify(noWs), { status: 400 }),
    () => assert.rejects(apiAi(e, { op: "saveKey", provider: "anthropic", key: CLAUDE_KEY }, "An"), (err) => err.code === "workspace")
  );
  assert.equal(KB.m.has("secret:anthropic"), false);
  // With the workspace ID it is checked with Anthropic, then saved next to (not over) the OpenAI key
  let r;
  const calls = await withFetch(
    () => new Response(JSON.stringify(models)),
    async () => (r = await apiAi(e, { op: "saveKey", provider: "anthropic", key: CLAUDE_KEY, workspace: "wrkspc_abc123" }, "An"))
  );
  assert.deepEqual(
    [calls[0].url, calls[0].headers.Authorization, calls[0].headers["anthropic-workspace-id"]],
    ["https://api.anthropic.com/v1/models?limit=1000", `Bearer ${CLAUDE_KEY}`, "wrkspc_abc123"]
  );
  assert.deepEqual(
    r.models.map((m) => m.id),
    ["claude-opus-5-5"]
  );
  assert.deepEqual(
    [r.ai.anthropic.from, r.ai.anthropic.by, r.ai.anthropic.workspace, r.ai.openai.from, r.ai.openai.by],
    ["admin", "An", "wrkspc_abc123", "admin", "Linh"]
  );
  assert.equal(JSON.stringify(r).includes(CLAUDE_KEY), false); // the key itself never goes back to the browser
  assert.deepEqual([JSON.parse(KB.m.get("secret:anthropic")).key, JSON.parse(KB.m.get("secret:openai")).key], [CLAUDE_KEY, OPENAI_KEY]);
  // The workspace ID can be changed later without pasting the key again
  await withFetch(
    () => new Response(JSON.stringify(models)),
    async () => (r = await apiAi(await withConfig({ KB }), { op: "saveWorkspace", provider: "anthropic", workspace: "" }, "An"))
  );
  assert.deepEqual(
    [r.ai.anthropic.workspace, "workspace" in JSON.parse(KB.m.get("secret:anthropic")), JSON.parse(KB.m.get("secret:anthropic")).key],
    ["", false, CLAUDE_KEY]
  );
  // Removing one provider's key leaves the other's
  r = await apiAi(await withConfig({ KB }), { op: "removeKey", provider: "anthropic" }, "An");
  assert.deepEqual([r.ai.anthropic.from, r.ai.openai.from, KB.m.has("secret:anthropic"), KB.m.has("secret:openai")], [null, "admin", false, true]);
});

test("settings → AI: switching provider or model sends one test request first, and saves nothing if it fails", async () => {
  const KB = fakeKV({ "cfg:settings": JSON.stringify({ v: 3, botName: "Bot" }), "secret:openai": JSON.stringify({ key: OPENAI_KEY }) });
  const saved = () => JSON.parse(KB.m.get("cfg:settings"));
  // No Claude key yet: refused without calling anyone
  await withFetch(
    () => assert.fail("no request expected"),
    async () => assert.rejects(apiSettings(await withConfig({ KB }), { settings: { aiProvider: "anthropic" } }, "An"), /Add a Claude API key first/)
  );
  KB.m.set("secret:anthropic", JSON.stringify({ key: CLAUDE_KEY }));
  // Claude rejects the test request: the error is shown, the bot stays on OpenAI
  const denied = { type: "error", error: { type: "permission_error", message: "Your organization does not have access to this model." } };
  await withFetch(
    () => new Response(JSON.stringify(denied), { status: 403 }),
    async () =>
      assert.rejects(
        apiSettings(await withConfig({ KB }), { settings: { aiProvider: "anthropic" } }, "An"),
        /Claude didn't answer a test request with the model claude-opus-5-5: Claude 403: Your organization does not have access to this model\. Nothing was saved\.$/
      )
  );
  assert.equal(saved().aiProvider, undefined);
  // Claude answers: saved, and the bot now uses Claude
  let r;
  let calls = await withFetch(
    () => claudeSays({ ok: true }),
    async () => (r = await apiSettings(await withConfig({ KB }), { settings: { aiProvider: "anthropic", claudeModel: "claude-sonnet-5-5" } }, "An"))
  );
  assert.deepEqual([calls.length, calls[0].url, calls[0].body.model], [1, "https://api.anthropic.com/v1/messages", "claude-sonnet-5-5"]);
  assert.deepEqual(
    [saved().aiProvider, saved().claudeModel, r.settings.aiProvider, r.settings.claudeModel, r.settings.model],
    ["anthropic", "claude-sonnet-5-5", "anthropic", "claude-sonnet-5-5", "gpt-6-luna"]
  );
  // Other settings, or the model of the provider that isn't in use: no test request
  calls = await withFetch(
    () => assert.fail("no request expected"),
    async () => apiSettings(await withConfig({ KB }), { settings: { botName: "Helper", model: "gpt-6-nova" } }, "An")
  );
  assert.deepEqual([calls.length, saved().botName, saved().model, saved().aiProvider], [0, "Helper", "gpt-6-nova", "anthropic"]);
  // Back to OpenAI: tested with OpenAI, and the Claude key and model stay saved for next time
  calls = await withFetch(
    () => openaiSays({ ok: true }),
    async () => apiSettings(await withConfig({ KB }), { settings: { aiProvider: "openai" } }, "An")
  );
  assert.deepEqual(
    [calls.length, calls[0].url, calls[0].body.model, saved().aiProvider, saved().claudeModel, KB.m.has("secret:anthropic")],
    [1, "https://api.openai.com/v1/responses", "gpt-6-nova", "openai", "claude-sonnet-5-5", true]
  );
});

test("test the bot: one question can be answered by the other AI provider, and the bot itself doesn't change", async () => {
  const settings = JSON.stringify({ v: 3, model: "gpt-6-luna", claudeModel: "claude-sonnet-5-5" });
  const KB = fakeKV({
    "cfg:settings": settings,
    "secret:openai": JSON.stringify({ key: OPENAI_KEY }),
    "secret:anthropic": JSON.stringify({ key: CLAUDE_KEY }),
  });
  const e = await withConfig({ KB });
  const ask = { messages: [{ role: "user", content: "hello" }] };
  const answer = (c) => (c.url.includes("anthropic.com") ? claudeSays(REPLY) : openaiSays(REPLY));
  // As saved: the provider the bot uses (OpenAI here), and the reply says who wrote it
  let r;
  let calls = await withFetch(answer, async () => (r = await apiTest(e, ask)));
  assert.deepEqual(
    [calls.length, calls[0].url, r.reply, r.ai],
    [1, "https://api.openai.com/v1/responses", "Hi there.", { provider: "openai", name: "OpenAI", model: "gpt-6-luna" }]
  );
  // Try Claude: same question, sent to Claude with the Claude model that is saved
  calls = await withFetch(answer, async () => (r = await apiTest(e, { ...ask, provider: "anthropic" })));
  assert.deepEqual(
    [calls.length, calls[0].url, calls[0].body.model, r.reply, r.ai],
    [1, "https://api.anthropic.com/v1/messages", "claude-sonnet-5-5", "Hi there.", { provider: "anthropic", name: "Claude", model: "claude-sonnet-5-5" }]
  );
  assert.equal(KB.m.get("cfg:settings"), settings); // nothing was saved: customers still get OpenAI
  assert.equal((await withConfig({ KB })).AI_PROVIDER, undefined);
  // Claude fails: the tester sees the backup reply a customer would get, and the reason
  const denied = { type: "error", error: { type: "permission_error", message: "Your organization does not have access to this model." } };
  await withFetch(
    () => new Response(JSON.stringify(denied), { status: 403 }),
    async () => (r = await apiTest(e, { ...ask, provider: "anthropic" }))
  );
  assert.deepEqual([r.action, r.failed, r.ai.name], ["handoff", "Claude 403: Your organization does not have access to this model.", "Claude"]);
  // No key for that provider: said plainly, nothing is sent
  const noClaude = await withConfig({ KB: fakeKV({ "cfg:settings": settings, "secret:openai": JSON.stringify({ key: OPENAI_KEY }) }) });
  await withFetch(
    () => assert.fail("no request expected"),
    () => assert.rejects(apiTest(noClaude, { ...ask, provider: "anthropic" }), /Add a Claude API key in Settings → AI to try it here/)
  );
});

/* ------------------------------ Report: the bot alone, or a person was needed ------------------------------ */

test("report: a reply from a person on the team is recorded once per conversation; the bot's own messages and notes are not", async () => {
  const KB = fakeKV();
  const e = await withConfig({ KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", BOT_NAME: "Bot" });
  const month = localNow(e).month;
  const stats = () => JSON.parse(KB.m.get(`stats:${month}`) || "{}");
  const calls = await withFetch(
    () => new Response(JSON.stringify({ error: false, data: { segments: [] } })),
    async () => {
      // A customer writes on a channel the bot doesn't answer: the conversation is counted, and the bot learns the Crisp website
      await onVisitorMessage(e, "web1", "s1", { from: "user", type: "text", origin: "email", content: "hello" });
      assert.deepEqual([stats().conv.s1 != null, stats().w, stats().hb, await knownWebsite(e)], [true, "web1", 1, "web1"]);
      // Not a person: the bot itself, an automatic message, a private note
      await onOperatorMessage(e, "web1", "s1", { from: "operator", type: "text", content: "Hi", user: { nickname: "Bot" } });
      await onOperatorMessage(e, "web1", "s1", { from: "operator", type: "text", content: "We'll reply soon", automated: true, user: { nickname: "Crisp" } });
      await onOperatorMessage(e, "web1", "s1", { from: "operator", type: "note", content: "internal", user: { nickname: "Linh" } });
      assert.deepEqual(stats().human, {});
      // A person replies, twice: recorded once, and the bot goes quiet as before
      await onOperatorMessage(e, "web1", "s1", { from: "operator", type: "text", content: "Let me check", user: { nickname: "Linh" } });
      const day = stats().human.s1;
      await onOperatorMessage(e, "web1", "s1", { from: "operator", type: "text", content: "Fixed", user: { nickname: "Linh" } });
      assert.deepEqual([day, stats().human, KB.m.get("state:s1")], [localNow(e).day, { s1: day }, "human"]);
    }
  );
  assert.ok(calls.length >= 1); // the "bot-paused" segment is still set in Crisp
});

test("report: each of the bot's conversations is either handled 100% by the bot or needed a person", async () => {
  const stats = {
    conv: { a: "20", b: "20", c: "21", d: "21", e: "22", f: "22", g: "23" },
    botConv: { a: "bot", b: "bot", c: "handoff", d: "handoff", e: "bot" },
    out: { a: "confirmed", e: "abandoned" },
    human: { b: "20", c: "21", f: "22" }, // b: a person stepped in by themselves; c: after the hand-off; f: the bot never replied
    bot: {},
    days: {},
  };
  const KB = fakeKV({ "stats:2026-11": JSON.stringify(stats) });
  const a = await apiAnalytics({ KB }, "2026-11");
  assert.deepEqual([a.customers, a.involved], [7, 5]);
  assert.deepEqual([a.botAlone, a.withPerson], [2, 3]); // a and e alone; b, c and d needed a person
  assert.equal(a.botAlone + a.withPerson, a.involved);
  assert.deepEqual([a.people, a.peopleAfterHandoff, a.waiting, a.handoff], [2, 1, 1, 2]); // d was handed off and nobody has replied yet
  assert.deepEqual([a.resolved, a.confirmed, a.assumed, a.abandoned], [1, 1, 0, 1]); // b is no longer "resolved by the bot": a person replied in it
  assert.equal(a.confirmed + a.assumed + a.abandoned + a.people + a.waiting, a.involved);
  assert.deepEqual([a.teamOnly, a.noReply], [1, 1]);
  assert.equal(a.botAlone + a.withPerson + a.teamOnly + a.noReply, a.customers);
  // These numbers were counted before the bot recorded people: the admin is told to recount. A month counted from its first day isn't.
  assert.equal(a.peoplePending, true);
  KB.m.set("stats:2026-12", JSON.stringify({ ...stats, hb: 1 }));
  assert.equal((await apiAnalytics({ KB }, "2026-12")).peoplePending, false);
});

test("report: chats counted before the bot recorded people are re-read in Crisp, in batches, once", async () => {
  const now = Date.now();
  const e0 = { CRISP_IDENTIFIER: "i", CRISP_KEY: "k", BOT_NAME: "Bot" };
  const month = localNow(e0).month;
  const old = now - 40 * 86400000; // a message from an earlier month
  const person = (t) => msg("operator", "I'll look into it", t, { user: { nickname: "Linh" } });
  const chats = {
    s1: [msg("user", "hi", now - 5000), bot("Hello", now - 4000)], // only the bot
    s2: [msg("user", "hi", now - 5000), bot("I'm handing you to the team", now - 4000), person(now - 3000)], // a person replied this month
    s3: [person(old), msg("user", "hi again", now - 5000)], // a person replied, but in an earlier month
  };
  const conv = Object.fromEntries(["s1", "s2", "s3", "s4"].map((id) => [id, "20"]));
  const KB = fakeKV({
    [`stats:${month}`]: JSON.stringify({ conv, botConv: { s1: "bot", s2: "handoff" }, bot: {}, days: {} }),
    [`log:${month}`]: JSON.stringify({ items: [{ id: "x", sid: "s1", w: "web1", t: now, q: "hi" }] }),
  });
  const stats = () => JSON.parse(KB.m.get(`stats:${month}`));
  let down = true; // Crisp is failing
  const crispSays = (c) => {
    const sid = /conversation\/([^/]+)\/messages/.exec(c.url)?.[1];
    if (down && sid === "s3") return new Response(JSON.stringify({ error: true, reason: "internal_error" }), { status: 500 });
    if (!chats[sid]) return new Response(JSON.stringify({ error: true, reason: "not_found" }), { status: 404 }); // s4 was deleted in Crisp
    return new Response(JSON.stringify({ error: false, data: chats[sid] }));
  };
  const e = await withConfig({ ...e0, KB });
  // Crisp fails halfway: what was read is kept, the rest waits for the next time, and the month is not marked as counted
  let r;
  let calls = await withFetch(crispSays, async () => (r = await apiAnalyticsPeople(e, { month })));
  assert.deepEqual([r.more, r.peoplePending, stats().human, stats().hb], [false, true, { s2: localNow(e).day }, undefined]);
  assert.ok(calls.every((c) => c.url.includes("/website/web1/conversation/")));
  // Next time Crisp answers: only the chats not read yet are fetched, then the month is complete
  down = false;
  calls = await withFetch(crispSays, async () => (r = await apiAnalyticsPeople(e, { month })));
  assert.deepEqual(
    calls.map((c) => /conversation\/([^/]+)\//.exec(c.url)[1]),
    ["s3", "s4"]
  );
  assert.deepEqual([r.more, r.peoplePending, stats().human, stats().hb, "hchk" in stats()], [false, false, { s2: localNow(e).day }, 1, false]);
  assert.deepEqual([r.involved, r.botAlone, r.withPerson, r.people, r.waiting], [2, 1, 1, 1, 0]);
  // Counted: opening the report again reads nothing from Crisp
  calls = await withFetch(
    () => assert.fail("no request expected"),
    async () => (r = await apiAnalyticsPeople(e, { month }))
  );
  assert.deepEqual([calls.length, r.more], [0, false]);
  // A big month is read 25 chats at a time
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`m${i}`, "20"]));
  KB.m.set(`stats:${month}`, JSON.stringify({ conv: many, botConv: {}, bot: {}, days: {} }));
  calls = await withFetch(crispSays, async () => (r = await apiAnalyticsPeople(e, { month })));
  assert.deepEqual([calls.length, r.more], [25, true]);
  calls = await withFetch(crispSays, async () => (r = await apiAnalyticsPeople(e, { month })));
  assert.deepEqual([calls.length, r.more, stats().hb], [5, false, 1]);
});

/* ------------------------------ Export customer questions (from Crisp) ------------------------------ */

const HOUR = 3600000;

test("export questions: one row per time a customer contacted support, with who answered", async () => {
  const e = await withConfig({ KB: fakeKV(), BOT_NAME: "Bot" });
  const t0 = 1_800_000_000_000;
  const at = (h) => t0 + h * HOUR;
  const person = (text, t) => msg("operator", text, t, { user: { nickname: "Linh" } });
  const messages = [
    msg("user", "old question from last month", at(-900)), // before the period: not exported
    person("answered long ago", at(-899)),
    // Contact 1: two messages before anyone replies are one question; the bot answers; the customer adds something; a person steps in
    msg("user", "Hi", at(1)),
    msg("user", "The switcher doesn't show on my store", at(1.01)),
    bot("Enable the app embed.", at(1.02)),
    {
      from: "user",
      type: "picker",
      content: { id: "tb-feedback", choices: [{ value: "no", label: "👎 I still need help", selected: true }] },
      timestamp: at(1.03),
    }, // a click on the bot's feedback button isn't a question
    msg("user", "still not showing", at(1.1)),
    msg("user", "theme is Dawn", at(1.11)),
    { from: "operator", type: "note", content: "customer is on Dawn 12", timestamp: at(1.12), user: { nickname: "Linh" } }, // a private note is not a reply
    person("Let me check.", at(1.2)),
    resolved(at(2)),
    // Contact 2, after the resolve: only an automatic message came back, so nobody has answered
    msg("user", "How do I add a currency?", at(3)),
    msg("operator", "We're away right now.", at(3.01), { automated: true, user: { nickname: "Crisp" } }),
    // Contact 3, a day later without a resolve: a file, answered by the team only
    { from: "user", type: "file", content: { name: "screenshot.png", type: "image/png", url: "https://x/s.png" }, timestamp: at(30), origin: "email" },
    person("Thanks, fixed.", at(31)),
  ];
  const chat = {
    session_id: "session_1",
    state: "resolved",
    meta: {
      nickname: "Jane Doe",
      email: "jane@example.com",
      origin: "chat",
      segments: ["issue-billing", "bot-paused", "vip"],
      device: { geolocation: { country: "DE" } },
    },
  };
  const rows = contactRows(e, chat, messages, at(0), at(100));
  assert.deepEqual(
    rows.map((r) => [r.q, r.more, r.by, r.resolved, r.origin]),
    [
      ["Hi\nThe switcher doesn't show on my store", ["still not showing\ntheme is Dawn"], "both", true, "chat"],
      ["How do I add a currency?", [], "none", false, "chat"],
      ["[file: screenshot.png]", [], "team", true, "email"], // the last contact follows the conversation's current state
    ]
  );
  assert.deepEqual([rows[0].t, rows[0].sid, rows[0].topic, rows[0].segments, rows[0].country], [at(1), "session_1", "Billing", "vip", "DE"]);
  assert.equal(/Jane|jane@example\.com/.test(JSON.stringify(rows)), false); // no name, no email
  assert.deepEqual(
    contactRows(e, chat, messages, at(2.5), at(4)).map((r) => r.q),
    ["How do I add a currency?"]
  ); // only contacts that start inside the period
});

test("export questions: reads Crisp a part at a time and carries on from the cursor", async () => {
  const now = Date.now();
  const month = localNow({}).month;
  const KB = fakeKV({ [`stats:${month}`]: JSON.stringify({ w: "web1", conv: {}, bot: {}, days: {} }) });
  const e = await withConfig({ KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", BOT_NAME: "Bot" });
  // 45 conversations created in the period (3 pages of 20, 20 and 5); c7 is older than the period and has earlier messages; c9 was deleted
  const chats = Array.from({ length: 45 }, (_, i) => ({
    session_id: `c${i}`,
    state: "unresolved",
    created_at: i === 7 ? now - 400 * 86400000 : now - 86400000,
    updated_at: now - HOUR,
    meta: { origin: "chat", segments: [] },
  }));
  const crispSays = (c) => {
    const u = new URL(c.url);
    const list = /\/conversations\/(\d+)$/.exec(u.pathname);
    if (list) {
      const page = Number(list[1]);
      const items = chats.slice((page - 1) * 20, page * 20);
      return new Response(JSON.stringify({ error: false, data: items }), { status: items.length === 20 ? 206 : 200 });
    }
    const sid = /conversation\/([^/]+)\/messages/.exec(u.pathname)[1];
    if (sid === "c9") return new Response(JSON.stringify({ error: true, reason: "not_found" }), { status: 404 });
    if (sid === "c7" && u.searchParams.has("timestamp_before"))
      return new Response(JSON.stringify({ error: false, data: [msg("user", "from last year", now - 399 * 86400000)] }));
    return new Response(JSON.stringify({ error: false, data: [msg("user", `question of ${sid}`, now - 2 * HOUR), bot("answer", now - 2 * HOUR + 1000)] }));
  };
  const read = (calls) =>
    calls
      .filter((c) => c.url.includes("/messages"))
      .map((c) => /conversation\/([^/]+)\//.exec(c.url)[1] + (c.url.includes("timestamp_before") ? "+older" : ""));
  let r1, r2;
  const calls1 = await withFetch(crispSays, async () => (r1 = await exportQuestions(e, { days: 30 }, "An")));
  // The list is asked for conversations updated since the start of the period, in creation order (stable while reading)
  const first = new URL(calls1[0].url);
  assert.deepEqual(
    [first.pathname, first.searchParams.get("per_page"), first.searchParams.get("order_date_created"), first.searchParams.get("filter_date_start")],
    ["/v1/website/web1/conversations/1", "20", "1", new Date(r1.range.from).toISOString()]
  );
  assert.deepEqual([Math.round((r1.range.to - r1.range.from) / 86400000), r1.website], [30, "web1"]);
  assert.ok(calls1.length <= BUDGET + 2 && calls1.length >= BUDGET); // it stops when its share of Crisp requests is used
  assert.deepEqual(r1.cursor, { page: 2, i: 13, n: 33, k: 0 });
  assert.equal(read(calls1).includes("c7+older"), true); // the older conversation is read back to the start of the period
  // The second call carries on exactly where the first stopped, to the end
  const calls2 = await withFetch(crispSays, async () => (r2 = await exportQuestions(e, { range: r1.range, cursor: r1.cursor }, "An")));
  assert.deepEqual([r2.cursor, r2.scanned, r2.truncated], [null, 45, false]);
  const sids = [...read(calls1), ...read(calls2)].filter((x) => !x.endsWith("+older"));
  assert.deepEqual(
    sids,
    chats.map((c) => c.session_id)
  ); // every conversation once, in order
  const rows = [...r1.rows, ...r2.rows];
  assert.equal(rows.length, 44); // 45 conversations, one of them deleted
  assert.deepEqual([rows[0].q, rows[0].by, rows.find((x) => x.sid === "c7").q], ["question of c0", "bot", "question of c7"]);
  assert.match(JSON.parse(KB.m.get("cfg:changelog")).at(-1).what, /Exported customer questions from Crisp \(last 30 days\)/); // logged once, by the first call
  assert.equal(JSON.parse(KB.m.get("cfg:changelog")).length, 1);
});

test("export questions: a wrong period, an unknown website and Crisp's refusals are said plainly", async () => {
  const month = localNow({}).month;
  const KB = fakeKV({ [`stats:${month}`]: JSON.stringify({ w: "web1", conv: {}, bot: {}, days: {} }) });
  const e = await withConfig({ KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", BOT_NAME: "Bot" });
  await withFetch(
    () => assert.fail("no request expected"),
    async () => {
      await assert.rejects(exportQuestions(e, { days: 12 }, "An"), /Choose a period/);
      await assert.rejects(exportQuestions(e, { range: { from: 5, to: 4 }, cursor: {} }, "An"), /period isn't valid/);
      await assert.rejects(exportQuestions(await withConfig({ KB: fakeKV(), BOT_NAME: "Bot" }), { days: 30 }, "An"), /doesn't know which Crisp website/);
    }
  );
  // Exactly one full page of conversations: Crisp answers 416 for the page after it, which just means the list is over
  const full = Array.from({ length: 20 }, (_, i) => ({ session_id: `f${i}`, created_at: Date.now() - HOUR, meta: {} }));
  let r;
  await withFetch(
    (c) =>
      /conversations\/2\?/.test(c.url)
        ? new Response(JSON.stringify({ error: true, reason: "out_of_range" }), { status: 416 })
        : new Response(JSON.stringify({ error: false, data: c.url.includes("/conversations/1?") ? full : [msg("user", "hello", Date.now() - HOUR)] })),
    async () => (r = await exportQuestions(e, { days: 7 }, "An"))
  );
  assert.deepEqual([r.cursor, r.scanned, r.rows.length], [null, 20, 20]);
  const refuses = (status, reason) => () => new Response(JSON.stringify({ error: true, reason }), { status });
  await withFetch(refuses(403, "not_allowed"), () =>
    assert.rejects(exportQuestions(e, { days: 7 }, "An"), (err) => err instanceof UserError && /website:conversation:sessions/.test(err.message))
  );
  await withFetch(refuses(429, "quota_limit_exceeded"), () =>
    assert.rejects(exportQuestions(e, { days: 7 }, "An"), (err) => err instanceof UserError && /used up its requests for today/.test(err.message))
  );
});

test("export questions: the CSV opens cleanly in a spreadsheet and can't run formulas", () => {
  assert.equal(csvCell('He said "hi", twice'), '"He said ""hi"", twice"');
  assert.equal(csvCell("line 1\nline 2"), '"line 1\nline 2"');
  assert.equal(csvCell("plain"), "plain");
  // Text typed by a customer that a spreadsheet would run as a formula becomes plain text
  assert.deepEqual(["=cmd|' /C calc'!A0", "+84 123", "-1+1", "@SUM(A1)"].map(csvCell), ["'=cmd|' /C calc'!A0", "'+84 123", "'-1+1", "'@SUM(A1)"]);
  const t = Date.UTC(2026, 10, 26, 13, 3); // 13:03 GMT = 20:03 in GMT+7
  const csv = questionsCsv(
    [
      {
        t,
        sid: "session_1",
        q: "How do I add\na language?",
        more: ["still stuck", "thanks"],
        origin: "email",
        by: "both",
        resolved: true,
        topic: "Translation",
        segments: "vip",
        country: "DE",
      },
    ],
    { website: "web1", utcOffset: 7 }
  );
  const lines = csv.split("\r\n");
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.equal(lines[0].slice(1), "Date,Question,Follow-up messages,Topic,Channel,Answered by,Resolved,Country,Other segments,Conversation in Crisp");
  assert.equal(
    lines[1],
    '2026-11-26 20:03,"How do I add\na language?","still stuck\n\nthanks",Translation,Email,"Bot, then team",Yes,DE,vip,https://app.crisp.chat/website/web1/inbox/session_1/'
  );
});

test("export questions: test chats on the saved list are left out, without reading them", async () => {
  const skip = skipList(
    "https://app.crisp.chat/website/web1/inbox/session_aaaa1111-2222/\n Tester@Example.com \n@ourteam.io\nnot an entry\nsession_bbbb3333-4444"
  );
  assert.deepEqual(
    [[...skip.sessions], [...skip.emails], [...skip.domains]],
    [["session_aaaa1111-2222", "session_bbbb3333-4444"], ["tester@example.com"], ["@ourteam.io"]]
  );
  assert.deepEqual(
    [
      { session_id: "session_aaaa1111-2222" },
      { session_id: "session_x", meta: { email: "TESTER@example.com" } },
      { session_id: "session_y", meta: { email: "linh@ourteam.io" } },
      { session_id: "session_z", meta: { email: "merchant@shop.com" } },
      { session_id: "session_w" },
    ].map((c) => isSkipped(skip, c)),
    [true, true, true, false, false]
  );
  // The list comes from the saved settings; a skipped conversation costs no Crisp request
  const month = localNow({}).month;
  const now = Date.now();
  const KB = fakeKV({
    [`stats:${month}`]: JSON.stringify({ w: "web1", conv: {}, bot: {}, days: {} }),
    "cfg:settings": JSON.stringify({ v: 3, exportSkip: "session_0001aaaa-0001\n@ourteam.io" }),
  });
  const e = await withConfig({ KB, CRISP_IDENTIFIER: "i", CRISP_KEY: "k", BOT_NAME: "Bot" });
  const chats = [
    { session_id: "session_0001aaaa-0001", created_at: now - HOUR, meta: {} },
    { session_id: "session_0002bbbb-0002", created_at: now - HOUR, meta: { email: "merchant@shop.com" } },
    { session_id: "session_0003cccc-0003", created_at: now - HOUR, meta: { email: "linh@ourteam.io" } },
  ];
  let r;
  const calls = await withFetch(
    (c) =>
      new Response(JSON.stringify({ error: false, data: c.url.includes("/conversations/") ? chats : [msg("user", "How do I add a language?", now - HOUR)] })),
    async () => (r = await exportQuestions(e, { days: 7 }, "An"))
  );
  assert.deepEqual([r.scanned, r.skipped, r.rows.map((x) => x.sid)], [1, 2, ["session_0002bbbb-0002"]]);
  assert.deepEqual(
    calls.filter((c) => c.url.includes("/messages")).map((c) => /conversation\/([^/]+)\//.exec(c.url)[1]),
    ["session_0002bbbb-0002"]
  );
  // The list is an ordinary setting: saved from the export dialog
  await apiSettings(e, { settings: { exportSkip: "session_0001aaaa-0001\nsession_0009dddd-0009" } }, "An");
  assert.equal((await withConfig({ KB })).EXPORT_SKIP, "session_0001aaaa-0001\nsession_0009dddd-0009");
});

test("export questions: an email keeps what the customer wrote, not the signature, the legal footer or the quoted thread", () => {
  const signed =
    "Thank you our collab code is 1234.\n\nYours Sincerely,Jane Roe\nHead of Client Relations\nThe Example Clinic\n\nThis email and any attachments to it may be confidential and are intended solely for the addressee.";
  assert.equal(emailBody(signed), "Thank you our collab code is 1234.");
  assert.equal(
    emailBody("Yes please go ahead.\n\nOn Tue, 24 Nov 2026 at 10:02, Support <support@example.com> wrote:\n> Shall we proceed?\n> Thanks"),
    "Yes please go ahead."
  );
  assert.equal(emailBody("Line one\n> quoted earlier\nLine two\n-- \nJane\n+1 555 0100"), "Line one\nLine two");
  assert.equal(emailBody("Hi,\nPlease check the two pages below.\nThank you.\n\nSent from my iPhone"), "Hi,\nPlease check the two pages below.\nThank you.");
  // An email that is only a sign-off, or has no extras, is kept as it is
  assert.equal(emailBody("Best regards, Robin"), "Best regards, Robin");
  assert.equal(
    emailBody("Could you check whether the language redirects are involved?\nPlease send your findings before making any changes. Thank you."),
    "Could you check whether the language redirects are involved?\nPlease send your findings before making any changes. Thank you."
  );
  // A collaborator code is hidden wherever the customer sent it; other numbers stay
  assert.equal(
    hideCodes("our collab code is 1234, and the Collaborator request code: 5678. Order 9012 from 2026."),
    "our collab code is ••••, and the Collaborator request code: ••••. Order 9012 from 2026."
  );
  // Only emails are trimmed: a chat message that ends with a sign-off stays whole
  const e = { __tags: { prefix: "issue-", items: [], segments: {} }, BOT_NAME: "Bot" };
  const t = 1_800_000_000_000;
  const rows = contactRows(
    e,
    { session_id: "s", meta: {} },
    [
      { ...msg("user", signed, t), origin: "email" },
      { ...msg("user", "Please proceed.\n\nBest regards,\nRobin", t + 13 * HOUR), origin: "chat" },
    ],
    t - HOUR,
    t + 20 * HOUR
  );
  assert.deepEqual(
    rows.map((r) => [r.origin, r.q]),
    [
      ["email", "Thank you our collab code is ••••."],
      ["chat", "Please proceed.\n\nBest regards,\nRobin"],
    ]
  );
});

test("images: with no image in the chat the AI is told whether it can view images, so it doesn't make up a reason", () => {
  const on = noImagesNote({ BOT_NAME: "Bot" });
  assert.match(on, /You can view images/);
  assert.match(on, /no image came through/);
  assert.match(on, /Never say you can't view images/);
  const off = noImagesNote({ BOT_NAME: "Bot", CUSTOMER_IMAGES: "off" });
  assert.match(off, /You cannot view images/);
  assert.doesNotMatch(off, /You can view images/);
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

test("review ask: off until there is a link; the link must be from the App Store and the words neutral", () => {
  const d = normFollowup({});
  assert.equal(d.review, false);
  assert.equal(d.reviewLink, "");
  assert.ok(d.reviewText.includes("{link}"));
  assert.equal(reviewProblem(d), ""); // off: nothing to check
  const on = { ...d, review: true, reviewLink: "https://apps.shopify.com/transtore#modal-show=WriteReviewModal" };
  assert.equal(reviewProblem(on), "");
  assert.match(reviewProblem({ ...on, reviewLink: "" }), /Add the review link/);
  assert.match(reviewProblem({ ...on, reviewLink: "https://example.com/review" }), /apps\.shopify\.com/);
  assert.match(reviewProblem({ ...on, reviewText: "Please review us" }), /\{link\}/);
  for (const bad of [
    "Leave us a 5 star review {link}",
    "Positive feedback keeps us going! {link}",
    "Get a discount for a review {link}",
    "Leave a great review {link} ⭐",
  ])
    assert.match(reviewProblem({ ...on, reviewText: bad }), /Remove/, bad);
  assert.equal(reviewProblem({ ...on, reviewText: "Feel free to share your experience: {link}" }), ""); // neutral wording is fine
  assert.equal(merchantKey({ email: "A@B.com", data: { plan: "pro", Shop_Domain: " X.myshopify.com " } }), "x.myshopify.com");
  assert.equal(merchantKey({ email: "A@B.com", data: {} }), "a@b.com");
  assert.equal(merchantKey({}), null);
});

test("review ask: only after a chat that went well, once per merchant", async () => {
  const e = await withConfig({ KB: fakeKV(), BOT_NAME: "Bot", PRODUCT_NAME: "Transtore", CRISP_IDENTIFIER: "i", CRISP_KEY: "k" });
  e.__fu = { ...e.__fu, review: true, reviewLink: "https://apps.shopify.com/transtore#modal-show=WriteReviewModal" };
  const month = localNow(e).month;
  const seed = async (stats, items) => {
    e.KB.m.set(`stats:${month}`, JSON.stringify({ conv: {}, botConv: {}, human: {}, ...stats }));
    e.KB.m.set(`log:${month}`, JSON.stringify({ items, legacy: true }));
  };
  const shops = {
    s1: "one.myshopify.com",
    s2: "one.myshopify.com",
    s3: "two.myshopify.com",
    s4: "three.myshopify.com",
    s5: "four.myshopify.com",
    s6: "five.myshopify.com",
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const sid = /conversation\/(\w+)\/meta/.exec(String(url))?.[1];
    return new Response(JSON.stringify({ error: false, data: { data: { shop: shops[sid] } } }));
  };
  try {
    const ok = (sid) => ({ id: `${sid}a`, sid, act: "answer", t: 1 });
    const allOk = { botConv: { s1: "bot", s2: "bot", s3: "bot", s4: "bot", s5: "bot", s6: "bot" } };
    await seed(allOk, ["s1", "s2", "s3"].map(ok));
    const text = await reviewAsk(e, "w", "s1");
    assert.ok(text.includes("https://apps.shopify.com/transtore#modal-show=WriteReviewModal") && text.includes("Transtore") && !/[{}]/.test(text)); // {link} and {app} are filled in
    assert.equal(await reviewAsk(e, "w", "s1"), ""); // a second click in the same chat
    assert.equal(await reviewAsk(e, "w", "s2"), ""); // another chat of the same store
    assert.ok(await reviewAsk(e, "w", "s3")); // another store
    // chats that did not go well are never asked, and don't use up the merchant's one time
    await seed({ botConv: { ...allOk.botConv, s4: "handoff" } }, [ok("s4")]);
    assert.equal(await reviewAsk(e, "w", "s4"), "");
    await seed({ ...allOk, human: { s4: "27" } }, [ok("s4")]);
    assert.equal(await reviewAsk(e, "w", "s4"), "");
    for (const bad of [{ urg: true }, { gap: true }, { act: "handoff" }, { fb: "down" }]) {
      await seed(allOk, [ok("s4"), { ...ok("s4"), id: "x", ...bad }]);
      assert.equal(await reviewAsk(e, "w", "s4"), "", JSON.stringify(bad));
    }
    await seed(allOk, [ok("s4")]);
    assert.ok(await reviewAsk(e, "w", "s4")); // the same store, once the chat is fine
    // off, or a link that is not from the App Store: nothing
    await seed(allOk, [ok("s5")]);
    e.__fu = { ...e.__fu, review: false };
    assert.equal(await reviewAsk(e, "w", "s5"), "");
    e.__fu = { ...e.__fu, review: true, reviewLink: "https://example.com/x" };
    assert.equal(await reviewAsk(e, "w", "s5"), "");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("review ask: the admin page can't save a review message that breaks Shopify's rules", async () => {
  const KB = fakeKV();
  const env = await withConfig({ KB });
  const link = "https://apps.shopify.com/transtore#modal-show=WriteReviewModal";
  await assert.rejects(apiSettings(env, { followup: { review: true } }, "Linh"), /Add the review link/);
  await assert.rejects(apiSettings(env, { followup: { reviewLink: "https://example.com/x" } }, "Linh"), /apps\.shopify\.com/);
  await assert.rejects(apiSettings(env, { followup: { review: true, reviewLink: link, reviewText: "Leave a 5 star review {link}" } }, "Linh"), /Remove/);
  assert.equal((await getJSONFromKV(KB, "cfg:settings"))?.followup?.review, undefined); // nothing was saved
  const saved = await apiSettings(env, { followup: { review: true, reviewLink: ` ${link} ` } }, "Linh");
  assert.equal(saved.followup.review, true);
  assert.equal(saved.followup.reviewLink, link);
  // saving something else while a review message is off never trips over it
  await apiSettings(await withConfig({ KB }), { followup: { review: false, thanksText: "Thanks!" } }, "Linh");
});
const getJSONFromKV = async (KB, key) => JSON.parse((await KB.get(key)) || "null");

test("review ask: the team's own long message works; {app} and {link} are filled in; unknown {…} is refused", () => {
  const link = "https://apps.shopify.com/transtore-language-and-currency#modal-show=WriteReviewModal";
  const long = `I'm really glad to hear everything looks good now. Thank you so much! 😊

If you have a moment, I'd truly appreciate it if you could share your experience with {app} by leaving us a review: {link}

I'd love to hear your thoughts about: the quality of our support, your experience using the app, or any features you like or suggestions for improvement.

Your feedback means a lot to us and motivates our team to keep improving both our app and support service.

Thank you again for choosing {app}!`;
  assert.ok(long.length > 300 && long.length < REVIEW_TEXT_MAX);
  const f = { ...normFollowup({}), review: true, reviewLink: link, reviewText: long };
  assert.equal(reviewProblem(f), ""); // passes Shopify's wording rules
  assert.equal(normFollowup(f).reviewText, long); // not cut, line breaks kept
  assert.equal(normFollowup({ reviewText: "x".repeat(REVIEW_TEXT_MAX + 500) }).reviewText.length, REVIEW_TEXT_MAX);
  const sent = reviewMessage(f, "Transtore");
  assert.ok(sent.includes(`review: ${link}\n`) && sent.includes("choosing Transtore!") && !/[{}]/.test(sent));
  assert.match(reviewProblem({ ...f, reviewText: "Thanks for choosing {tên app}! {link}" }), /Unknown \{tên app\}/);
  assert.match(reviewProblem({ ...f, reviewText: "Thanks! {Link}" }), /Unknown \{Link\}/);
});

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

test("ask_info is for the team's list of details; a question to understand the issue is a normal answer", async () => {
  const fields = [{ id: "collabCode", text: "the store's 4-digit collaborator request code", enabled: true }];
  const e = await withConfig({ KB: fakeKV({ "cfg:settings": JSON.stringify({ v: 3, escalation: { askInfo: true, fields } }) }) });
  const line = actionRules(e)
    .split("\n")
    .find((l) => l.startsWith('- "ask_info"'));
  assert.ok(line.includes("collaborator request code"), "the details the team listed are in the rule");
  assert.match(line, /only for this list/);
  assert.match(line, /ask that as a normal "answer"/);
  // With the list switched off the bot hands off directly, as before
  const off = await withConfig({ KB: fakeKV({ "cfg:settings": JSON.stringify({ v: 3, escalation: { askInfo: false, fields } }) }) });
  assert.match(actionRules(off), /Do not use "ask_info": hand off directly/);
});

test("small tasks (picking articles, tagging) run on the model for small tasks when one is chosen; replies never do", async () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, opt = {}) => {
    const req = JSON.parse(opt.body);
    asked.push(req.model);
    return new Response(
      JSON.stringify({
        model: req.model,
        stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify({ ok: true, category: "other" }) }],
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    );
  };
  try {
    const kv = (extra) =>
      fakeKV({
        "cfg:settings": JSON.stringify({ v: 3, aiProvider: "anthropic", claudeModel: "claude-opus-5-5", ...extra }),
        "secret:anthropic": JSON.stringify({ key: "sk-ant-x" }),
      });
    const schema = { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } };
    const req = { instructions: "x", input: [{ role: "user", content: "hi" }], schemaName: "t", schema };
    // No model chosen for small tasks: everything runs on the main model
    let e = await withConfig({ KB: kv({}) });
    await callAI(e, { ...req, side: true });
    assert.deepEqual(asked, ["claude-opus-5-5"]);
    // Chosen: small tasks use it, replies keep the main model
    asked.length = 0;
    e = await withConfig({ KB: kv({ claudeSideModel: "claude-haiku-5-5" }) });
    await callAI(e, { ...req, side: true });
    await callAI(e, req);
    assert.deepEqual(asked, ["claude-haiku-5-5", "claude-opus-5-5"]);
    // The chosen model is tried before it is saved: a wrong name saves nothing
    globalThis.fetch = async (url, opt = {}) => {
      const req2 = JSON.parse(opt.body);
      if (req2.model === "claude-nope") return new Response(JSON.stringify({ error: { message: "model: claude-nope not found" } }), { status: 404 });
      return new Response(JSON.stringify({ model: req2.model, stop_reason: "end_turn", content: [{ type: "text", text: '{"ok":true}' }], usage: {} }));
    };
    const KB = kv({});
    e = await withConfig({ KB });
    await assert.rejects(apiSettings(e, { settings: { claudeSideModel: "claude-nope" } }, "t"), /model for small tasks, claude-nope/);
    assert.equal(JSON.parse(KB.m.get("cfg:settings")).claudeSideModel, undefined);
    await apiSettings(e, { settings: { claudeSideModel: "claude-haiku-5-5" } }, "t");
    assert.equal(JSON.parse(KB.m.get("cfg:settings")).claudeSideModel, "claude-haiku-5-5");
  } finally {
    globalThis.fetch = realFetch;
  }
});
