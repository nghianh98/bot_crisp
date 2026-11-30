// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// Gọi API Crisp: gửi tin, đọc hội thoại, gắn segment, kiểm tra chữ ký webhook.
import { FEEDBACK_ID, cfg } from "./config.js";
import { sleep } from "./util.js";

// Crisp ký chuỗi "[timestamp;body]" bằng HMAC-SHA256 với secret của hook.
// Kiểm trên đúng chuỗi body Crisp gửi tới (raw) trước; nếu không khớp thì thử JSON.stringify(body) như code cũ.
// (Đọc JSON rồi stringify lại có thể lệch với bản Crisp ký, vd khi tin có dấu tiếng Việt hay emoji được escape.)
export async function verifySignature(secret, raw, body, timestamp, signature) {
  if (!secret || !timestamp || !signature) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const given = String(signature).trim().toLowerCase();
  for (const text of new Set([raw, JSON.stringify(body)])) {
    if (typeof text !== "string") continue;
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`[${timestamp};${text}]`));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex.length !== given.length) continue;
    let diff = 0;
    for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ given.charCodeAt(i);
    if (diff === 0) return true;
  }
  return false;
}

// Timestamp Crisp ký kèm webhook có còn mới không (mặc định trong 10 phút). Crisp gửi mili giây; số nhỏ thì coi là giây.
// Không đọc được số → cho qua (chữ ký đã đúng), để một thay đổi định dạng phía Crisp không làm bot im hẳn.
export function freshTimestamp(timestamp, now = Date.now(), maxAgeMs = 10 * 60000) {
  let t = Number(timestamp);
  if (!Number.isFinite(t) || t <= 0) return true;
  if (t < 1e12) t *= 1000;
  return Math.abs(now - t) <= maxAgeMs;
}

export const isBotMessage = (env, x) => x.from === "operator" && (x.user?.nickname === cfg(env, "BOT_NAME") || String(x.content?.id || "").startsWith("tb-"));

// Một tin do NGƯỜI trong team gửi cho khách: không phải bot, không phải tin tự động của Crisp, không phải ghi chú riêng hay sự kiện
export const isTeamReply = (env, x) => x.from === "operator" && x.type !== "note" && x.type !== "event" && !x.automated && !isBotMessage(env, x);

