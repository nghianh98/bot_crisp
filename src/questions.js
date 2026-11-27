// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/* Xuất câu hỏi của khách ra bảng tính (trang Conversations → Export questions).

   Nguồn là lịch sử hội thoại trên Crisp, không phải nhật ký của bot: nhật ký chỉ có các câu bot đã trả lời (tối đa LOG_MAX câu
   mỗi tháng), còn Crisp có mọi hội thoại ở mọi kênh, kể cả những chat team tự trả lời.

   Mỗi lần gọi chỉ đọc một phần: tối đa BUDGET request tới Crisp, để nằm trong giới hạn subrequest của Worker và không ngốn
   hạn mức request mỗi ngày của plugin (thứ bot cũng dùng để trả lời khách). Trang admin gọi lặp lại với cursor nhận được,
   gom các dòng rồi tự tạo file CSV (admin-ui/src/lib/questions.js).

   Một hội thoại trên Crisp sống rất lâu (cùng một khách quay lại nhiều lần), nên mỗi dòng là một LẦN LIÊN HỆ: bắt đầu ở tin đầu
   tiên của khách sau khi hội thoại được Resolve, hoặc sau một quãng im lặng dài. Câu hỏi = loạt tin đầu của khách trước khi
   có ai trả lời; các tin sau của khách trong lần đó là phần hỏi thêm.
   Không xuất tên, email, số điện thoại của khách. Nội dung tin nhắn giữ nguyên như khách viết, trừ hai chỗ dọn dẹp:
   email thì bỏ phần chữ ký, điều khoản và thư cũ trích lại (emailBody); mã collaborator khách gửi thì che đi (hideCodes).
   Chat test của team bỏ qua theo danh sách team lưu trong hộp thoại xuất (skipList). */
import { FEEDBACK_ID, cfg } from "./config.js";
import { crisp, isBotMessage, isTeamReply } from "./crisp.js";
import { knownWebsite, logChange } from "./stats.js";
import { tagOfSegment } from "./tags.js";
import { UserError, bad, clip } from "./util.js";

export const QUESTION_PERIODS = [7, 30, 90, 180, 365]; // số ngày gần đây chọn được
const DAY = 86400000;
const PER_PAGE = 20; // hội thoại mỗi trang danh sách của Crisp
export const BUDGET = 36; // request tới Crisp mỗi lần gọi (một hội thoại có thể dùng thêm tối đa MSG_PAGES - 1 request nữa)
const MAX_CHATS = 3000; // hội thoại tối đa mỗi lần xuất
const MSG_PAGES = 3; // số loạt tin đọc tối đa cho một hội thoại
const QUIET_MS = 12 * 3600000; // im lặng lâu hơn thế này rồi khách nhắn lại → tính là một lần liên hệ mới

/* Danh sách "chat không đưa vào file" team lưu (mỗi dòng một mục) → { sessions, emails, domains }.
   Một dòng có thể là link hội thoại trên Crisp hoặc session id, một địa chỉ email, hoặc @tên-miền. Dòng khác thì bỏ qua. */
export function skipList(text) {
  const out = { sessions: new Set(), emails: new Set(), domains: new Set() };
  for (const line of String(text || "").split(/[\n,;]+/)) {
    const l = line.trim().toLowerCase();
    const session = l.match(/session_[0-9a-f-]{8,}/)?.[0];
    if (session) out.sessions.add(session);
    else if (/^@[\w.-]+\.[a-z]{2,}$/.test(l)) out.domains.add(l);
    else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l)) out.emails.add(l);
  }
  return out;
}

export function isSkipped(skip, chat) {
  if (skip.sessions.has(String(chat.session_id || "").toLowerCase())) return true;
  const email = String(chat.meta?.email || "")
    .trim()
    .toLowerCase();
  return !!email && (skip.emails.has(email) || skip.domains.has(email.slice(email.lastIndexOf("@"))));
}

// Dòng mở đầu phần không phải nội dung của một email: dấu ngăn chữ ký, lời chào cuối thư kèm tên, điều khoản bảo mật, thư cũ trích lại
const EMAIL_CUT = [
  /^--\s*$/,
  /^[-_]{5,}\s*$/,
  /^-{2,}\s*(original message|forwarded message)/i,
  /^(on|le|el|il giorno|am|op)\b.{5,200}\b(wrote|écrit|escribió|ha scritto|schrieb|schreef)\s*:?\s*$/i,
  /^from:\s.+/i,
  /^(sent from my|inviato da|enviado desde|envoyé de)\b/i,
  /^(yours\s+(sincerely|faithfully|truly)|(best|kind|warm)\s+regards|best wishes|regards|sincerely|cordiali saluti|distinti saluti|saludos|cordialement|mit freundlichen gr(ü|ue)(ß|ss)en)\b[\s,.!]*.{0,80}$/i,
  /^(this e-?mail|this message)\b.{0,120}\b(confidential|intended)/i,
  /^(confidentiality notice|disclaimer)\b/i,
];

