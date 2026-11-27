// Prompt và schema, Claude và OpenAI, chọn nhà cung cấp. (chạy: npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiSettings } from "../src/admin/api.js";
import { withConfig } from "../src/config.js";
import { actionRules, callAI, generateReply, noImagesNote, normQuestions, replySchema } from "../src/ai.js";
import { callClaude, claudeRequest, listClaudeModels } from "../src/claude.js";
import { UserError } from "../src/util.js";
import { CLAUDE_KEY, OPENAI_KEY, REPLY, claudeSays, fakeKV, openaiSays, withFetch } from "./helpers.mjs";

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

test("images: with no image in the chat the AI is told whether it can view images, so it doesn't make up a reason", () => {
  const on = noImagesNote({ BOT_NAME: "Bot" });
  assert.match(on, /You can view images/);
  assert.match(on, /no image came through/);
  assert.match(on, /Never say you can't view images/);
  const off = noImagesNote({ BOT_NAME: "Bot", CUSTOMER_IMAGES: "off" });
  assert.match(off, /You cannot view images/);
  assert.doesNotMatch(off, /You can view images/);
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
