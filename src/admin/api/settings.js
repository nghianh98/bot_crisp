// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// API trang quản trị: Settings (cài đặt chung, khoá và model AI) và Tags.
import { checkAI, listModels } from "../../ai.js";
import {
  reviewProblem,
  AI_PROVIDERS,
  MAX_RULE_CHARS,
  MAX_TAGS,
  MODE_LABELS,
  SETTINGS_FIELDS,
  SETTINGS_VERSION,
  UPSET_DEFAULT,
  WAITING_DEFAULT,
  aiKey,
  aiModel,
  aiProvider,
  applySettings,
  sideModel,
  cfg,
  currentMode,
  effortLevel,
  keyHint,
  normEscalation,
  normFollowup,
  normQuestions,
  upgradeSettings,
  withAiKey,
} from "../../config.js";
import { SYNC, newSyncJob, selectorError } from "../../knowledge.js";
import { logChange } from "../../stats.js";
import { cleanTag, normTags, tagSlug } from "../../tags.js";
import { teamStatus } from "../../time.js";
import { bad, clip, getJSON, putJSON } from "../../util.js";

export function settingsView(env) {
  const settings = {},
    sources = {};
  for (const [k, f] of Object.entries(SETTINGS_FIELDS)) {
    settings[k] = k === "mode" ? currentMode(env) : k === "effort" ? effortLevel(env) : k === "aiProvider" ? aiProvider(env) : cfg(env, f.env);
    sources[k] = env.__saved?.[k] != null && env.__saved[k] !== "" ? "admin" : env.__orig?.[f.env] ? "cloudflare" : "default";
  }
  // team: team đang làm hay nghỉ theo cài đặt ĐÃ LƯU, và bot đang báo khách team quay lại lúc nào (Settings hiện cho team kiểm tra)
  return { settings, sources, escalation: env.__esc, followup: env.__fu, testQuestions: env.__test, ai: env.__ai, team: teamStatus(env) };
}

export async function apiTags(env, body, who) {
  const cur = normTags(await getJSON(env, "cfg:tags"), env.__orig);
  let msg;
  if (body.op === "save") {
    const key = String(body.item?.key || "")
      .trim()
      .toLowerCase();
    const prev = cur.items.find((t) => t.key === key);
    const item = cleanTag({ ...body.item, key });
    if (!item) bad("Tag keys can only use lowercase letters, numbers, - and _, for example shipping-app");
    if (prev) cur.items = cur.items.map((t) => (t.key === key ? item : t));
    else {
      if (cur.items.length >= MAX_TAGS) bad(`Up to ${MAX_TAGS} tags, so the AI can pick accurately`);
      const at = cur.items.findIndex((t) => t.key === "other");
      cur.items.splice(at < 0 ? cur.items.length : at, 0, item); // "other" luôn ở cuối
    }
    msg = prev
      ? prev.enabled !== item.enabled
        ? `${item.enabled ? "Turned on" : "Turned off"} tag ${cur.prefix}${key}`
        : `Edited tag ${cur.prefix}${key}`
      : `Added tag ${cur.prefix}${key}`;
  } else if (body.op === "delete") {
    if (body.key === "other") bad("The other tag is the default and can't be removed");
    if (!cur.items.some((t) => t.key === body.key)) bad("Tag not found");
    cur.items = cur.items.filter((t) => t.key !== body.key);
    msg = `Deleted tag ${cur.prefix}${body.key}`;
  } else if (body.op === "settings") {
    const prefix = String(body.prefix ?? cur.prefix)
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9_-]{0,20}$/.test(prefix)) bad("The prefix can only use lowercase letters, numbers, - and _");
    const segments = {};
    for (const k of ["paused", "handoff", "urgent", "p1", "p2"]) {
      const v = String(body.segments?.[k] ?? cur.segments[k])
        .trim()
        .toLowerCase();
      if (!tagSlug(v, 40)) bad("Segment names can only use lowercase letters, numbers, - and _");
      segments[k] = v;
    }
    if (new Set(Object.values(segments)).size < 5) bad("Each status segment needs a different name");
    cur.prefix = prefix;
    cur.timing = body.timing === "resolve" ? "resolve" : body.timing === "first" ? "first" : cur.timing;
    cur.segments = segments;
    msg = `Tag settings: prefix "${prefix}", tag ${cur.timing === "first" ? "on the bot's first reply" : "on Resolve"}`;
  } else bad("Unknown action");
  await putJSON(env, "cfg:tags", cur);
  await logChange(env, who, msg);
  return { tags: normTags(cur, env.__orig) };
}