/** Nội dung khách viết trong một email: cắt từ chữ ký / điều khoản / thư cũ trở đi, bỏ các dòng trích lại (">"). Không bao giờ trả về rỗng. */
export function emailBody(text) {
  const kept = [];
  for (const line of String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")) {
    const l = line.trim();
    if (kept.length && EMAIL_CUT.some((re) => re.test(l))) break; // dòng đầu tiên luôn được giữ
    if (!l.startsWith(">")) kept.push(line);
  }
  return kept.join("\n").trim() || String(text || "").trim();
}

/** Mã collaborator (4 số) khách gửi kèm chữ "collab code" / "collaborator code": che đi, file xuất không cần nó */
export const hideCodes = (text) => String(text || "").replace(/(collab\w*\s+(?:request\s+)?code\b[^\d\n]{0,25})\d{4}\b/gi, "$1••••");

// Chữ của một tin khách gửi. "" = không phải thứ khách hỏi (bấm nút đánh giá của bot, loại tin không có chữ)
function customerText(x) {
  if (x.type === "text" && typeof x.content === "string") return hideCodes(x.origin === "email" ? emailBody(x.content) : x.content);
  if (x.type === "file") return `[file: ${x.content?.name || "attachment"}]`;
  if (x.type === "audio") return "[voice message]";
  if (x.type === "picker" && x.content?.id !== FEEDBACK_ID) return x.content?.choices?.find((c) => c.selected)?.label || "";
  return "";
}

/** Tin nhắn của một hội thoại → các lần liên hệ bắt đầu trong khoảng [from, to]: [{ t, sid, q, more, origin, by, resolved, topic, segments, country }] */
export function contactRows(env, chat, messages, from, to) {
  const sorted = [...(messages || [])].filter((x) => x && x.type !== "note" && x.timestamp).sort((a, b) => a.timestamp - b.timestamp);
  const found = [];
  let cur = null; // lần liên hệ đang diễn ra
  let last = 0; // thời điểm của tin trước đó
  for (const x of sorted) {
    if (x.type === "event") {
      if (x.content?.namespace === "state:resolved") {
        if (cur) cur.resolved = true;
        cur = null; // Resolve: tin kế tiếp của khách mở một lần liên hệ mới
      }
      continue;
    }
    if (last && x.timestamp - last > QUIET_MS) cur = null;
    last = x.timestamp;
    if (x.from === "user") {
      const text = clip(customerText(x), 2000, true);
      if (!text) continue;
      if (!cur) {
        if (x.timestamp < from || x.timestamp > to) continue; // lần liên hệ bắt đầu ngoài khoảng đang xuất
        cur = {
          t: x.timestamp,
          origin: x.origin || chat.meta?.origin || "",
          q: [text],
          more: [],
          waiting: true,
          sameTurn: false,
          bot: false,
          team: false,
          resolved: false,
        };
        found.push(cur);
      } else if (cur.waiting)
        cur.q.push(text); // chưa ai trả lời: vẫn là câu hỏi mở đầu
      else if (cur.sameTurn) cur.more[cur.more.length - 1] += `\n${text}`;
      else {
        cur.more.push(text);
        cur.sameTurn = true;
      }
    } else if (x.from === "operator" && cur) {
      if (isBotMessage(env, x)) cur.bot = true;
      else if (isTeamReply(env, x)) cur.team = true;
      else continue; // tin tự động của Crisp: không tính là có ai trả lời
      cur.waiting = false;
      cur.sameTurn = false;
    }
  }
  if (cur && chat.state === "resolved") cur.resolved = true; // lần liên hệ cuối: theo trạng thái hiện tại của hội thoại
  const segments = (Array.isArray(chat.meta?.segments) ? chat.meta.segments : []).filter((s) => typeof s === "string");
  const status = Object.values(env.__tags.segments); // segment trạng thái của bot (bot-paused, bot-handoff…): không phải chủ đề
  const topics = segments.map((s) => tagOfSegment(env, s)).filter(Boolean);
  const label = (key) => env.__tags.items.find((t) => t.key === key)?.label || key;
  const shared = {
    sid: chat.session_id,
    topic: [...new Set(topics.map(label))].join(", "),
    segments: segments.filter((s) => !status.includes(s) && !tagOfSegment(env, s)).join(", "),
    country: clip(chat.meta?.device?.geolocation?.country, 40),
  };
  return found.map((c) => ({
    t: c.t,
    q: c.q.join("\n"),
    more: c.more.slice(0, 12).map((m) => clip(m, 1500, true)),
    origin: clip(c.origin, 60),
    by: c.bot && c.team ? "both" : c.bot ? "bot" : c.team ? "team" : "none",
    resolved: c.resolved,
    ...shared,
  }));
}

