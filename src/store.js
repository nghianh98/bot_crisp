// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/* Dữ liệu nhiều hội thoại cùng sửa một lúc: hàng đợi nhắc khách (fu:queue), số liệu tháng (stats:YYYY-MM),
   nhật ký câu trả lời (log:YYYY-MM).

   Vì sao không để trong KV như cài đặt: KV không có "chỉ ghi nếu chưa ai sửa". Hai hội thoại cùng đọc → sửa → ghi lại
   một key thì lần ghi sau đè mất lần ghi trước (mất lịch nhắc, lệch số liệu, mất dòng nhật ký). Vì vậy 3 loại key này
   nằm trong Durable Object Store (store-object.js): mỗi lần ghi kèm số phiên bản đã đọc, lệch thì đọc lại rồi làm lại.

   Thiếu binding STORE (test, hoặc wrangler.jsonc chưa khai) thì dùng KV như cũ.
   File này không import gì của Cloudflare, để bot.js, followup.js, stats.js và test dùng được. */

const stub = (env) => (env.STORE ? env.STORE.get(env.STORE.idFromName("main")) : null);

const parse = (json) => {
  if (json == null) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

const kvGet = async (env, key) => (env.KB ? parse(await env.KB.get(key)) : null);

/** Đọc một tài liệu. Chưa có → fallback. */
export async function loadDoc(env, key, fallback = null) {
  const st = stub(env);
  const v = st ? parse((await st.read(key)).json) : await kvGet(env, key);
  return v ?? fallback;
}

/** Ghi đè cả tài liệu, không kiểm phiên bản. Chỉ dùng khi không dựa trên giá trị cũ (vd xoá số liệu). */
export async function saveDoc(env, key, value) {
  const st = stub(env);
  if (st) return void (await st.write(key, JSON.stringify(value)));
  if (env.KB) await env.KB.put(key, JSON.stringify(value));
}

/** Xoá tài liệu: lần đọc sau trả về fallback. */
export async function deleteDoc(env, key) {
  const st = stub(env);
  if (st) return void (await st.write(key, null));
  if (env.KB) await env.KB.delete(key);
}

// Số lần thử khi nơi khác vừa sửa cùng tài liệu. Giữa các lần thử chờ một quãng ngẫu nhiên, dài dần, để một loạt
// lượt ghi tới cùng lúc tự giãn ra thay vì giẫm lên nhau mãi (thử thật: 40 lượt ghi cùng lúc đều vào được).
const TRIES = 30;
const pause = (i) => new Promise((r) => setTimeout(r, Math.random() * 10 * i));

/** Đọc → sửa → ghi, không đè mất thay đổi của nơi khác.
    change(giá trị hiện tại | null) → giá trị mới để ghi; trả về undefined = không đổi gì, không ghi.
    change có thể được gọi lại nhiều lần (mỗi lần với giá trị mới đọc), nên chỉ được sửa đúng giá trị nhận vào.
    → giá trị đã ghi, hoặc undefined khi không ghi. */
export async function updateDoc(env, key, change) {
  const st = stub(env);
  if (!st) {
    if (!env.KB) return undefined;
    const next = change(await kvGet(env, key));
    if (next !== undefined) await env.KB.put(key, JSON.stringify(next));
    return next;
  }
  for (let i = 1; ; i++) {
    const { ver, json } = await st.read(key);
    const next = change(parse(json));
    if (next === undefined) return undefined;
    if ((await st.write(key, JSON.stringify(next), ver)).ok) return next;
    if (i >= TRIES) throw new Error(`Không ghi được ${key}: bị sửa liên tục ở nơi khác (${TRIES} lần thử)`);
    await pause(i);
  }
}