export async function apiSettings(env, body, who) {
  // Bot chạy từ trước bản 2: nâng dữ liệu cũ lên (compat.js); lần lưu này ghi luôn dạng mới vào KV
  const cur = upgradeSettings(await getJSON(env, "cfg:settings"), env) || {};
  const changed = [];
  for (const [k, raw] of Object.entries(body.settings || {})) {
    const f = SETTINGS_FIELDS[k];
    if (!f) continue;
    const v = clip(raw, f.max || 40, !!f.multiline);
    if (f.values && !f.values.includes(v)) bad(`${f.label}: invalid value`);
    if (f.required && !v) bad(`${f.label} can't be empty`);
    if (f.check && !f.check(v)) bad(f.error);
    if ((cur[k] ?? (k === "mode" ? env.__saved?.mode : undefined) ?? null) !== v) {
      cur[k] = v;
      changed.push(`${f.label}: ${k === "mode" ? MODE_LABELS[v] : k === "aiProvider" ? AI_PROVIDERS[v].name : clip(v, 80) || "(empty)"}`);
    }
  }
  for (const [part, norm, label] of [
    ["escalation", normEscalation, "Escalation"],
    ["followup", normFollowup, "Feedback & follow-up"],
  ]) {
    if (!body[part] || typeof body[part] !== "object") continue;
    const before = norm(cur[part]);
    const patch = { ...body[part] };
    if (part === "escalation") {
      // Ô luật để y như mặc định → lưu null, để bot tiếp tục theo mặc định
      if (typeof patch.upset === "string" && patch.upset.trim() === UPSET_DEFAULT) patch.upset = null;
      if (typeof patch.waiting === "string" && patch.waiting.trim() === WAITING_DEFAULT) patch.waiting = null;
      for (const k of ["upset", "waiting"])
        if (typeof patch[k] === "string" && patch[k].length > MAX_RULE_CHARS) bad(`That text can be up to ${MAX_RULE_CHARS} characters`);
    }
    const next = norm({ ...before, ...patch });
    // Xin review: link phải là link App Store, lời phải trung lập (luật Shopify), bật thì phải có link và {link}
    if (part === "followup" && ["review", "reviewLink", "reviewText"].some((k) => k in patch)) {
      const why = reviewProblem(next);
      if (why) bad(why);
    }
    if (JSON.stringify(next) !== JSON.stringify(before)) {
      cur[part] = next;
      changed.push(label);
    }
  }
  if (Array.isArray(body.testQuestions)) {
    const next = normQuestions(body.testQuestions);
    if (JSON.stringify(next) !== JSON.stringify(normQuestions(cur.testQuestions))) {
      cur.testQuestions = next;
      changed.push(`Test questions: ${next.length}`);
    }
  }
  if (cur.helpSelector && cur.helpSelector !== cfg(env, "HELP_CENTER_SELECTOR")) {
    const err = selectorError(cur.helpSelector);
    if (err) bad(`Article content area: this selector can't be used (${err}). Use a simple one like .article-body or #content.`);
  }
  // Đổi help center (link, section, danh sách bài, vùng nội dung): đọc danh sách bài ngay để báo lỗi trước khi lưu, rồi cho sync chạy lại từ đầu (cron đọc tiếp từng phần)
  let helpJob = null;
  const nextEnv = applySettings(env, { ...cur, mode: cur.mode ?? env.__saved?.mode });
  // Đổi nhà cung cấp AI hoặc model: gọi thử AI thật một lần trước khi lưu, để lỗi (khoá, model, workspace) hiện ngay ở đây
  // chứ không phải ở khách. Gọi thử hỏng thì không lưu gì, bot vẫn chạy như cũ.
  const ai = aiProvider(nextEnv);
  const switched = ai !== aiProvider(env);
  if (switched || aiModel(nextEnv) !== aiModel(env)) {
    const name = AI_PROVIDERS[ai].name;
    if (!aiKey(nextEnv)) {
      if (switched) bad(`Add a ${name} API key first, then switch the bot to ${name}.`);
    } else {
      await checkAI(nextEnv).catch((e) =>
        bad(`${name} didn't answer a test request with the model ${aiModel(nextEnv)}: ${String(e?.message || e).replace(/[.\s]+$/, "")}. Nothing was saved.`)
      );
    }
  }
  // Model cho việc phụ vừa đổi (hoặc đổi nhà cung cấp): cũng gọi thử một lần, để model gõ sai không âm thầm làm hỏng bước chọn bài
  if (aiKey(nextEnv) && sideModel(nextEnv) !== aiModel(nextEnv) && (switched || sideModel(nextEnv) !== sideModel(env))) {
    await checkAI(nextEnv, { side: true }).catch((e) =>
      bad(
        `${AI_PROVIDERS[ai].name} didn't answer a test request with the model for small tasks, ${sideModel(nextEnv)}: ${String(e?.message || e).replace(/[.\s]+$/, "")}. Nothing was saved.`
      )
    );
  }
  if (["HELP_CENTER_URL", "HELP_CENTER_SECTIONS", "HELP_CENTER_PAGES", "HELP_CENTER_SELECTOR"].some((k) => cfg(nextEnv, k) !== cfg(env, k))) {
    const kbCfg = (await getJSON(env, "cfg:kb")) || {};
    try {
      helpJob = await newSyncJob(nextEnv, kbCfg, who);
    } catch (e) {
      bad(`Couldn't read the help center: ${e.message}`);
    }
  }
  if (changed.length) {
    cur.v = SETTINGS_VERSION;
    await putJSON(env, "cfg:settings", cur);
    await logChange(env, who, `Settings: ${changed.join("; ")}`);
  }
  if (helpJob) {
    const st = (await getJSON(env, SYNC)) || {};
    st.job = { ...helpJob, touched: 0 }; // touched 0: cron bắt đầu đọc ngay phút tới
    delete st.error;
    await putJSON(env, SYNC, st);
  }
  return { ...settingsView(nextEnv), helpSync: !!helpJob };
}

