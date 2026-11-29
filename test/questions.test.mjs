// Export questions (Conversations → Export). (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiSettings } from "../src/admin/api.js";
import { localNow } from "../src/time.js";
import { withConfig } from "../src/config.js";
import { UserError } from "../src/util.js";
import { ASK_BATCH, BUDGET, askText, contactRows, emailBody, exportQuestions, extractAsks, hideCodes, isSkipped, skipList } from "../src/questions.js";
import { tagKeys } from "../src/tags.js";
import { asksCsv, csvCell, questionsCsv } from "../admin-ui/src/lib/questions.js";
import { OPENAI_KEY, bot, fakeKV, msg, openaiSays, resolved, withFetch } from "./helpers.mjs";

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

test("export questions: German, Dutch, Spanish, Italian and French sign-offs and a German legal footer are cut from emails", () => {
  const sig = "\nZoran Mandic\nGeschäftsführer\nTel +49 6147 000000";
  assert.equal(emailBody(`Ich habe auf Empfehlungen umgestellt.\nHerzliche Grüße${sig}`), "Ich habe auf Empfehlungen umgestellt.");
  assert.equal(emailBody(`Bitte prüfen.\n\nViele Grüße,${sig}`), "Bitte prüfen.");
  assert.equal(emailBody("Graag hulp.\nMet vriendelijke groet,\nJan"), "Graag hulp.");
  assert.equal(emailBody("Necesito ayuda.\nUn cordial saludo\nAna"), "Necesito ayuda.");
  assert.equal(emailBody("Aiuto per favore.\nUn saluto\nLuca"), "Aiuto per favore.");
  assert.equal(emailBody("Merci.\nBien cordialement,\nPaul"), "Merci.");
  assert.equal(emailBody("Danke.\nDiese E-Mail enthält vertrauliche und/oder rechtlich geschützte Informationen."), "Danke.");
});

