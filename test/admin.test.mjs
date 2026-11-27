// API trang quản trị: Settings, Snippets, nhật ký, Test the bot, trang status. (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiAi, apiAnalytics, apiLogUpdate, apiSettings, apiSnippets, apiState, apiTest } from "../src/admin/api.js";
import { localNow } from "../src/time.js";
import { statusPage } from "../src/admin/pages.js";
import { withConfig } from "../src/config.js";
import { CLAUDE_KEY, OPENAI_KEY, REPLY, claudeSays, fakeKV, openaiSays, withFetch } from "./helpers.mjs";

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
