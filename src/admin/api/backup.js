// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// API trang quản trị: sao lưu và khôi phục (Settings → Backup).
import { SETTINGS_FIELDS, SETTINGS_VERSION, aiKey, normEscalation, normFollowup, normQuestions, upgradeSettings } from "../../config.js";
import { autoSyncOf, normWebUrl, rebuildKnowledge, rescheduleSync } from "../../knowledge.js";
import { logChange } from "../../stats.js";
import { normTags } from "../../tags.js";
import { STYLE_KEY, normStyle } from "../../style.js";
import { localNow } from "../../time.js";
import { cleanGuidance, cleanSnippet } from "../../training.js";
import { bad, clip, getJSON, putJSON } from "../../util.js";

// File sao lưu: tên "app" cũ vẫn nhận được khi khôi phục
const BACKUP_APP = "support-bot";
const BACKUP_APPS = [BACKUP_APP, "transtore-bot"];

export async function apiExport(env) {
  const [settings, guidance, snippets, kb, tags, style] = await Promise.all(
    ["cfg:settings", "cfg:guidance", "cfg:snippets", "cfg:kb", "cfg:tags", STYLE_KEY].map((k) => getJSON(env, k))
  );
  const data = {
    app: BACKUP_APP,
    version: 4,
    exportedAt: new Date().toISOString(),
    settings: upgradeSettings(settings, env) || {},
    guidance: guidance || [],
    snippets: snippets || [],
    tags: tags || null,
    style: normStyle(style),
    kb: { excluded: kb?.excluded || [], web: kb?.web || [], autoSync: autoSyncOf(kb) },
  };
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="bot-backup-${localNow(env).month}.json"`,
    },
  });
}

/* Khôi phục theo từng phần, để đem cách làm việc của bot này sang bot của app khác mà không chép kiến thức của app cũ:
   product    = sản phẩm, help center, email hỗ trợ, danh sách trang web và bài đang tắt
   bot        = tên bot, ngôn ngữ, chế độ, giờ làm việc, múi giờ, model AI, câu hỏi thử
   escalation = Escalation + Feedback & follow-up
   guidance, style, snippets, tags = đúng tên trang */
export const RESTORE_SECTIONS = {
  product: {
    label: "Product and knowledge sources",
    fields: ["product", "productDesc", "helpUrl", "helpSections", "helpPages", "helpSelector", "supportEmail"],
  },
  bot: {
    label: "Bot settings",
    fields: [
      "botName",
      "language",
      "snippetMode",
      "mode",
      "businessHours",
      "daysOff",
      "utcOffset",
      "aiProvider",
      "model",
      "claudeModel",
      "sideModel",
      "claudeSideModel",
      "effort",
    ],
  },
  escalation: { label: "Escalation and follow-up", fields: [] },
  guidance: { label: "Guidance", fields: [] },
  style: { label: "Writing style", fields: [] },
  snippets: { label: "Snippets", fields: [] },
  tags: { label: "Tags", fields: [] },
};

export async function apiImport(env, body, who) {
  const d = body.data;
  if (!d || !BACKUP_APPS.includes(d.app)) bad("This file isn't a backup from this bot's admin");
  const all = Object.keys(RESTORE_SECTIONS);
  const want = Array.isArray(body.sections) ? all.filter((k) => body.sections.includes(k)) : all;
  if (!want.length) bad("Choose at least one part to restore");
  const has = (k) => want.includes(k);
  const src = upgradeSettings(d.settings && typeof d.settings === "object" ? d.settings : {}, {}); // file cũ → dạng mới
  const settings = { ...(upgradeSettings(await getJSON(env, "cfg:settings"), env) || {}), v: SETTINGS_VERSION };
  for (const part of ["product", "bot"]) {
    if (!has(part)) continue;
    for (const k of RESTORE_SECTIONS[part].fields) {
      const f = SETTINGS_FIELDS[k];
      // Nhà cung cấp AI trong file sao lưu (file cũ không ghi = OpenAI) chỉ được chọn khi bot này có khoá của bên đó;
      // không thì giữ bên đang dùng, để bot không ngừng trả lời sau khi khôi phục. Khoá không bao giờ nằm trong file sao lưu.
      if (k === "aiProvider" && !aiKey(env, src[k] === "anthropic" ? "anthropic" : "openai")) continue;
      delete settings[k];
      if (src[k] == null) continue;
      const v = clip(src[k], f.max || 40, !!f.multiline);
      if ((!f.values || f.values.includes(v)) && (!f.check || f.check(v)) && (!f.required || v)) settings[k] = v;
    }
  }
  if (has("bot")) settings.testQuestions = normQuestions(src.testQuestions);
  if (has("escalation")) {
    settings.escalation = normEscalation(src.escalation);
    settings.followup = normFollowup(src.followup);
  }
  const writes = [putJSON(env, "cfg:settings", settings)];
  const done = [];
  let kb = null;
  if (has("product")) {
    kb = {
      excluded: (Array.isArray(d.kb?.excluded) ? d.kb.excluded : []).filter((x) => typeof x === "string").slice(0, 1000),
      web: (Array.isArray(d.kb?.web) ? d.kb.web : []).map(normWebUrl).filter(Boolean).slice(0, 20),
      autoSync: autoSyncOf(d.kb),
      imgRev: ((await getJSON(env, "cfg:kb")) || {}).imgRev || 0,
    };
    writes.push(putJSON(env, "cfg:kb", kb));
  }
  if (has("guidance")) {
    const guidance = (Array.isArray(d.guidance) ? d.guidance : [])
      .slice(0, 60)
      .map((g) => cleanGuidance(g, g?.by || who))
      .filter((g) => g.text);
    writes.push(putJSON(env, "cfg:guidance", guidance));
    done.push(`${guidance.length} guidance`);
  }
  if (has("snippets")) {
    const snippets = (Array.isArray(d.snippets) ? d.snippets : [])
      .slice(0, 300)
      .map((s) => cleanSnippet(s, s?.by || who))
      .filter((s) => s.q && s.a);
    writes.push(putJSON(env, "cfg:snippets", snippets));
    done.push(`${snippets.length} snippets`);
  }
  if (has("tags") && d.tags && typeof d.tags === "object") writes.push(putJSON(env, "cfg:tags", normTags(d.tags, env.__orig)));
  // File sao lưu cũ (trước khi có Writing style) không có phần này: giữ nguyên văn phong hiện tại
  if (has("style") && d.style && typeof d.style === "object") writes.push(putJSON(env, STYLE_KEY, normStyle(d.style)));
  await Promise.all(writes);
  await logChange(env, who, `Restored from backup: ${want.map((k) => RESTORE_SECTIONS[k].label).join(", ")}${done.length ? ` (${done.join(", ")})` : ""}`);
  if (kb) {
    await rebuildKnowledge(env, { kbCfg: kb });
    await rescheduleSync(env, kb.autoSync);
  }
  return { ok: true, restored: want };
}
