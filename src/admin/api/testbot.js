// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// API trang quản trị: khung Test the bot.
import { generateReply } from "../../ai.js";
import { reviewMessage, reviewProblem, AI_PROVIDERS, aiKey, aiModel, aiProvider, cfg } from "../../config.js";
import { handoffNote } from "../../handoff.js";
import { cleanCustomer } from "../../crisp.js";
import { bad } from "../../util.js";

// Ảnh đính kèm trong khung Test the bot: ảnh đã thu nhỏ trên trình duyệt (data URL), hoặc một link https
const MAX_TEST_IMAGE_CHARS = 1400000; // khoảng 1 MB ảnh
const testImages = (list) =>
  (Array.isArray(list) ? list : [])
    .filter(
      (u) =>
        typeof u === "string" &&
        (/^data:image\/(png|jpeg|webp|gif);base64,/.test(u.slice(0, 40)) ? u.length <= MAX_TEST_IMAGE_CHARS : HTTPS_LINK.test(u) && u.length <= 2000)
    )
    .slice(0, 3);
const HTTPS_LINK = /^https:\/\/[^\s"'<>]+$/;

export async function apiTest(env, body) {
  let msgs = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-20)
    .map((m) => {
      const images = m.role === "user" ? testImages(m.images) : [];
      return images.length ? { role: m.role, content: m.content.slice(0, 2000), images } : { role: m.role, content: m.content.slice(0, 2000) };
    });
  while (msgs.length && msgs[0].role !== "user") msgs = msgs.slice(1);
  if (!msgs.length || msgs.at(-1).role !== "user") bad("Type a customer question");
  // Thử một cách dùng snippet khác với cách đang lưu, chỉ cho lần hỏi thử này (bot thật không đổi)
  if (body.snippetMode === "knowledge" || body.snippetMode === "exact") env = { ...env, SNIPPET_MODE: body.snippetMode };
  // Thử trả lời bằng một nhà cung cấp AI chỉ cho lần hỏi thử này (bot thật không đổi), với model đã lưu của bên đó:
  // để team xem Claude / OpenAI trả lời thế nào trước khi chuyển bot sang bên đó ở Settings → AI.
  if (body.provider === "anthropic" || body.provider === "openai") {
    if (!aiKey(env, body.provider)) bad(`Add a ${AI_PROVIDERS[body.provider].name} API key in Settings → AI to try it here.`);
    env = { ...env, AI_PROVIDER: body.provider };
  }
  const t0 = Date.now();
  let r;
  try {
    r = await generateReply(env, msgs, { handedOff: !!body.handedOff, customer: cleanCustomer(body.customer) });
  } catch (e) {
    // AI hỏng: cho người thử thấy đúng câu khách thật sẽ nhận, kèm lý do
    r = {
      reply: env.__fu.fallbackText,
      action: "handoff",
      category: "other",
      knowledge_gap: false,
      urgent: false,
      priority: null,
      sources: [],
      failed: e?.message || String(e),
    };
  }
  const fu = env.__fu;
  const feedback =
    r.action === "answer" && r.sources?.length > 0 && !body.handedOff && !r.urgent && !r.knowledge_gap && fu.feedback
      ? {
          text: fu.feedbackText,
          yes: fu.yesLabel,
          no: fu.noLabel,
          thanks: fu.thanksText,
          review: fu.review && !reviewProblem(fu) ? reviewMessage(fu, cfg(env, "PRODUCT_NAME")) : null,
        }
      : null;
  // Đúng note team sẽ thấy trong Crisp khi bot vừa chuyển người (bot.js → handoffNote)
  const teamNote = r.action === "handoff" && !body.handedOff && env.__esc.note ? handoffNote(env, r, msgs.at(-1).content) : null;
  // ai: bên nào và model nào đã viết câu trả lời này (khung Test the bot ghi dưới câu trả lời)
  return { ...r, feedback, teamNote, ms: Date.now() - t0, ai: { provider: aiProvider(env), name: AI_PROVIDERS[aiProvider(env)].name, model: aiModel(env) } };
}
