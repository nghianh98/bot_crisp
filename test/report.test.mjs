// Số liệu Performance và trang Conversations. (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { onOperatorMessage, onVisitorMessage } from "../src/bot.js";
import { apiAnalytics, apiAnalyticsPeople } from "../src/admin/api.js";
import { localNow } from "../src/time.js";
import { withConfig } from "../src/config.js";
import { knownWebsite } from "../src/stats.js";
import { groupByChat } from "../admin-ui/src/lib/chats.js";
import { bot, fakeKV, msg, withFetch } from "./helpers.mjs";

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
