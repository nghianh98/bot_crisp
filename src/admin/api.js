// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// API của trang quản trị (/api/*): trang /admin gọi vào đây để đọc và lưu dữ liệu.
import { isAdmin, whoOf } from "./auth.js";
import { aiReady } from "../ai.js";
import {
  AI_PROVIDERS,
  FOLLOWUP_DEFAULT,
  GUIDANCE_CATS,
  MAX_CUSTOM_REASONS,
  MAX_DAYS_OFF,
  MAX_FIELDS,
  MAX_RULE_CHARS,
  MAX_TAGS,
  MAX_TEST_QUESTIONS,
  MODE_LABELS,
  PRIORITY_DEFAULT,
  PRIORITY_LEVELS,
  QUEUE,
  TRIGGERS,
  UPSET_DEFAULT,
  URGENT_DEFAULT,
  UTC_OFFSETS,
  WAITING_DEFAULT,
  aiProvider,
  cfg,
  withConfig,
} from "../config.js";
import { exportQuestions, extractAsks } from "../questions.js";
import { SYNC, rebuildKnowledge } from "../knowledge.js";
import { logChange, readLog } from "../stats.js";
import { loadDoc } from "../store.js";
import { DEFAULT_RULES, MAX_EXAMPLES, MAX_RULES_CHARS, getStyle } from "../style.js";
import { localNow } from "../time.js";
import { legacyTraining } from "../training.js";
import { UserError, getJSON, json, putJSON } from "../util.js";
import { apiAi, apiSettings, apiTags, settingsView } from "./api/settings.js";
import { apiGuidance, apiStyle, apiSnippets } from "./api/training.js";
import { kbView, apiKb } from "./api/knowledge.js";
import { apiTest } from "./api/testbot.js";
import { apiAnalytics, apiAnalyticsPeople, apiLogUpdate, apiSuggest } from "./api/analytics.js";
import { apiExport, RESTORE_SECTIONS, apiImport } from "./api/backup.js";

// Mỗi trang admin một file trong ./api/. Export lại ở đây để nơi khác (worker.js, test) vẫn import từ api.js như cũ.
export * from "./api/settings.js";
export * from "./api/training.js";
export * from "./api/knowledge.js";
export * from "./api/testbot.js";
export * from "./api/analytics.js";
export * from "./api/backup.js";

export const monthParam = (env, url) => (/^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "") ? url.searchParams.get("month") : localNow(env).month);

export async function api(env, request, url) {
  if (!(await isAdmin(env, request))) return json({ error: "Your session has expired. Reload the page and sign in again." }, 401);
  if (!env.KB) return json({ error: "The KV binding named KB is missing in Cloudflare." }, 500);
  let body = {};
  if (request.method === "POST") {
    if (!(request.headers.get("content-type") || "").includes("application/json")) return json({ error: "Unsupported request format" }, 415);
    body = (await request.json().catch(() => ({}))) || {};
  }
  const who = whoOf(request);
  // Có Durable Object: bot thật trả lời không bị giới hạn 30 giây, nên khung Test the bot và Settings cũng chạy như vậy
  env = await withConfig(env.CONV ? { ...env, __long: true } : env);
  try {
    switch (`${request.method} ${url.pathname}`) {
      case "GET /api/state":
        return json(await apiState(env, url, who));
      case "POST /api/settings":
        return json(await apiSettings(env, body, who));
      case "POST /api/guidance":
        return json(await apiGuidance(env, body, who));
      case "POST /api/style":
        return json(await apiStyle(env, body, who));
      case "POST /api/snippets":
        return json(await apiSnippets(env, body, who));
      case "POST /api/kb":
        return json(await apiKb(env, body, who));
      case "POST /api/tags":
        return json(await apiTags(env, body, who));
      case "POST /api/test":
        return json(await apiTest(env, body));
      case "POST /api/ai":
      case "POST /api/openai":
        return json(await apiAi(env, body, who)); // tên cũ, tab admin mở từ trước còn gọi
      case "GET /api/analytics":
        return json(await apiAnalytics(env, monthParam(env, url)));
      case "POST /api/analytics":
        return json(await apiAnalyticsPeople(env, body));
      case "GET /api/log":
        return json({ month: monthParam(env, url), items: (await readLog(env, monthParam(env, url))).items });
      case "POST /api/log":
        return json(await apiLogUpdate(env, body, who));
      case "POST /api/suggest":
        return json(await apiSuggest(env, body));
      case "POST /api/questions":
        return json(await exportQuestions(env, body, who)); // Conversations → Export questions
      case "POST /api/questions/asks":
        return json(await extractAsks(env, body)); // Export questions: AI tách từng câu hỏi và yêu cầu giúp đỡ
      case "GET /api/export":
        return apiExport(env);
      case "POST /api/import":
        return json(await apiImport(env, body, who));
    }
    return json({ error: "Unknown API" }, 404);
  } catch (e) {
    if (e instanceof UserError) return json(e.code ? { error: e.message, code: e.code } : { error: e.message }, 400); // code: trang admin biết lỗi nằm ở ô nào
    console.error("[api]", e?.stack || e);
    return json({ error: e?.message || "Unknown error" }, 500);
  }
}