// Settings → AI: khoá của từng nhà cung cấp (OpenAI, Claude) và danh sách model khoá đó dùng được.
// Khoá không bao giờ được gửi lại trình duyệt. Lưu hay xoá khoá của bên này không đụng tới khoá của bên kia.
const workspaceId = (v) => {
  const w = clip(v, 80);
  if (w && !/^[\w-]{6,80}$/.test(w)) bad("That doesn't look like a workspace ID. It looks like wrkspc_01Jw… (Claude Console → Workspaces → ID column).");
  return w;
};

export async function apiAi(env, body, who) {
  const p = body.provider === "anthropic" ? "anthropic" : "openai";
  const P = AI_PROVIDERS[p];
  const view = (rec) => withAiKey(env.__orig || env, p, rec).__ai;
  switch (body.op) {
    case "models": {
      if (!aiKey(env, p)) bad(`Add a ${P.name} API key first`);
      return { provider: p, models: await listModels(env, p, aiKey(env, p), { workspace: env.ANTHROPIC_WORKSPACE_ID }) };
    }
    case "saveKey": {
      const key = String(body.key || "").trim();
      if (p === "anthropic") {
        if (!/^sk-ant-[\w-]{20,300}$/.test(key))
          bad("That doesn't look like a Claude API key. Keys start with sk-ant- (create one at platform.claude.com/settings/keys).");
      } else {
        if (/^sk-ant-/.test(key)) bad("That is a Claude key. Save it under Claude instead.");
        if (!/^sk-[\w-]{20,300}$/.test(key)) bad("That doesn't look like an OpenAI API key. Keys start with sk- (copy it from platform.openai.com/api-keys).");
      }
      const workspace = p === "anthropic" ? workspaceId(body.workspace) : "";
      let models = null;
      let warning = null;
      try {
        models = await listModels(env, p, key, { workspace });
      } catch (e) {
        if (e.status !== 403) throw e; // 403: khoá giới hạn quyền, không được xem danh sách model, nhưng vẫn gọi AI được
        warning = "Key saved. It isn't allowed to list models (restricted key), so type the model name yourself.";
      }
      const rec = { key, by: who, at: Date.now() };
      if (workspace) rec.workspace = workspace;
      await putJSON(env, P.store, rec);
      await logChange(env, who, `Saved a new ${P.name} API key (${keyHint(key)})${workspace ? ` for workspace ${workspace}` : ""}`);
      return { provider: p, ai: view(rec), models, warning };
    }
    case "saveWorkspace": {
      // Claude: đổi workspace ID của khoá đã lưu mà không phải dán lại khoá (Console chỉ hiện khoá một lần)
      if (p !== "anthropic") bad("Unknown action");
      const rec = await getJSON(env, P.store);
      if (!rec?.key) bad("Save a Claude API key first");
      const workspace = workspaceId(body.workspace);
      const models = await listModels(env, p, rec.key, { workspace }); // khoá + workspace phải chạy được mới lưu
      if (workspace) rec.workspace = workspace;
      else delete rec.workspace;
      await putJSON(env, P.store, rec);
      await logChange(env, who, workspace ? `Set the Claude workspace ID to ${workspace}` : "Removed the Claude workspace ID");
      return { provider: p, ai: view(rec), models };
    }
    case "removeKey": {
      await env.KB.delete(P.store);
      await logChange(env, who, `Removed the ${P.name} API key saved in admin`);
      return { provider: p, ai: view(null), models: null };
    }
  }
  bad("Unknown action");
}
