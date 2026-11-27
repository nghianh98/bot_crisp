// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
/* Gọi Claude (Anthropic Messages API). Một trong hai nhà cung cấp AI của bot, chọn trên /admin → Settings → AI: xem ai.js → callAI.
   Nhận đúng yêu cầu như openai.js và trả về object JSON theo schema, nên phần còn lại của bot không cần biết đang dùng bên nào.

   Gọi bằng fetch, không dùng gói @anthropic-ai/sdk: Worker này đẩy lên y nguyên từng file trong src/, không qua bundler
   (wrangler.jsonc: no_bundle), nên không import được gói npm. Dạng request theo tài liệu API bản 2026-10-21:
   - Khoá gửi trong header Authorization: Bearer. Khoá không gắn với một workspace thì phải kèm anthropic-workspace-id.
   - Câu trả lời JSON theo schema: output_config.format. Schema KHÔNG được có minimum/maximum, minLength/maxLength, maxItems
     (API trả lỗi 400); mọi object phải có additionalProperties: false.
   - Mức nghĩ: thinking adaptive + output_config.effort. Các model Claude mới không tắt nghĩ được, nên mức "off" của bot = "low".
   - Prompt cache: cache_control đặt ở cuối phần cố định của system prompt (cacheChars), phần đổi theo từng khách nằm sau.
   - Bộ lọc an toàn của model có thể từ chối một yêu cầu (stop_reason "refusal"). Với các model có model dự phòng phía máy chủ,
     gửi fallbacks "default" để API tự chạy lại trên model dự phòng; vẫn bị từ chối thì báo lỗi (bot chuyển khách cho team). */
import { aiModel, cfg, effortLevel, sideModel } from "./config.js";
import { recordUsage } from "./usage.js";
import { UserError, aiError, isTimeout } from "./util.js";

export const CLAUDE_API_VERSION = "2026-10-21";

// Mức nghĩ cài trong Settings → giá trị gửi cho Claude
const EFFORT_API = { off: "low", low: "low", medium: "medium", high: "high" };

const FALLBACK_BETA = "server-side-fallback-2026-07-01";
// Các model có model dự phòng phía máy chủ khi bộ lọc an toàn từ chối. Model khác (vd Haiku) không có: không gửi fallbacks.
const HAS_FALLBACK = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5|opus-5-5|sonnet-5-5)$/;

const DATA_IMAGE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\s\S]+)$/;

export function claudeHeaders(key, workspace, beta) {
  const h = { Authorization: `Bearer ${key}`, "anthropic-version": CLAUDE_API_VERSION, "Content-Type": "application/json" };
  if (workspace) h["anthropic-workspace-id"] = workspace;
  if (beta) h["anthropic-beta"] = beta;
  return h;
}

// Claude báo khoá không gắn với workspace nào: đổi thành câu chỉ chỗ sửa trên /admin
const NO_WORKSPACE = /not scoped to a workspace/i;
export const claudeHint = (message = "") =>
  NO_WORKSPACE.test(message)
    ? "this key isn't tied to one workspace, so Claude needs a workspace ID (Settings → AI → Claude → Workspace ID), or a key created for one workspace"
    : message;

/** Nội dung một lượt chat theo dạng bot dùng (chuỗi, hoặc [{ input_text }, { input_image }] như OpenAI) → content của Claude: ảnh trước, chữ sau */
export function claudeContent(content) {
  if (typeof content === "string") return content;
  const images = [];
  const text = [];
  for (const p of content || []) {
    if (p?.type === "input_image" && typeof p.image_url === "string") {
      const m = DATA_IMAGE.exec(p.image_url); // ảnh dán trong khung Test the bot là data URL; ảnh khách gửi trong Crisp là link https
      images.push({ type: "image", source: m ? { type: "base64", media_type: m[1], data: m[2] } : { type: "url", url: p.image_url } });
    } else if (p?.type === "input_text" && p.text) text.push({ type: "text", text: p.text });
  }
  return [...images, ...text];
}

/** Yêu cầu của bot → { body, beta } gửi cho Claude */
/* cacheChars: số ký tự đầu của instructions giống nhau giữa các lần gọi, hoặc nhiều số (mỗi số là một mốc cache, từ nhỏ tới lớn:
   vd [phần luật cố định, + các bài help center của cuộc chat này]). Claude cho tối đa 4 mốc, bot dùng không quá 3. → mảng số ký tự, tăng dần, không trùng. */
export function cacheMarks(cacheChars, length) {
  const at = []
    .concat(cacheChars ?? [])
    .map((x) => Math.max(0, Math.min(Math.floor(Number(x) || 0), length)))
    .filter((x) => x > 0);
  return [...new Set(at)].sort((a, b) => a - b).slice(0, 3);
}

// Mỗi mốc kết thúc một khối có cache_control; phần sau mốc cuối (đổi theo từng khách) là khối không cache.
function systemBlocks(text, marks) {
  const blocks = [];
  let from = 0;
  for (const m of marks) {
    blocks.push({ type: "text", text: text.slice(from, m), cache_control: { type: "ephemeral" } });
    from = m;
  }
  if (from < text.length) blocks.push({ type: "text", text: text.slice(from) });
  return blocks;
}