test("export questions: the AI lists each question and request for help, in the order the rows were sent", async () => {
  const e = await withConfig({ KB: fakeKV(), OPENAI_API_KEY: OPENAI_KEY, PRODUCT_NAME: "Transtore" });
  const rows = [
    { q: "Hi", more: ["The switcher doesn't show on my store\ntheme is Dawn"] },
    { q: "thanks!", more: [] },
    { q: "How do I add a currency? Also please refund me", more: [] },
    { q: "Can I cancel?", more: [] },
  ];
  let r;
  const calls = await withFetch(
    () =>
      openaiSays({
        contacts: [
          { n: 1, items: [{ kind: "request", text: "The language switcher doesn't show on my store.", category: "display" }] },
          { n: 2, items: [] },
          {
            n: 3,
            items: [
              { kind: "question", text: "How do I add a currency?", category: "how-to" },
              { kind: "request", text: "Please refund my last charge.", category: "billing" },
              { kind: "question", text: "How do I add a currency?", category: "how-to" }, // the same thing twice: kept once
              { kind: "odd", text: "  ", category: "billing" }, // nothing written: left out
              { kind: "odd", text: "Is there a free plan?", category: "pricing" }, // unknown kind and tag
            ],
          },
          { n: 9, items: [{ kind: "question", text: "Not one of the rows", category: "other" }] }, // no such contact: ignored
        ],
      }),
    async () => (r = await extractAsks(e, { rows }))
  );
  assert.deepEqual(r.asks, [
    [{ kind: "request", text: "The language switcher doesn't show on my store.", cat: "display" }],
    [],
    [
      { kind: "question", text: "How do I add a currency?", cat: "how-to" },
      { kind: "request", text: "Please refund my last charge.", cat: "billing" },
      { kind: "question", text: "Is there a free plan?", cat: "" },
    ],
    null, // the AI left the fourth contact out: the file keeps it as the customer wrote it
  ]);
  // One AI call for the whole batch: every contact numbered, with what the customer added after a reply, and the bot's tags to choose from
  assert.equal(calls.length, 1);
  const sent = calls[0].body.input[0].content;
  assert.match(sent, /^<contact n="1">\nHi\n\nLater, after a reply:\nThe switcher doesn't show on my store\ntheme is Dawn\n<\/contact>/);
  assert.match(sent, /<contact n="4">\nCan I cancel\?\n<\/contact>$/);
  assert.match(calls[0].body.instructions, /support team of Transtore/);
  const item = calls[0].body.text.format.schema.properties.contacts.items.properties.items.items.properties;
  assert.deepEqual([item.kind.enum, item.category.enum], [["question", "request"], tagKeys(e)]);
});

test("export questions: sorting with AI needs an AI key and takes one batch at a time", async () => {
  await assert.rejects(extractAsks(await withConfig({ KB: fakeKV() }), { rows: [{ q: "hi" }] }), /Add an AI key in Settings → AI/);
  const e = await withConfig({ KB: fakeKV(), OPENAI_API_KEY: OPENAI_KEY });
  await assert.rejects(extractAsks(e, { rows: [] }), /No questions to sort/);
  await assert.rejects(extractAsks(e, { rows: Array.from({ length: ASK_BATCH + 1 }, () => ({ q: "hi" })) }), new RegExp(`at most ${ASK_BATCH} rows`));
  // A very long contact is cut to a size the AI reads quickly; empty follow-ups add nothing
  assert.equal(askText({ q: "x".repeat(5000) }).length, 3000);
  assert.equal(askText({ q: "Hi", more: ["", "  "] }), "Hi");
});

test("export questions: with the AI, the file has one line per question or request", () => {
  const t = Date.UTC(2026, 10, 26, 13, 3); // 13:03 GMT = 20:03 in GMT+7
  const row = (sid, q, more = [], extra = {}) => ({
    t,
    sid,
    q,
    more,
    origin: "chat",
    by: "team",
    resolved: false,
    topic: "",
    segments: "",
    country: "",
    ...extra,
  });
  const rows = [
    row("session_1", "Hi", ["The switcher doesn't show"], { topic: "Display", country: "DE", resolved: true, by: "both", segments: "vip" }),
    row("session_2", "thanks"),
    row("session_3", "how do I add a currency, and can I get a refund?", [], { origin: "email", topic: "Billing" }),
    row("session_4", "=1+1"),
  ];
  const asks = [
    [{ kind: "request", text: "The language switcher doesn't show.", cat: "display" }],
    [], // asked nothing: left out
    [
      { kind: "question", text: "How do I add a currency?", cat: "" }, // no tag from the AI: the conversation's topic
      { kind: "request", text: "Please refund my last charge.", cat: "billing" },
    ],
    null, // not sorted by the AI: kept as the customer wrote it
  ];
  const tags = [
    { key: "display", label: "Storefront display" },
    { key: "billing", label: "Billing" },
  ];
  const lines = asksCsv(rows, asks, { website: "web1", utcOffset: 7, tags }).split("\r\n");
  assert.deepEqual(lines, [
    "﻿Date,Type,Question or request,Topic,What the customer wrote,Channel,Answered by,Resolved,Country,Other segments,Conversation in Crisp",
    '2026-11-26 20:03,Help request,The language switcher doesn\'t show.,Storefront display,"Hi\n\nThe switcher doesn\'t show",Chat,"Bot, then team",Yes,DE,vip,https://app.crisp.chat/website/web1/inbox/session_1/',
    '2026-11-26 20:03,Question,How do I add a currency?,Billing,"how do I add a currency, and can I get a refund?",Email,Team,No,,,https://app.crisp.chat/website/web1/inbox/session_3/',
    '2026-11-26 20:03,Help request,Please refund my last charge.,Billing,"how do I add a currency, and can I get a refund?",Email,Team,No,,,https://app.crisp.chat/website/web1/inbox/session_3/',
    "2026-11-26 20:03,Not sorted by AI,,,'=1+1,Chat,Team,No,,,https://app.crisp.chat/website/web1/inbox/session_4/",
    "",
  ]);
});