export async function crisp(env, method, path, body) {
  const auth = btoa(`${env.CRISP_IDENTIFIER}:${env.CRISP_KEY}`);
  const res = await fetch(`${cfg(env, "CRISP_API_BASE")}/v1${path}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, "X-Crisp-Tier": "plugin", "Content-Type": "application/json", "User-Agent": "SupportBot/2.0" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error)
    throw Object.assign(new Error(`Crisp ${method} ${path} → ${res.status} ${data.reason || ""}`), { status: res.status, reason: data.reason || "" });
  return data.data;
}

/* Mọi tin nhắn của hội thoại (kể cả ghi chú riêng của team), cũ → mới.
   Crisp chỉ trả về loạt tin mới nhất mỗi lần gọi; lấy thêm các loạt cũ hơn bằng timestamp_before, tối đa maxPages loạt.
   Loạt cũ lấy hỏng thì dùng phần đã có (bot vẫn trả lời được). */
export async function getMessages(env, websiteId, sessionId, maxPages = Number(cfg(env, "MESSAGE_PAGES"))) {
  const path = `/website/${websiteId}/conversation/${sessionId}/messages`;
  const id = (x) => x.fingerprint ?? `${x.timestamp}:${x.from}:${x.type}`;
  let all = (await crisp(env, "GET", path)) || [];
  const seen = new Set(all.map(id));
  for (let page = 1; page < maxPages && all.length; page++) {
    const oldest = all.reduce((t, x) => Math.min(t, x.timestamp || Infinity), Infinity);
    if (!Number.isFinite(oldest)) break;
    let older;
    try {
      older = (await crisp(env, "GET", `${path}?timestamp_before=${oldest}`)) || [];
    } catch (e) {
      console.warn("[crisp] Không lấy được tin cũ hơn:", e?.message || e);
      break;
    }
    const fresh = older.filter((x) => !seen.has(id(x)));
    if (!fresh.length) break;
    for (const x of fresh) seen.add(id(x));
    all = [...fresh, ...all];
  }
  return all.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
}

export function botUser(env) {
  const user = { type: "participant", nickname: cfg(env, "BOT_NAME") };
  if (cfg(env, "BOT_AVATAR")) user.avatar = cfg(env, "BOT_AVATAR");
  return user;
}

export function sendMessage(env, websiteId, sessionId, content) {
  return crisp(env, "POST", `/website/${websiteId}/conversation/${sessionId}/message`, {
    type: "text",
    from: "operator",
    origin: "chat",
    content,
    automated: true,
    user: botUser(env),
  });
}

// Private note: chỉ team thấy trong inbox Crisp, khách không thấy
export function sendNote(env, websiteId, sessionId, content) {
  return crisp(env, "POST", `/website/${websiteId}/conversation/${sessionId}/message`, {
    type: "note",
    from: "operator",
    origin: "chat",
    content,
    automated: true,
    user: botUser(env),
  });
}

export function sendFeedbackPicker(env, websiteId, sessionId) {
  const fu = env.__fu;
  return crisp(env, "POST", `/website/${websiteId}/conversation/${sessionId}/message`, {
    type: "picker",
    from: "operator",
    origin: "chat",
    automated: true,
    user: botUser(env),
    content: {
      id: FEEDBACK_ID,
      text: fu.feedbackText,
      choices: [
        { value: "yes", label: fu.yesLabel, selected: false },
        { value: "no", label: fu.noLabel, selected: false },
      ],
    },
  });
}

/* Crisp nhận tin gửi qua API rồi mới xử lý sau, nên hai tin bot gửi sát nhau có thể tới khách sai thứ tự: nút
   "Did that answer your question?" hiện TRƯỚC câu trả lời. Trước khi gửi tin sau, chờ tin trước (theo fingerprint Crisp trả về khi gửi)
   đã nằm trong hội thoại: nghỉ ORDER_WAIT_MS rồi hỏi Crisp, tối đa `tries` lần. Không có fingerprint, hay Crisp báo lỗi khác: thôi chờ. */
export async function waitForMessage(env, websiteId, sessionId, fingerprint, tries = 4) {
  if (!fingerprint) return false;
  const gap = Math.max(0, Number(cfg(env, "ORDER_WAIT_MS")) || 0);
  for (let i = 0; i < tries; i++) {
    await sleep(gap);
    try {
      await crisp(env, "GET", `/website/${websiteId}/conversation/${sessionId}/message/${fingerprint}`);
      return true;
    } catch (e) {
      if (e?.status !== 404) return false;
    }
  }
  return false;
}

export async function compose(env, websiteId, sessionId, on) {
  try {
    await crisp(env, "PATCH", `/website/${websiteId}/conversation/${sessionId}/compose`, { type: on ? "start" : "stop", from: "operator", automated: true });
  } catch {}
}

// Thông tin app đã gửi vào Crisp cho hội thoại này (session data: tài khoản, gói đang dùng…) + tên khách.
// Không gửi email và mấy thứ giống khoá bí mật cho AI: bot không cần, đỡ lộ dữ liệu khách (team vẫn thấy trong Crisp).
const SKIP_KEY = /token|secret|password|api.?key|signature|hmac/i;
const IS_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function cleanCustomer(data, extra = {}) {
  const out = {};
  const seen = new Set();
  for (const [k, v] of Object.entries({ ...extra, ...(data && typeof data === "object" ? data : {}) })) {
    if (Object.keys(out).length >= 15) break;
    if (SKIP_KEY.test(k) || v == null || typeof v === "object") continue;
    const s = String(v).replace(/\s+/g, " ").trim().slice(0, 120);
    if (!s || IS_EMAIL.test(s) || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out[String(k).trim().slice(0, 40)] = s;
  }
  return out;
}

export async function getCustomer(env, websiteId, sessionId) {
  try {
    const meta = await crisp(env, "GET", `/website/${websiteId}/conversation/${sessionId}/meta`);
    const nick = String(meta?.nickname || "").trim();
    return cleanCustomer(meta?.data, nick && !/^visitor\d*$/i.test(nick) ? { name: nick } : {});
  } catch (e) {
    console.warn("[crisp] Không đọc được thông tin khách:", e?.message || e);
    return {};
  }
}

/* Khóa của merchant để mỗi merchant chỉ bị xin review một lần dù mở nhiều chat: domain/tên store app gửi vào Crisp (trường có
   "shop", "store" hoặc "domain" trong tên), không có thì email. → null khi không biết. */
export function merchantKey(meta) {
  const d = meta?.data && typeof meta.data === "object" ? meta.data : {};
  const k = Object.keys(d).find((x) => /shop|store|domain/i.test(x) && typeof d[x] === "string" && d[x].trim());
  const v = (k && d[k]) || meta?.email;
  return v ? String(v).trim().toLowerCase().slice(0, 120) : null;
}

export async function getMerchantKey(env, websiteId, sessionId) {
  try {
    return merchantKey(await crisp(env, "GET", `/website/${websiteId}/conversation/${sessionId}/meta`));
  } catch (e) {
    console.warn("[crisp] Không đọc được thông tin merchant:", e?.message || e);
    return null;
  }
}

export async function getSegments(env, websiteId, sessionId) {
  const meta = await crisp(env, "GET", `/website/${websiteId}/conversation/${sessionId}/meta`);
  return meta?.segments || [];
}

export async function updateSegments(env, websiteId, sessionId, { add = [], remove = [], current }) {
  const segments = current || (await getSegments(env, websiteId, sessionId));
  const next = [...new Set([...segments.filter((s) => !remove.includes(s)), ...add])];
  if (next.length === segments.length && next.every((s) => segments.includes(s))) return;
  await crisp(env, "PATCH", `/website/${websiteId}/conversation/${sessionId}/meta`, { segments: next });
}

export async function operatorsOnline(env, websiteId) {
  try {
    const a = await crisp(env, "GET", `/website/${websiteId}/availability/status`);
    return a?.status === "online";
  } catch (e) {
    console.warn("[crisp] Không đọc được availability:", e.message);
    return false;
  }
}