// Lỗi của Crisp → câu nói rõ phải làm gì
function crispProblem(e) {
  if (e?.status === 403) {
    return new UserError(
      `Crisp didn't let the bot list the conversations (403 ${e.reason || "not allowed"}). ` +
        `The plugin's production token needs the scope website:conversation:sessions (read): add it in Crisp Marketplace → your plugin → Tokens, then try again.`
    );
  }
  if (e?.status === 429 || e?.status === 420) {
    return new UserError(
      "Crisp says the plugin has used up its requests for today, so the export stopped. " +
        "Until the quota resets the bot may not be able to reply to customers either. " +
        "Try a shorter period tomorrow, or ask Crisp to raise the plugin's daily quota in the Marketplace."
    );
  }
  return new UserError(`Crisp didn't answer, so the export stopped: ${e?.message || e}`);
}

const idOf = (x) => x.fingerprint ?? `${x.timestamp}:${x.from}:${x.type}`;

/* Một phần của lần xuất. body: { days } ở lần gọi đầu, rồi { range, cursor } của lần trước.
   → { rows, website, range: { from, to }, cursor (null = xong), scanned (số hội thoại đã đọc), skipped (số chat test đã bỏ qua), truncated } */
export async function exportQuestions(env, body, who) {
  const now = Date.now();
  const first = !body.range;
  let from, to;
  if (first) {
    if (!QUESTION_PERIODS.includes(Number(body.days))) bad("Choose a period");
    to = now;
    from = now - Number(body.days) * DAY;
  } else {
    from = Number(body.range.from);
    to = Number(body.range.to);
    if (!(from > 0 && to > from && to <= now + DAY && to - from <= 366 * DAY)) bad("That period isn't valid. Start the export again.");
  }
  const w = await knownWebsite(env);
  if (!w) bad("The bot hasn't received a customer message yet, so it doesn't know which Crisp website to read. Try again after the first chat.");
  const int = (v, min) => Math.max(min, Math.floor(Number(v) || 0));
  let page = int(body.cursor?.page, 1);
  let i = int(body.cursor?.i, 0);
  let n = int(body.cursor?.n, 0);
  let k = int(body.cursor?.k, 0); // số hội thoại bỏ qua vì nằm trong danh sách chat test
  const skip = skipList(cfg(env, "EXPORT_SKIP"));
  if (first) await logChange(env, who, `Exported customer questions from Crisp (last ${Number(body.days)} days)`);

  const rows = [];
  let used = 0;
  let done = false;
  let truncated = false;
  const get = (path) => {
    used++;
    return crisp(env, "GET", path);
  };
  const since = encodeURIComponent(new Date(from).toISOString());
  while (!done && used < BUDGET) {
    // Hội thoại có cập nhật từ `from` tới nay, xếp theo ngày tạo: thứ tự không đổi khi có tin mới trong lúc đang xuất
    const list = await get(`/website/${w}/conversations/${page}?per_page=${PER_PAGE}&order_date_created=1&filter_date_start=${since}`).catch((e) => {
      if (e?.status === 416) return []; // trang nằm sau trang cuối (số hội thoại chia hết cho PER_PAGE): hết danh sách
      throw crispProblem(e);
    });
    const chats = Array.isArray(list) ? list : [];
    for (; i < chats.length && used < BUDGET; i++) {
      if (n >= MAX_CHATS) {
        done = truncated = true;
        break;
      }
      const chat = chats[i];
      if (!chat?.session_id) continue;
      if (isSkipped(skip, chat)) {
        k++; // chat test của team: không đọc tin nhắn, không tốn request
        continue;
      }
      n++;
      const path = `/website/${w}/conversation/${chat.session_id}/messages`;
      let msgs;
      try {
        msgs = (await get(path)) || [];
        // Hội thoại có từ trước khoảng đang xuất: đọc lùi thêm cho tới khi chạm mốc `from`
        for (let p = 1; p < MSG_PAGES && msgs.length && !(chat.created_at >= from); p++) {
          const oldest = msgs.reduce((t, x) => Math.min(t, x.timestamp || Infinity), Infinity);
          if (!(oldest > from)) break;
          const seen = new Set(msgs.map(idOf));
          const older = ((await get(`${path}?timestamp_before=${oldest}`)) || []).filter((x) => !seen.has(idOf(x)));
          if (!older.length) break;
          msgs = [...older, ...msgs];
        }
      } catch (e) {
        if (e?.status === 404) continue; // hội thoại vừa bị xoá trên Crisp
        throw crispProblem(e);
      }
      rows.push(...contactRows(env, chat, msgs, from, to));
    }
    if (done || i < chats.length) break; // i < chats.length: hết lượt request của lần gọi này, lần sau làm tiếp từ hội thoại thứ i
    if (chats.length < PER_PAGE)
      done = true; // trang cuối
    else {
      page++;
      i = 0;
    }
  }
  return { rows, website: w, range: { from, to }, cursor: done ? null : { page, i, n, k }, scanned: n, skipped: k, truncated };
}
