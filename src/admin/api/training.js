// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// API trang quản trị: Guidance, Writing style, Snippets.
import { logChange } from "../../stats.js";
import { MAX_EXAMPLES, MAX_RULES_CHARS, MAX_STYLE_CHARS, STYLE_KEY, cleanExample, cleanRules, getStyle } from "../../style.js";
import { cleanGuidance, cleanSnippet, legacyTraining, parseFaq } from "../../training.js";
import { bad, clip, getJSON, putJSON } from "../../util.js";
import { apiLogUpdate } from "./analytics.js";

export async function apiGuidance(env, body, who) {
  let items = (await getJSON(env, "cfg:guidance")) ?? (await legacyTraining(env)).guidance;
  if (body.op === "save") {
    const prev = items.find((g) => g.id === body.item?.id);
    const item = cleanGuidance({ ...body.item, id: prev?.id }, who);
    if (!item.text) bad("Write what the bot should do");
    if (prev) items = items.map((g) => (g.id === prev.id ? item : g));
    else {
      if (items.length >= 60) bad("Up to 60 guidance items. Merge or delete some first.");
      items.push(item);
    }
    const name = item.title || item.text.slice(0, 50);
    await logChange(
      env,
      who,
      prev
        ? prev.enabled !== item.enabled
          ? `${item.enabled ? "Turned on" : "Turned off"} guidance "${name}"`
          : `Edited guidance "${name}"`
        : `Added guidance "${name}"`
    );
  } else if (body.op === "delete") {
    const prev = items.find((g) => g.id === body.id);
    if (!prev) bad("Guidance not found");
    items = items.filter((g) => g.id !== body.id);
    await logChange(env, who, `Deleted guidance "${prev.title || prev.text.slice(0, 50)}"`);
  } else bad("Unknown action");
  await putJSON(env, "cfg:guidance", items);
  return { guidance: items };
}

// Văn phong: độ dài, câu tự giới thiệu, câu trả lời mẫu của team (xem style.js)
export async function apiStyle(env, body, who) {
  const style = await getStyle(env);
  const exName = (e) => clip(e.situation || e.group || e.text, 50);
  if (body.op === "settings") {
    const changes = [];
    if (Object.hasOwn(body, "rules")) {
      // chuỗi = luật của team (trống = không có luật viết nào); null = quay về luật mặc định
      const rules = cleanRules(body.rules);
      if (typeof body.rules === "string" && body.rules.length > MAX_RULES_CHARS) bad(`Writing rules can be up to ${MAX_RULES_CHARS} characters`);
      if (rules !== style.rules)
        changes.push(rules == null ? "restored the default writing rules" : rules ? "edited the writing rules" : "removed all writing rules");
      style.rules = rules;
    }
    if (body.intro != null) {
      const intro = clip(body.intro, 80);
      if (intro !== style.intro) changes.push(intro ? `introduction "${intro}"` : "no introduction");
      style.intro = intro;
    }
    if (changes.length) await logChange(env, who, `Writing style: ${changes.join(", ")}`);
  } else if (body.op === "save") {
    const prev = style.examples.find((e) => e.id === body.item?.id);
    const item = cleanExample({ ...body.item, id: prev?.id }, who, prev);
    if (!item.text) bad("Paste the reply your team wrote");
    if (prev) style.examples = style.examples.map((e) => (e.id === prev.id ? item : e));
    else {
      if (style.examples.length >= MAX_EXAMPLES) bad(`Up to ${MAX_EXAMPLES} example replies. Delete some first.`);
      style.examples.push(item);
    }
    await logChange(
      env,
      who,
      prev
        ? prev.enabled !== item.enabled
          ? `${item.enabled ? "Turned on" : "Turned off"} example reply "${exName(item)}"`
          : `Edited example reply "${exName(item)}"`
        : `Added example reply "${exName(item)}"`
    );
  } else if (body.op === "delete") {
    const ids = new Set([].concat(body.ids || [], body.id || []).filter((x) => typeof x === "string"));
    const gone = style.examples.filter((e) => ids.has(e.id));
    if (!gone.length) bad("Example reply not found. Reload the page.");
    style.examples = style.examples.filter((e) => !ids.has(e.id));
    await logChange(env, who, gone.length === 1 ? `Deleted example reply "${exName(gone[0])}"` : `Deleted ${gone.length} example replies`);
  } else if (body.op === "import") {
    const seen = new Set(style.examples.map((e) => e.text.replace(/\s+/g, " ").trim().toLowerCase()));
    const add = [];
    for (const x of Array.isArray(body.items) ? body.items : []) {
      const item = cleanExample({ group: x?.group, situation: x?.situation, text: x?.text, enabled: true }, who);
      const k = item.text.replace(/\s+/g, " ").trim().toLowerCase();
      if (!item.text || seen.has(k)) continue;
      seen.add(k);
      add.push(item);
    }
    if (!add.length) bad("No new replies to import (empty, or already in the list)");
    if (style.examples.length + add.length > MAX_EXAMPLES)
      bad(`Up to ${MAX_EXAMPLES} example replies: you have ${style.examples.length}, this file adds ${add.length}. Untick some rows or delete old ones first.`);
    style.examples.push(...add);
    await logChange(env, who, `Imported ${add.length} example replies`);
  } else bad("Unknown action");
  const size = style.examples.reduce((n, e) => n + e.text.length, 0);
  if (size > MAX_STYLE_CHARS) bad("Example replies are too long in total. Shorten or delete some first.");
  await putJSON(env, STYLE_KEY, style);
  return { style };
}

