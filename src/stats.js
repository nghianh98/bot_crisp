// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// Thống kê theo tháng, nhật ký câu trả lời của bot, nhật ký thay đổi trên trang /admin.
import { LOG_MAX, QUEUE } from "./config.js";
import { localNow } from "./time.js";
import { loadDoc, updateDoc } from "./store.js";
import { clip, getJSON, putJSON } from "./util.js";

export const emptyMonth = () => ({
  conv: {}, // khách (hội thoại) → ngày
  cls: {}, // phân loại khi Resolve
  cat: {}, // chủ đề bot gắn
  botConv: {}, // hội thoại bot tham gia → "bot" | "handoff"
  fb: {}, // khách bấm 👍 "up" / 👎 "down"
  out: {}, // kết thúc: "confirmed" (khách bấm 👍) | "assumed" (khách im lặng sau câu trả lời) | "abandoned" (khách bỏ đi khi bot hỏi thông tin)
  human: {}, // hội thoại có NGƯỜI trong team trả lời trong tháng (không tính bot, tin tự động, ghi chú riêng) → ngày đầu tiên
  bot: { answers: 0, askInfo: 0, handoffs: 0, gaps: 0, urgent: 0, nudges: 0 },
  days: {},
});

export function normMonth(x) {
  const s = Object.assign(emptyMonth(), x && typeof x === "object" ? x : {});
  s.bot = { ...emptyMonth().bot, ...(x?.bot || {}) };
  for (const k of ["conv", "cls", "cat", "botConv", "fb", "out", "human", "days"]) if (!s[k] || typeof s[k] !== "object") s[k] = {};
  return s;
}

// Mỗi tháng 1 tài liệu (store.js); chỉ ghi khi có thay đổi. mutate(s, day) trả về false = không đổi gì.
// mutate có thể được gọi lại khi hội thoại khác vừa ghi số liệu: chỉ được sửa s, không làm việc gì khác trong đó.
export async function recordStats(env, mutate) {
  if (!env.KB) return;
  try {
    const { month, day } = localNow(env);
    await updateDoc(env, `stats:${month}`, (cur) => {
      const s = normMonth(cur);
      // Tháng mới bắt đầu: mọi hội thoại của tháng đều được ghi "có người trả lời" ngay lúc xảy ra (recordHuman), không cần đếm lại (hb)
      if (cur == null) s.hb = 1;
      return mutate(s, day) === false ? undefined : s;
    });
  } catch (e) {
    console.warn("[stats] Lỗi:", e?.message || e);
  }
}

/* Một người trong team vừa trả lời trong hội thoại này (bot.js → onOperatorMessage). Ghi một lần mỗi hội thoại mỗi tháng.
   Report dùng nó để tách: bot tự xử lý trọn vẹn / có người can thiệp / chỉ team trả lời (admin/api.js → apiAnalytics).
   Các tháng có số liệu từ trước khi có phần này (chưa có cờ hb) được đếm lại từ Crisp: admin/api.js → apiAnalyticsPeople. */
export const recordHuman = (env, sessionId) =>
  recordStats(env, (s, day) => {
    if (s.human[sessionId]) return false;
    s.human[sessionId] = day;
    return true;
  });

const prevMonth = (month) => {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};

/* Website ID của Crisp mà bot đang phục vụ. Bot chỉ biết nó qua webhook, nên lấy ở những chỗ đã ghi lại:
   số liệu tháng (s.w, ghi khi khách nhắn), rồi nhật ký câu trả lời, rồi hàng đợi nhắc khách. → null khi bot chưa nhận tin nào. */
export async function knownWebsite(env) {
  const { month } = localNow(env);
  for (const m of [month, prevMonth(month)]) {
    const w = (await loadDoc(env, `stats:${m}`))?.w || asLog(await loadDoc(env, `log:${m}`)).items.findLast((x) => x.w)?.w;
    if (w) return w;
  }
  return Object.values((await loadDoc(env, QUEUE)) || {}).find((e) => e?.w)?.w || null;
}

// Nhật ký câu trả lời của bot theo tháng: {items:[...], legacy:true khi đã gộp gaps:YYYY-MM cũ}
export const asLog = (raw) => (Array.isArray(raw) ? { items: raw } : raw && Array.isArray(raw.items) ? raw : { items: [] });

export async function readLog(env, month, migrate = true) {
  const key = `log:${month}`;
  let log = asLog(await loadDoc(env, key));
  if (migrate && !log.legacy && env.KB) {
    const gaps = await getJSON(env, `gaps:${month}`, []); // báo cáo cũ: chỉ có trong KV
    if (Array.isArray(gaps) && gaps.length) {
      const old = gaps.map((g, i) => ({
        id: `g${i}${(Date.parse(g.at) || 0).toString(36)}`,
        t: Date.parse(g.at) || 0,
        q: clip(g.q, 300, true),
        gap: true,
        legacy: true,
      }));
      await updateDoc(env, key, (raw) => {
        log = asLog(raw);
        if (log.legacy) return undefined; // nơi khác vừa gộp xong
        log.items = [...old, ...log.items].sort((a, b) => a.t - b.t).slice(-LOG_MAX);
        log.legacy = true;
        return log;
      });
    }
  }
  return log;
}