export async function ensureMigrated(env, who) {
  const [g, sn] = await Promise.all([getJSON(env, "cfg:guidance"), getJSON(env, "cfg:snippets")]);
  if (g && sn) return { guidance: g, snippets: sn };
  const legacy = await legacyTraining(env);
  const out = { guidance: g || legacy.guidance, snippets: sn || legacy.snippets };
  if (!g) await putJSON(env, "cfg:guidance", out.guidance);
  if (!sn) await putJSON(env, "cfg:snippets", out.snippets);
  if (legacy.guidance.length || legacy.snippets.length) {
    await logChange(env, who, `Moved data from the old settings page: ${legacy.guidance.length} guidance, ${legacy.snippets.length} snippets`);
  }
  return out;
}

// Khoá của nhà cung cấp AI đang chọn (dòng "AI key" ở Overview và Settings)
export function aiHealth(env) {
  const p = aiProvider(env);
  const P = AI_PROVIDERS[p];
  const info = env.__ai?.[p];
  return {
    label: "AI key",
    ok: aiReady(env),
    detail: info?.from === "admin" ? `${P.name}: saved in Settings → AI (${info.hint})` : `${P.name}: set in Cloudflare (${P.keyEnv})`,
    fix: `Add a ${P.name} API key in Settings → AI`,
  };
}

export async function apiState(env, url, who) {
  const t = await ensureMigrated(env, who);
  const [kbCfg, st] = await Promise.all([getJSON(env, "cfg:kb").then((x) => x || {}), getJSON(env, SYNC)]);
  let meta = (await getJSON(env, "kb:meta")) || {};
  if (meta.pages && !meta.articles) meta = await rebuildKnowledge(env, { kbCfg });
  const month = localNow(env).month;
  const [log, changelog, queue, style] = await Promise.all([readLog(env, month), getJSON(env, "cfg:changelog", []), loadDoc(env, QUEUE, {}), getStyle(env)]);
  return {
    who,
    month,
    ...settingsView(env),
    guidance: t.guidance,
    snippets: t.snippets,
    style,
    kb: kbView(env, meta, kbCfg, st),
    health: [
      { label: "Crisp keys", ok: !!(env.CRISP_IDENTIFIER && env.CRISP_KEY), fix: "Add CRISP_IDENTIFIER and CRISP_KEY in Cloudflare" },
      { label: "Crisp webhook signature", ok: !!env.CRISP_HOOK_SECRET || cfg(env, "VERIFY_HOOKS") === "false", fix: "Add CRISP_HOOK_SECRET in Cloudflare" },
      aiHealth(env),
      {
        label: "Long thinking time",
        ok: !!env.CONV,
        detail: "Replies run in a Durable Object, without the 30 second limit",
        fix: "Add the durable_objects binding CONV and its migration in wrangler.jsonc, then deploy",
      },
      {
        label: "Help center",
        ok: (meta.pages || 0) > 0,
        detail: meta.pages ? `${meta.pages}/${meta.total ?? meta.urls} articles in use` : "Not loaded yet",
        fix: cfg(env, "HELP_CENTER_URL")
          ? "Click Sync now on the Knowledge page. Also check the Cron trigger * * * * * is on in Cloudflare."
          : "Add your help center link in Settings → Product, then click Sync now on the Knowledge page.",
      },
    ],
    aiReady: aiReady(env), // Export questions: có khoá AI thì tick sẵn "tách câu hỏi bằng AI"
    pending: log.items.filter((x) => x.gap && !x.st).length,
    // Mục của báo cáo cũ (legacy) chỉ là câu hỏi, không phải câu trả lời của bot: chúng nằm ở trang Suggestions,
    // trang Conversations không hiện chúng, nên Overview cũng không liệt kê.
    recent: log.items
      .filter((x) => !x.legacy)
      .slice(-6)
      .reverse(),
    lastReply: log.items.findLast((x) => !x.legacy)?.t || null,
    queued: Object.keys(queue || {}).length,
    changelog: changelog.slice(-80).reverse(),
    webhookUrl: `${url.origin}/crisp/hooks`,
    tags: env.__tags,
    meta: {
      guidanceCats: GUIDANCE_CATS,
      defaultRules: DEFAULT_RULES,
      maxRulesChars: MAX_RULES_CHARS,
      maxExamples: MAX_EXAMPLES,
      triggers: Object.fromEntries(Object.entries(TRIGGERS).map(([k, v]) => [k, { label: v.label, hint: v.hint }])),
      priorityLevels: PRIORITY_LEVELS,
      // Chữ mặc định của các ô team sửa được (để nút "Restore default" điền lại)
      defaults: {
        upset: UPSET_DEFAULT,
        waiting: WAITING_DEFAULT,
        priority: PRIORITY_DEFAULT,
        urgent: URGENT_DEFAULT,
        fallbackText: FOLLOWUP_DEFAULT.fallbackText,
        reviewText: FOLLOWUP_DEFAULT.reviewText,
      },
      utcOffsets: UTC_OFFSETS,
      maxFields: MAX_FIELDS,
      maxCustomReasons: MAX_CUSTOM_REASONS,
      maxRuleChars: MAX_RULE_CHARS,
      maxTestQuestions: MAX_TEST_QUESTIONS,
      restoreSections: Object.fromEntries(Object.entries(RESTORE_SECTIONS).map(([k, v]) => [k, v.label])),
      modes: MODE_LABELS,
      maxTags: MAX_TAGS,
      utcOffset: Number(cfg(env, "UTC_OFFSET_HOURS")),
      maxDaysOff: MAX_DAYS_OFF,
    },
  };
}