export async function apiSnippets(env, body, who) {
  let items = (await getJSON(env, "cfg:snippets")) ?? (await legacyTraining(env)).snippets;
  let saved = null;
  let changed; // op "enable": id các snippet thật sự đổi trạng thái
  if (body.op === "save") {
    const prev = items.find((s) => s.id === body.item?.id);
    const item = cleanSnippet({ ...body.item, id: prev?.id, src: prev?.src || body.item?.src }, who, prev);
    if (!item.q) bad("Enter the question");
    if (!item.a) bad("Enter the answer");
    if (prev) items = items.map((s) => (s.id === prev.id ? item : s));
    else {
      if (items.length >= 300) bad("Up to 300 snippets. Merge or delete some first.");
      items.push(item);
    }
    saved = item;
    await logChange(
      env,
      who,
      prev
        ? prev.enabled !== item.enabled
          ? `${item.enabled ? "Turned on" : "Turned off"} snippet "${item.q}"`
          : `Edited snippet "${item.q}"`
        : `Added snippet "${item.q}"`
    );
  } else if (body.op === "delete") {
    const prev = items.find((s) => s.id === body.id);
    if (!prev) bad("Snippet not found");
    items = items.filter((s) => s.id !== body.id);
    await logChange(env, who, `Deleted snippet "${prev.q}"`);
  } else if (body.op === "enable") {
    // Bật / tắt nhiều snippet một lần: ghi KV một lần, một dòng trong Change log
    const ids = new Set((Array.isArray(body.ids) ? body.ids : []).filter((x) => typeof x === "string"));
    const on = body.enabled === true;
    if (!ids.size) bad("Select at least one snippet");
    if (!items.some((s) => ids.has(s.id))) bad("Snippet not found. Reload the page.");
    const hit = items.filter((s) => ids.has(s.id) && s.enabled !== on);
    const now = Date.now();
    for (const s of hit) Object.assign(s, { enabled: on, upd: now, by: clip(who, 40) || s.by });
    changed = hit.map((s) => s.id);
    if (hit.length)
      await logChange(
        env,
        who,
        hit.length === 1 ? `${on ? "Turned on" : "Turned off"} snippet "${hit[0].q}"` : `${on ? "Turned on" : "Turned off"} ${hit.length} snippets`
      );
  } else if (body.op === "import") {
    const added = parseFaq(body.text || "", "import", who);
    if (!added.length) bad("No question and answer pairs found. Write each pair as Q: … then A: …, with a blank line between pairs.");
    if (items.length + added.length > 300) bad(`Up to 300 snippets (you have ${items.length}).`);
    items.push(...added);
    await logChange(env, who, `Imported ${added.length} snippets`);
  } else bad("Unknown action");
  const size = items.reduce((n, s) => n + s.q.length + s.a.length, 0);
  if (size > 150000) bad("Snippets are too long in total. Shorten or delete some first.");
  await putJSON(env, "cfg:snippets", items);
  const fixIds = [].concat(body.fixLog?.ids || [], body.fixLog?.id || []).filter((x) => typeof x === "string");
  if (saved && fixIds.length) await apiLogUpdate(env, { month: body.fixLog.month, ids: fixIds, st: "fixed" }).catch(() => {});
  return { snippets: items, saved, changed };
}