/* Các câu hỏi "thiếu kiến thức" của hội thoại này còn mở ở trang Suggestions (trong tháng này), cũ → mới: [{ id, q }].
   bot.js đưa danh sách này cho AI để nó xét tin mới của khách là nói tiếp một vấn đề đã ghi (vd khách gửi thông tin bot
   vừa hỏi) hay là vấn đề khác: mỗi vấn đề chỉ có một mục ở Suggestions, hai vấn đề khác nhau thì có hai mục. */
export async function openGaps(env, sessionId, max = 5) {
  if (!env.KB) return [];
  try {
    return asLog(await loadDoc(env, `log:${localNow(env).month}`))
      .items.filter((x) => x.sid === sessionId && x.gap && !x.st && x.q)
      .slice(-max)
      .map((x) => ({ id: x.id, q: x.q }));
  } catch (e) {
    console.warn("[log] Lỗi:", e?.message || e);
    return [];
  }
}

export async function appendLog(env, entry) {
  if (!env.KB) return;
  try {
    await updateDoc(env, `log:${localNow(env).month}`, (raw) => {
      const log = asLog(raw);
      log.items.push(entry);
      log.items = log.items.slice(-LOG_MAX);
      return log;
    });
  } catch (e) {
    console.warn("[log] Lỗi:", e?.message || e);
  }
}

/* Cả cuộc chat này ổn: bot tự lo (không chuyển người, không ai trong team phải vào) và trong các câu trả lời của chat không có
   câu nào khách bực / khẩn cấp, thiếu kiến thức, hay bị bấm "Not helpful". Dùng để quyết định có xin review không (bot.js → reviewAsk). */
export async function chatIsClean(env, sessionId, { answered = false } = {}) {
  const { month } = localNow(env);
  const s = normMonth(await loadDoc(env, `stats:${month}`, {}));
  if (s.botConv[sessionId] !== "bot" || s.human[sessionId]) return false;
  const items = asLog(await loadDoc(env, `log:${month}`)).items.filter((x) => x.sid === sessionId);
  // answered: còn phải có ít nhất một câu bot trả lời từ kiến thức (có nguồn), để khách chỉ chào rồi cảm ơn thì không tính
  if (answered && !items.some((x) => x.act === "answer" && x.src?.length)) return false;
  return items.length > 0 && !items.some((x) => x.urg || x.gap || x.act === "handoff" || x.fb === "down");
}

export async function markLog(env, sessionId, patch) {
  if (!env.KB) return;
  try {
    await updateDoc(env, `log:${localNow(env).month}`, (raw) => {
      const log = asLog(raw);
      const it = log.items.findLast((x) => x.sid === sessionId);
      if (!it) return undefined;
      Object.assign(it, patch);
      return log;
    });
  } catch (e) {
    console.warn("[log] Lỗi:", e?.message || e);
  }
}

/* Trừ các câu trả lời vừa xoá (trang Conversations → Delete, vd hội thoại team tự test) khỏi số liệu của tháng.
   gone = các mục nhật ký vừa xoá; left = Set các hội thoại vẫn còn câu trả lời trong nhật ký tháng đó.
   Từng câu: trừ số câu trả lời, số lần hỏi thêm thông tin, thiếu kiến thức, khách bực, chuyển người (theo ngày và cả tháng).
   Hội thoại không còn câu nào: bỏ hẳn khỏi thống kê (khách, bot tham gia, kết quả, đánh giá, chủ đề). Số không xuống dưới 0. */
export async function forgetReplies(env, month, gone, left) {
  await updateDoc(env, `stats:${month}`, (cur) => {
    const s = normMonth(cur);
    const dec = (o, k) => {
      if (o && o[k] > 0) o[k]--;
    };
    const first = {}; // hội thoại → câu trả lời sớm nhất trong số vừa xoá
    for (const x of gone) {
      if (x.legacy) continue; // mục của báo cáo cũ: không nằm trong số liệu này
      const d = s.days[localNow(env, x.t).day];
      dec(s.bot, "answers");
      dec(d, "answers");
      if (x.act === "ask_info") dec(s.bot, "askInfo");
      if (x.gap) dec(s.bot, "gaps");
      if (x.urg) dec(s.bot, "urgent");
      // Lần chuyển người được đếm ở câu trả lời đầu tiên chuyển (ho = hội thoại đã chuyển từ trước)
      if (x.act === "handoff" && !x.ho) {
        dec(s.bot, "handoffs");
        dec(d, "handoffs");
      }
      if (x.sid && (!first[x.sid] || x.t < first[x.sid].t)) first[x.sid] = x;
    }
    for (const [sid, x] of Object.entries(first)) {
      if (left.has(sid)) continue;
      if (s.botConv[sid]) dec(s.days[localNow(env, x.t).day], "involved");
      for (const k of ["conv", "cls", "cat", "botConv", "fb", "out", "human"]) delete s[k][sid];
    }
    return s;
  });
}

export async function logChange(env, who, what) {
  const arr = await getJSON(env, "cfg:changelog", []);
  arr.push({ t: Date.now(), who: who || "Admin", what: clip(what, 300) });
  await putJSON(env, "cfg:changelog", arr.slice(-200));
}