export function claudeRequest(env, { instructions, cacheChars = 0, input, schema, maxTokens, effort, side = false }) {
  const model = side ? sideModel(env, "anthropic") : aiModel(env, "anthropic");
  const marks = cacheMarks(cacheChars, instructions.length);
  const body = {
    model,
    // Tính cả phần AI nghĩ. Không để dưới 4096: thấp hơn thì AI dễ nghĩ hết hạn mức trước khi viết câu trả lời.
    max_tokens: Math.max(4096, Number(maxTokens) || Number(cfg(env, "ANTHROPIC_MAX_TOKENS")) || 0),
    system: marks.length ? systemBlocks(instructions, marks) : instructions,
    messages: input.map((m) => ({ role: m.role, content: claudeContent(m.content) })),
    thinking: { type: "adaptive" },
    output_config: { effort: EFFORT_API[effort] || EFFORT_API[effortLevel(env)], format: { type: "json_schema", schema } },
  };
  if (!HAS_FALLBACK.test(model)) return { body, beta: null };
  return { body: { ...body, fallbacks: "default" }, beta: FALLBACK_BETA };
}

export async function callClaude(env, req) {
  const key = env.ANTHROPIC_API_KEY;
  if (!key) throw aiError("the Claude API key is missing (add it in Settings → AI)", false);
  const timeoutMs = req.timeoutMs || 25000;
  let { body, beta } = claudeRequest(env, req);
  const send = async () => {
    try {
      const res = await fetch(`${cfg(env, "ANTHROPIC_BASE_URL")}/v1/messages`, {
        method: "POST",
        headers: claudeHeaders(key, env.ANTHROPIC_WORKSPACE_ID, beta),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch((e) => {
        if (isTimeout(e)) throw e;
        return {};
      });
      return { res, data };
    } catch (e) {
      throw aiError(isTimeout(e) ? `the AI took longer than ${Math.round(timeoutMs / 1000)} s` : `could not reach Claude (${e?.message || e})`, true);
    }
  };
  let { res, data } = await send();
  // Model hoặc tổ chức không nhận một tuỳ chọn (model đời cũ không có adaptive thinking / effort; fallbacks chưa bật cho tổ chức)
  // → bỏ đúng tuỳ chọn đó rồi gửi lại, để bot vẫn trả lời được
  for (let i = 0; i < 2 && res.status === 400; i++) {
    const msg = data?.error?.message || "";
    if (body.fallbacks && /fallback|anthropic-beta/i.test(msg)) {
      const { fallbacks, ...rest } = body;
      body = rest;
      beta = null;
    } else if (body.thinking && /thinking|effort/i.test(msg)) {
      const { thinking, ...rest } = body;
      body = { ...rest, output_config: { format: body.output_config.format } };
    } else break;
    ({ res, data } = await send());
  }
  if (res.ok) await recordUsage(env, "anthropic", data.model || body.model, data.usage); // lần gọi này đã tốn token, kể cả khi câu trả lời bị từ chối hay cụt
  if (!res.ok)
    throw aiError(
      `Claude ${res.status}: ${claudeHint(data?.error?.message) || "unknown error"}`,
      res.status >= 500 || res.status === 429 || res.status === 408
    );
  // Bộ lọc an toàn từ chối (kể cả sau khi chạy lại trên model dự phòng): không thử lại, bot chuyển khách cho team
  if (data.stop_reason === "refusal")
    throw aiError(`Claude declined to answer${data.stop_details?.category ? ` (safety filter: ${data.stop_details.category})` : ""}`, false);
  const text = (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  // stop_reason "max_tokens": AI dùng hết hạn mức đầu ra, thường là khi còn đang nghĩ, chưa viết xong câu trả lời
  if (data.stop_reason === "max_tokens" || !text)
    throw aiError(
      data.stop_reason === "max_tokens"
        ? "the AI used up its output limit while thinking"
        : `Claude returned no text (stop reason: ${data.stop_reason || "?"})`,
      true
    );
  try {
    return JSON.parse(text);
  } catch {
    throw aiError("the AI's answer was cut off", true);
  }
}

/** Các model Claude mà khoá này dùng được và trả lời theo schema được, mới nhất trước: [{ id, name, created }] */
export async function listClaudeModels(env, key, workspace = "") {
  const all = [];
  let after = "";
  for (let page = 0; page < 5; page++) {
    let res;
    try {
      res = await fetch(`${cfg(env, "ANTHROPIC_BASE_URL")}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`, {
        headers: claudeHeaders(key, workspace),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      throw Object.assign(new UserError(`Couldn't reach Anthropic (${e?.message || e})`), { status: 0 });
    }
    const data = await res.json().catch(() => ({}));
    const msg = data?.error?.message || "";
    if (res.status === 401)
      throw Object.assign(new UserError("Anthropic didn't accept this key. Check that you copied the whole key and that it hasn't expired or been deleted."), {
        status: 401,
      });
    if (res.status === 400 && NO_WORKSPACE.test(msg)) {
      throw Object.assign(
        new UserError(
          "This key isn't tied to one workspace, so Claude needs to know which workspace to use. " +
            "Fill in Workspace ID (Claude Console → Workspaces → ID column), or create a key for a single workspace."
        ),
        { status: 400, code: "workspace" }
      );
    }
    if (/workspace/i.test(msg) && (res.status === 400 || res.status === 404))
      throw Object.assign(new UserError(`Anthropic didn't accept the workspace ID: ${msg}`), { status: res.status, code: "workspace" });
    if (!res.ok) throw Object.assign(new UserError(`Anthropic ${res.status}: ${msg || "unknown error"}`), { status: res.status });
    all.push(...(Array.isArray(data.data) ? data.data : []));
    if (!data.has_more || !data.last_id) break;
    after = data.last_id;
  }
  return all
    .filter((m) => typeof m?.id === "string" && m.capabilities?.structured_outputs?.supported !== false)
    .map((m) => ({ id: m.id, name: typeof m.display_name === "string" ? m.display_name : "", created: Math.floor(Date.parse(m.created_at) / 1000) || 0 }))
    .sort((a, b) => b.created - a.created || a.id.localeCompare(b.id));
}
