// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// API trang quản trị: Knowledge (help center, trang web thêm, lịch sync).
import { cfg } from "../../config.js";
import {
  SYNC,
  SYNC_DAYS,
  autoSyncOf,
  helpOrigin,
  newSyncJob,
  normWebUrl,
  pageKey,
  rebuildKnowledge,
  rescheduleSync,
  stepSync,
  storePage,
} from "../../knowledge.js";
import { logChange } from "../../stats.js";
import { bad, getJSON, putJSON } from "../../util.js";

const syncView = (st) => ({
  last: st?.last || null,
  next: st?.next || null,
  running: st?.job ? { done: st.job.i, total: st.job.urls.length, by: st.job.by, touched: st.job.touched } : null,
  error: st?.error || null,
});

export const kbView = (env, meta, kbCfg, st) => ({
  helpUrl: cfg(env, "HELP_CENTER_URL"),
  pages: meta.pages || 0,
  total: meta.total ?? meta.urls ?? 0,
  builtAt: meta.builtAt || null,
  articles: meta.articles || [],
  web: kbCfg.web || [],
  autoSync: autoSyncOf(kbCfg),
  sync: syncView(st),
});

const SYNC_LABELS = { off: "off", daily: "every day", weekly: "every week" };

export async function apiKb(env, body, who) {
  const kbCfg = (await getJSON(env, "cfg:kb")) || {};
  kbCfg.excluded = Array.isArray(kbCfg.excluded) ? kbCfg.excluded : [];
  kbCfg.web = Array.isArray(kbCfg.web) ? kbCfg.web : [];
  const meta = (await getJSON(env, "kb:meta")) || {};
  const find = (id) => (meta.articles || []).find((a) => a.id === id) || bad("Article not found. Reload the page.");

  // Sync all sources: the admin page calls syncStart once, then syncStep until it's done.
  // If the page is closed halfway, the cron finishes the job within a few minutes.
  if (body.op === "syncStart" || body.op === "syncStep") {
    const st = (await getJSON(env, SYNC)) || {};
    if (!st.job) {
      if (body.op === "syncStep") return { kb: kbView(env, meta, kbCfg, st) };
      try {
        st.job = await newSyncJob(env, kbCfg, who);
      } catch (e) {
        bad(`Couldn't start the sync: ${e.message}`);
      }
    }
    const finished = await stepSync(env, st, kbCfg);
    if (finished && st.last.by) {
      const l = st.last;
      await logChange(env, who, `Synced all sources: ${l.pages} pages, ${l.updated} updated${l.failedCount ? `, ${l.failedCount} couldn't be read` : ""}`);
    }
    const fresh = finished ? (await getJSON(env, "kb:meta")) || meta : meta;
    return { kb: kbView(env, fresh, kbCfg, st) };
  }
  if (body.op === "rereadImages") {
    // Ảnh đổi nội dung mà giữ nguyên link: đổi mã để lần sync tới AI đọc lại mọi ảnh
    kbCfg.imgRev = (Number(kbCfg.imgRev) || 0) + 1;
    await putJSON(env, "cfg:kb", kbCfg);
    await logChange(env, who, "Asked the bot to read the help center images again");
    return { kb: kbView(env, meta, kbCfg, await getJSON(env, SYNC)) };
  }
  if (body.op === "autoSync") {
    if (!Object.hasOwn(SYNC_DAYS, body.value)) bad("Choose off, every day or every week");
    kbCfg.autoSync = body.value;
    await putJSON(env, "cfg:kb", kbCfg);
    const st = await rescheduleSync(env, body.value);
    await logChange(env, who, `Set automatic sync to ${SYNC_LABELS[body.value]}`);
    return { kb: kbView(env, meta, kbCfg, st) };
  }

  switch (body.op) {
    case "view": {
      const a = find(body.id);
      const v = (await env.KB.get(`page:${a.id}`)) || "";
      return { text: v.replace(/^<article[^>]*>\n?/, "").replace(/\n?<\/article>$/, "") };
    }
    case "exclude": {
      const a = find(body.id);
      const set = new Set(kbCfg.excluded);
      if (body.excluded) set.add(a.id);
      else set.delete(a.id);
      kbCfg.excluded = [...set];
      await putJSON(env, "cfg:kb", kbCfg);
      await logChange(env, who, `${body.excluded ? "Turned off" : "Turned on"} article "${a.title}"`);
      break;
    }
    case "sync": {
      const a = find(body.id);
      const page = await storePage(env, a.url).catch((e) => bad(`Couldn't load the page: ${e.message}`));
      if (!page.body) bad("The page has no readable text");
      await logChange(env, who, `Synced article "${page.title}"`);
      break;
    }
    case "addWeb": {
      const u = normWebUrl(body.url);
      if (!u) bad("Invalid link. It must start with https://");
      if (new URL(u).origin === helpOrigin(env))
        bad("Help center articles are already loaded (see the Help center tab). Add pages from other sites here, like your pricing page.");
      if (kbCfg.web.includes(u)) bad("This page is already in the list");
      if (kbCfg.web.length >= 20) bad("Up to 20 website pages");
      const page = await storePage(env, u).catch((e) => bad(`Couldn't load the page: ${e.message}`));
      if (!page.body) bad("Couldn't read any text on this page");
      kbCfg.web.push(u);
      await putJSON(env, "cfg:kb", kbCfg);
      await logChange(env, who, `Added website page ${u}`);
      break;
    }
    case "removeWeb": {
      const a = find(body.id);
      if (a.src !== "web") bad("Only website pages can be removed");
      kbCfg.web = kbCfg.web.filter((u) => pageKey(env, u) !== `page:${a.id}`);
      kbCfg.excluded = kbCfg.excluded.filter((x) => x !== a.id);
      await env.KB.delete(`page:${a.id}`);
      await putJSON(env, "cfg:kb", kbCfg);
      await logChange(env, who, `Removed website page ${a.url}`);
      break;
    }
    default:
      bad("Unknown action");
  }
  const next = await rebuildKnowledge(env, { kbCfg });
  return { kb: kbView(env, next, kbCfg, await getJSON(env, SYNC)) };
}
