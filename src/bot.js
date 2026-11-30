// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// Luồng trả lời khách: nhận sự kiện từ Crisp, quyết định trả lời / hỏi thêm / chuyển cho team, nút hỏi ý kiến.
import { aiReady, classify, generateReply, reviewJudge } from "./ai.js";
import { FEEDBACK_ID, cfg, currentMode, reviewMessage, reviewProblem } from "./config.js";
import {
  compose,
  crisp,
  getCustomer,
  getMerchantKey,
  getMessages,
  getSegments,
  isBotMessage,
  operatorsOnline,
  sendFeedbackPicker,
  sendMessage,
  sendNote,
  updateSegments,
  waitForMessage,
} from "./crisp.js";
import { scheduleAfterReply, scheduleFollowup, unscheduleFollowup } from "./followup.js";
import { handoffNote } from "./handoff.js";
import { runSoon } from "./runner.js";
import { clearState, getState, setState } from "./state.js";
import { appendLog, chatIsClean, markLog, openGaps, recordHuman, recordStats } from "./stats.js";
import { updateDoc } from "./store.js";
import { tagKeys, tagName, tagOfSegment } from "./tags.js";
import { clip, list, sleep, uid } from "./util.js";

export async function handleEvent(body, env) {
  const data = body?.data || {};
  const websiteId = data.website_id || body.website_id;
  const sessionId = data.session_id;
  if (!websiteId || !sessionId) return;

  switch (body.event) {
    case "message:send":
      return onVisitorMessage(env, websiteId, sessionId, data);
    case "message:received":
      return onOperatorMessage(env, websiteId, sessionId, data);
    case "session:set_state":
      if (data.state === "resolved") return onResolved(env, websiteId, sessionId);
  }
}

export async function onOperatorMessage(env, websiteId, sessionId, m) {
  if (m.from !== "operator" || m.type === "note" || m.automated) return;
  if (isBotMessage(env, m)) return;
  if (m.type !== "event") await recordHuman(env, sessionId); // cho report: hội thoại này có người trong team trả lời
  if ((await getState(env, sessionId)) === "human") return;
  await setState(env, sessionId, "human");
  await unscheduleFollowup(env, sessionId);
  await updateSegments(env, websiteId, sessionId, { add: [env.__tags.segments.paused] }); // chỉ để team nhìn
}

export async function onVisitorMessage(env, websiteId, sessionId, m) {
  if (m.from !== "user") return;

  // Đếm khách (mọi hội thoại, kể cả khi nhân viên tự xử lý)
  await recordStats(env, (s, day) => {
    if (s.conv[sessionId] && s.w === websiteId) return false;
    s.conv[sessionId] ||= day;
    s.w = websiteId; // website của Crisp mà bot phục vụ: trang admin cần nó để đọc hội thoại trên Crisp (stats.js → knownWebsite)
    return true;
  });
  await unscheduleFollowup(env, sessionId); // khách đã nhắn lại → huỷ lời nhắc

  // Ghi lý do mỗi lần bot không trả lời (xem bằng `npm run logs` hoặc tab Logs của worker), để khỏi phải đoán
  if (!list(cfg(env, "BOT_ORIGINS")).includes(m.origin))
    return skipped(sessionId, `tin đến từ kênh "${m.origin}", bot chỉ trả lời kênh ${cfg(env, "BOT_ORIGINS")}`);
  if (!["text", "file", "picker"].includes(m.type)) return skipped(sessionId, `loại tin "${m.type}"`);

  const fb = feedbackChoice(m);
  if (fb) return onFeedback(env, websiteId, sessionId, fb);

  // Gộp các tin gửi liên tiếp rồi trả lời. Có Durable Object (conversation.js): giao việc cho nó, không bị giới hạn 30 giây.
  const debounce = Number(cfg(env, "DEBOUNCE_MS"));
  if (await runSoon(env, { w: websiteId, sid: sessionId, fp: m.fingerprint }, debounce)) return;
  await sleep(debounce);
  return respond(env, websiteId, sessionId, { fingerprint: m.fingerprint });
}

export function feedbackChoice(m) {
  if (m.type !== "picker" || m.content?.id !== FEEDBACK_ID) return null;
  const v = (m.content.choices || []).find((c) => c.selected)?.value;
  return v === "yes" || v === "no" ? v : null;
}

// Khách bấm nút 👍 / 👎 dưới câu trả lời của bot
export async function onFeedback(env, websiteId, sessionId, fb) {
  if ((await getState(env, sessionId)) === "human") return;
  const up = fb === "yes";
  await recordStats(env, (s) => {
    s.fb[sessionId] = up ? "up" : "down";
    if (up) s.out[sessionId] = "confirmed";
    else if (s.out[sessionId] === "confirmed") delete s.out[sessionId];
    return true;
  });
  await markLog(env, sessionId, { fb: up ? "up" : "down" });
  if (!up) {
    if (await runSoon(env, { w: websiteId, sid: sessionId, no: true })) return;
    return respond(env, websiteId, sessionId, { feedbackNo: true });
  }
  if (currentMode(env) === "off") return;
  // Tin xin review thay hẳn câu cảm ơn (nó tự có lời cảm ơn), để khách không nhận hai lời cảm ơn
  // Trước khi xin: AI đọc lại cả cuộc chat (ai.js → reviewJudge). Không đọc được hoặc AI lỗi thì chỉ cảm ơn.
  const judge = async () => {
    if (!aiReady(env)) return false;
    const history = toHistory(await getMessages(env, websiteId, sessionId), 40, true);
    const v = await reviewJudge(env, history);
    console.log(`[review] ${sessionId}: AI xét ${v.ok ? "nên xin" : "không xin"} (${v.reason})`);
    return v.ok;
  };
  await sendMessage(env, websiteId, sessionId, (await reviewAsk(env, websiteId, sessionId, { judge })) || env.__fu.thanksText);
  if (env.__fu.close) {
    const now = Date.now();
    await scheduleFollowup(env, sessionId, { w: websiteId, step: "close", kind: "confirmed", from: now, due: now + 30 * 60000 });
  }
}

const REVIEW_ASKED = "review:asked"; // { khóa merchant: lúc xin } để không xin lần hai
const REVIEW_ASKED_MAX = 3000;

/* Khách vừa bấm Helpful. Team đã bật xin review, cả chat sạch (chatIsClean) và merchant này chưa bị xin lần nào →
   tin xin review (nội dung team viết, {link} và {app} đã thay) để gửi thay câu cảm ơn. Nếu không → "".
   Lỗi gì cũng trả "": câu cảm ơn vẫn phải được gửi. Giữ chỗ (khóa merchant) trước khi gửi nên hai lần bấm không xin hai lần. */
export async function reviewAsk(env, websiteId, sessionId, { answered = false, judge = null } = {}) {
  const f = env.__fu;
  if (!f?.review || reviewProblem(f)) return "";
  try {
    if (!(await chatIsClean(env, sessionId, { answered }))) return "";
    // judge: AI đọc cả cuộc chat rồi mới quyết định (bot đã giúp được thật chưa, khách có vui không). Không chắc thì không xin.
    if (judge && !(await judge())) return "";
    const key = (await getMerchantKey(env, websiteId, sessionId)) || sessionId;
    const claimed = await updateDoc(env, REVIEW_ASKED, (cur) => {
      const m = cur && typeof cur === "object" ? { ...cur } : {};
      if (m[key]) return undefined; // đã xin merchant này rồi
      m[key] = Date.now();
      const keys = Object.keys(m);
      if (keys.length > REVIEW_ASKED_MAX) for (const k of keys.sort((a, b) => m[a] - m[b]).slice(0, keys.length - REVIEW_ASKED_MAX)) delete m[k];
      return m;
    });
    if (!claimed) return "";
    console.log(`[review] Xin review trong ${sessionId}`);
    return reviewMessage(f, cfg(env, "PRODUCT_NAME"));
  } catch (e) {
    console.warn("[review] Lỗi, chỉ gửi câu cảm ơn:", e?.message || e);
    return "";
  }
}

export async function respond(env, websiteId, sessionId, { fingerprint, feedbackNo = false } = {}) {
  const path = `/website/${websiteId}/conversation/${sessionId}/messages`;
  const messages = await getMessages(env, websiteId, sessionId); // cả cuộc chat, không chỉ loạt tin mới nhất
  if (!feedbackNo && !shouldAnswer(messages, fingerprint)) return skipped(sessionId, "khách đã nhắn tin mới hơn, hoặc đã có người trả lời sau tin của khách");
  let state = await getState(env, sessionId);
  // Hội thoại đã được Resolve sau lần cuối team/bot nhắn, rồi khách nhắn lại: là cuộc chat mới, bot hoạt động lại.
  // Bình thường webhook session:set_state đã xoá trạng thái lúc Resolve (onResolved). Chỗ này là lưới an toàn khi webhook đó
  // không tới (hook chưa chọn sự kiện session:set_state, Crisp gửi trễ, Resolve bằng công cụ khác…): nếu không, bot im tới 14 ngày.
  if (state && resolvedSinceLastReply(messages)) {
    console.log(`[bot] ${sessionId}: hội thoại đã Resolve trước tin mới của khách, bỏ trạng thái "${state}"`);
    await clearState(env, sessionId);
    state = null;
    const sg = env.__tags.segments;
    await updateSegments(env, websiteId, sessionId, { remove: [sg.paused, sg.handoff, sg.urgent, sg.p1, sg.p2] }).catch((e) =>
      console.warn("[bot] Không gỡ được segment:", e?.message || e)
    );
  }
  if (state === "human") return skipped(sessionId, "nhân viên đã nhắn trong hội thoại này và hội thoại chưa Resolve");
  const mode = currentMode(env);
  if (mode === "off") return skipped(sessionId, "bot đang tắt");
  if (mode === "offline" && (await operatorsOnline(env, websiteId))) return skipped(sessionId, "chế độ offline và team đang online");

  // Đã chuyển người nhưng khách im lâu rồi mới nhắn lại ("hi there" vài tiếng sau): coi là cuộc chat mới.
  // Case cũ vẫn nằm trong inbox của team (segment giữ nguyên); AI chỉ nhắc tới nó khi khách hỏi.
  let earlierCase = false;
  const resetHours = env.__esc.resetHours; // 0 = không bao giờ coi là chat mới
  if (state === "handoff" && resetHours > 0 && pauseHours(messages) >= resetHours) {
    await clearState(env, sessionId);
    state = null;
    earlierCase = true;
  }

  // Đã chuyển người: bot vẫn trả lời, nhưng cách tin trước của bot ít nhất X phút (Escalation → cooldown).
  // Khách nhắn sớm hơn thì KHÔNG bỏ tin: hẹn trả lời lúc hết thời gian chờ (cron mỗi phút, xem followup.js).
  // Ghi chú riêng cho team (note) không tính là tin của bot.
  // (state "failed" = lần trước AI hỏng, bot đã gửi câu dự phòng: lần này thử trả lời lại bình thường.)
  const handedOff = state === "handoff";
  if (handedOff) {
    const lastBot = (messages || []).filter((x) => x.type !== "note" && isBotMessage(env, x)).reduce((t, x) => Math.max(t, x.timestamp || 0), 0);
    const wait = lastBot + env.__esc.cooldownMin * 60000 - Date.now();
    if (wait > 0) {
      await scheduleFollowup(env, sessionId, { w: websiteId, step: "reply", from: Date.now(), due: Date.now() + wait });
      return;
    }
  }

  const limit = Number(cfg(env, "HISTORY_LIMIT"));
  let history = capHistory(toHistory(messages, limit, feedbackNo), Number(cfg(env, "HISTORY_CHARS")));
  if (feedbackNo && history.at(-1)?.role !== "user") history = [...history, { role: "user", content: env.__fu.noLabel }];
  if (!history.length) return;
  const odd = oddShapes(messages);
  if (odd.length) console.log(`[bot] ${sessionId}: tin khách có dạng lạ, ghi lại để kiểm tra: ${JSON.stringify(odd)}`);

  // Bật "đang soạn" + đọc thông tin khách app đã gửi vào Crisp (store domain, plan…) để bot không hỏi lại
  // gaps: các câu thiếu kiến thức của hội thoại này đang chờ team ở Suggestions, để AI biết tin mới là vấn đề cũ hay vấn đề khác
  const [customer, gaps] = await Promise.all([getCustomer(env, websiteId, sessionId), openGaps(env, sessionId), compose(env, websiteId, sessionId, true)]);
  // AI nghĩ lâu (chạy trong Durable Object): nhắc lại "đang soạn" đều đặn để khách biết bot vẫn đang trả lời
  const typing = env.__long ? setInterval(() => compose(env, websiteId, sessionId, true), 8000) : null;
  let r;
  try {
    r = await generateReply(env, history, { handedOff, customer, earlierCase, notes: teamNotes(env, messages), openGaps: gaps, session: sessionId });
  } catch (e) {
    clearInterval(typing);
    console.error("[ai] Lỗi AI:", e?.message || e);
    if (handedOff || state === "failed") {
      // Đã báo khách "team sẽ trả lời" ở lần trước: không lặp lại câu đó. AI hỏng 2 lần liền → coi như đã chuyển người.
      if (state === "failed") await setState(env, sessionId, "handoff");
      return compose(env, websiteId, sessionId, false);
    }
    r = {
      reply: env.__fu.fallbackText,
      action: "handoff",
      category: "other",
      knowledge_gap: false,
      urgent: false,
      priority: null,
      sources: [],
      failed: clip(e?.message || String(e), 200),
    };
  }
  clearInterval(typing);
  await compose(env, websiteId, sessionId, false);
  if (handedOff && r.action === "ask_info") r.action = "answer";

  // Trong lúc AI nghĩ: khách nhắn thêm / nhân viên đã vào → bỏ câu trả lời này
  const latest = await crisp(env, "GET", path);
  if (!feedbackNo && !shouldAnswer(latest, fingerprint)) return;
  if ((await getState(env, sessionId)) === "human") return;
  const segNow = await getSegments(env, websiteId, sessionId);

  // Khách vừa gõ là đã xong / cảm ơn (AI báo solved), không hỏi gì thêm: coi như khách bấm Helpful.
  // Xin review khi AI, sau khi đọc cả cuộc chat, thấy nên xin (review_ok: bot đã giúp được thật, khách vui, không còn gì dang dở),
  // chat sạch và bot đã trả lời thật ít nhất một câu. Tin xin review gửi THAY câu "You're welcome" của AI. Mỗi merchant một lần.
  const solved = r.solved === true && r.action === "answer" && !handedOff && !r.urgent && !r.knowledge_gap && !feedbackNo && !r.failed;
  if (solved && r.review_ok) {
    const ask = await reviewAsk(env, websiteId, sessionId, { answered: true });
    if (ask) r.reply = ask;
  }
  const sent = r.reply ? await sendMessage(env, websiteId, sessionId, r.reply) : null;
  // Câu trả lời lấy từ kiến thức (có nguồn) mới là câu để hỏi "có giúp được không" và nhắc "làm được chưa".
  // Câu chào, câu cảm ơn lại, câu hỏi lại cho rõ thì không: hỏi "Did that answer your question?" sau "Hi, how can I help?" là vô nghĩa.
  const answered = r.action === "answer" && r.sources.length > 0;
  if (answered && !handedOff && !r.urgent && !r.knowledge_gap && env.__fu.feedback) {
    // Gửi nút ngay sau câu trả lời thì Crisp có thể đưa nút tới khách trước: chờ câu trả lời vào hội thoại đã
    await waitForMessage(env, websiteId, sessionId, sent?.fingerprint);
    await sendFeedbackPicker(env, websiteId, sessionId).catch((e) => console.warn("[feedback] Không gửi được nút:", e?.message || e));
  }

  const tg = env.__tags;
  const keys = tagKeys(env);
  const add = [];
  if (tg.timing === "first" && keys.includes(r.category) && !segNow.some((s) => tagOfSegment(env, s))) add.push(tagName(env, r.category));
  const newHandoff = r.action === "handoff" && !handedOff;
  if (newHandoff) {
    // AI hỏng (r.failed): vẫn báo team qua segment, nhưng để state "failed" để tin kế tiếp của khách được thử trả lời lại
    await setState(env, sessionId, r.failed ? "failed" : "handoff");
    add.push(tg.segments.handoff);
  } else if (state === "failed") {
    await clearState(env, sessionId); // lần này AI trả lời được → bot hoạt động bình thường trở lại
  }
  const countHandoff = newHandoff && state !== "failed"; // lần hỏng trước đã tính 1 lần chuyển người rồi
  if (r.urgent) add.push(tg.segments.urgent);
  if (r.priority === "P1") add.push(tg.segments.p1); // mức ưu tiên cao: gắn segment để team lọc trong Crisp
  if (r.priority === "P2" && !segNow.includes(tg.segments.p1)) add.push(tg.segments.p2);
  if (add.length) await updateSegments(env, websiteId, sessionId, { add, current: segNow });

  const question = history.filter((h) => h.role === "user").slice(-1)[0]?.content || "";
  // Vừa chuyển người → để lại ghi chú bàn giao cho team (private note, khách không thấy)
  if (newHandoff && env.__esc.note) {
    await sendNote(env, websiteId, sessionId, handoffNote(env, r, question)).catch((e) => console.warn("[handoff] Không gửi được note:", e?.message || e));
  }
  // Thiếu kiến thức: mỗi vấn đề chỉ đưa lên Suggestions (và đếm) một lần. AI báo gap_repeat = số thứ tự của mục đang mở
  // mà tin này nói tiếp (vd khách gửi thông tin bot vừa hỏi); 0 = vấn đề khác, được ghi thành mục mới.
  const newGap = !!r.knowledge_gap && !(r.gap_repeat >= 1 && r.gap_repeat <= gaps.length);
  await recordStats(env, (s, day) => {
    const b = s.bot;
    b.answers++;
    if (r.action === "ask_info") b.askInfo++;
    if (countHandoff) b.handoffs++;
    if (newGap) b.gaps++;
    if (r.urgent) b.urgent++;
    if (solved && s.fb[sessionId] !== "down") s.out[sessionId] = "confirmed"; // khách tự nói đã xong: tính như khách bấm Helpful
    const first = !s.botConv[sessionId];
    s.botConv[sessionId] ||= "bot";
    if (r.action === "handoff" || handedOff) s.botConv[sessionId] = "handoff";
    if (keys.includes(r.category)) s.cat[sessionId] ||= r.category;
    const d = (s.days[day] ||= { answers: 0, handoffs: 0, involved: 0 });
    d.answers = (d.answers || 0) + 1;
    if (countHandoff) d.handoffs = (d.handoffs || 0) + 1;
    if (first) d.involved = (d.involved || 0) + 1;
    return true;
  });
  await appendLog(env, {
    id: uid(),
    t: Date.now(),
    w: websiteId,
    sid: sessionId,
    q: clip(question, 300, true),
    a: clip(r.reply, 700, true),
    act: r.action,
    cat: r.category,
    urg: !!r.urgent,
    gap: newGap,
    pri: r.priority || undefined,
    src: (r.sources || []).slice(0, 5).map((x) => clip(x, 200)),
    ho: handedOff || undefined,
    img: r.images || undefined, // số ảnh của khách AI đã xem cho câu trả lời này
    qs: r.questions?.length > 1 ? r.questions : undefined, // khách hỏi nhiều câu trong loạt tin: mỗi câu một chủ đề và một cảm xúc (trang Conversations)
    err: r.failed || undefined, // AI hỏng, khách nhận câu dự phòng (trang Conversations hiện nhãn "AI error")
  });
  if (!handedOff && r.action !== "handoff") await scheduleAfterReply(env, websiteId, sessionId, r.action, { nudge: answered || r.action === "ask_info" });
}

const skipped = (sessionId, why) => console.log(`[bot] Không trả lời ${sessionId}: ${why}`);

const isResolveEvent = (x) => x.type === "event" && x.content?.namespace === "state:resolved";

// Crisp ghi sự kiện "state:resolved" vào lịch sử mỗi lần hội thoại được Resolve. → true khi lần Resolve gần nhất nằm SAU
// mọi tin của team và của bot (không tính ghi chú), và TRƯỚC loạt tin mới nhất của khách: tức là khách mở lại một hội thoại đã đóng.
export function resolvedSinceLastReply(messages) {
  const sorted = [...(messages || [])].filter((x) => x.type !== "note" && x.timestamp).sort((a, b) => a.timestamp - b.timestamp);
  const resolvedAt = sorted.filter(isResolveEvent).at(-1)?.timestamp;
  if (!resolvedAt) return false;
  const lastOurs = sorted.filter((x) => x.from === "operator" && x.type !== "event").at(-1)?.timestamp || 0;
  const lastUser = sorted.filter((x) => x.from === "user" && x.type !== "event").at(-1)?.timestamp || 0;
  return resolvedAt > lastOurs && lastUser > resolvedAt;
}

// Hội thoại Resolve: bật lại bot + phân loại (tag issue-…) cho báo cáo
export async function onResolved(env, websiteId, sessionId) {
  await clearState(env, sessionId); // bot hoạt động lại cho lần chat sau
  await unscheduleFollowup(env, sessionId);
  const segments = await getSegments(env, websiteId, sessionId);
  const keys = tagKeys(env);
  let category = segments.map((s) => tagOfSegment(env, s)).find(Boolean);

  if (!category && cfg(env, "CLASSIFY_ON_RESOLVE") !== "false" && aiReady(env)) {
    try {
      const messages = await crisp(env, "GET", `/website/${websiteId}/conversation/${sessionId}/messages`);
      const transcript = toHistory(messages, 30, true)
        .map((h) => `${h.role === "user" ? "Customer" : "Support"}: ${h.content}`)
        .join("\n")
        .slice(-6000);
      if (transcript) category = await classify(env, transcript);
    } catch (e) {
      console.warn("[classify] Lỗi:", e?.message || e);
    }
  }

  const ok = keys.includes(category);
  const add = ok && !segments.includes(tagName(env, category)) ? [tagName(env, category)] : [];
  const sg = env.__tags.segments;
  await updateSegments(env, websiteId, sessionId, { add, remove: [sg.paused, sg.handoff, sg.urgent, sg.p1, sg.p2], current: segments });

  if (ok) {
    await recordStats(env, (s) => {
      if (s.cls[sessionId] === category) return false;
      s.cls[sessionId] = category;
      return true;
    });
  }
}

export function shouldAnswer(messages, fingerprint) {
  const sorted = [...(messages || [])].filter((x) => x.type !== "note" && x.type !== "event").sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  const lastUserIdx = sorted.map((x) => x.from).lastIndexOf("user");
  if (lastUserIdx < 0) return false;
  if (fingerprint != null && sorted[lastUserIdx].fingerprint != null && sorted[lastUserIdx].fingerprint !== fingerprint) return false;
  return !sorted.slice(lastUserIdx + 1).some((x) => x.from === "operator");
}

// Khách đã im bao lâu (giờ) trước loạt tin mới nhất: từ tin trước đó (của ai cũng được) tới tin đầu của loạt tin cuối của khách
export function pauseHours(messages) {
  const sorted = [...(messages || [])].filter((x) => x.type !== "note" && x.timestamp).sort((a, b) => a.timestamp - b.timestamp);
  let i = sorted.length - 1;
  if (i < 0 || sorted[i].from !== "user") return 0;
  while (i > 0 && sorted[i - 1].from === "user") i--;
  return i > 0 ? (sorted[i].timestamp - sorted[i - 1].timestamp) / 3600000 : 0;
}

// Ghi chú riêng team viết trong hội thoại (private note), cũ → mới. Ghi chú bàn giao của chính bot thì bỏ (bot đã biết).
export function teamNotes(env, messages, max = 8) {
  return [...(messages || [])]
    .filter((x) => x.type === "note" && typeof x.content === "string" && x.content.trim() && !isBotMessage(env, x))
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .slice(-max)
    .map((x) => ({ by: clip(x.user?.nickname, 40), t: x.timestamp || 0, text: clip(x.content, 600, true) }));
}

// Cuộc chat quá dài: bỏ bớt các lượt cũ nhất cho tới khi vừa maxChars ký tự (luôn giữ lượt cuối, và bắt đầu bằng lượt của khách)
export function capHistory(history, maxChars) {
  let h = history;
  let total = h.reduce((n, x) => n + x.content.length, 0);
  while (h.length > 1 && total > maxChars) {
    total -= h[0].content.length;
    h = h.slice(1);
  }
  while (h.length > 1 && h[0].role !== "user") h = h.slice(1);
  return h;
}

// File khách gửi có phải ảnh AI đọc được không. Crisp ghi file là { name, url, type }; có khi thiếu type thì nhìn đuôi tên file / link.
const IMG_TYPE = /^image\/(png|jpe?g|webp|gif)$/i;
const IMG_NAME = /\.(png|jpe?g|webp|gif)$/i;
export const isImageFile = (c) => {
  const url = c?.url;
  if (typeof url !== "string" || !/^https:\/\//.test(url)) return false;
  if (c.type) return IMG_TYPE.test(c.type);
  return IMG_NAME.test(String(c.name || "").trim()) || IMG_NAME.test(url.split(/[?#]/)[0]);
};

/* Mọi file kèm theo một tin của Crisp (chưa tính ảnh dán trong chữ). Có 3 dạng:
   - tin "file" / "animation": content = { name, url, type }
   - tin chữ kèm ảnh (khách gõ chữ và đính ảnh cùng lúc): danh sách `attachments` của tin, hoặc content.attachments
   Mỗi phần tử có thể là { name, url, type } hoặc bọc trong { content: {...} }. */
export function filesOf(msg) {
  const out = [];
  const add = (f) => {
    const c = f?.content && typeof f.content === "object" ? f.content : f;
    if (c && typeof c === "object" && typeof c.url === "string")
      out.push({ name: String(c.name || c.filename || ""), url: c.url, type: String(c.type || c.mime_type || "") });
  };
  if (msg.type === "file" || msg.type === "animation") add(msg.content);
  const c = msg.content;
  for (const files of [msg.attachments, c && typeof c === "object" ? c.attachments : null]) if (Array.isArray(files)) files.forEach(add);
  return out;
}

// Ảnh dán trong chữ dạng markdown ![tên](link): chỉ nhận ảnh nằm trên máy chủ của Crisp (không để AI mở link lạ khách tự dán)
const MD_IMAGE = /!\[([^\]]*)\]\((https:\/\/[^)\s]+)\)/g;
const CRISP_HOST = /^https:\/\/(?:[\w-]+\.)*crisp\.chat\//i;
const sentFile = (name) => `[sent a file: ${name || "file"}]`;

// Chữ của một tin (Crisp: chuỗi; phòng khi là object { text })
const textOf = (msg) =>
  typeof msg.content === "string" ? msg.content : msg.content && typeof msg.content === "object" ? String(msg.content.text || msg.content.message || "") : "";

/* Dạng của các tin khách gửi gần đây mà bot không hiểu hết (loại tin lạ, hoặc có danh sách file/ảnh riêng): chỉ tên trường và loại,
   không có link hay nội dung. respond() ghi nó vào log của worker, để lần sau ảnh không tới được bot thì biết ngay Crisp gửi dạng nào. */
export function oddShapes(messages, last = 8) {
  const KNOWN = ["text", "file", "picker", "note", "event"];
  const FILEISH = ["attachments", "files", "images", "image", "media"];
  const kind = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);
  return [...(messages || [])]
    .filter((m) => m.from === "user")
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
    .slice(-last)
    .filter(
      (m) => !KNOWN.includes(m.type) || FILEISH.some((k) => k in m) || (m.content && typeof m.content === "object" && FILEISH.some((k) => k in m.content))
    )
    .map((m) => ({
      type: m.type,
      keys: Object.keys(m).sort(),
      content: kind(m.content),
      contentKeys: m.content && typeof m.content === "object" && !Array.isArray(m.content) ? Object.keys(m.content).sort() : undefined,
    }));
}

// → [{ role, content, images? }]: images = link các ảnh khách gửi trong lượt đó
export function toHistory(messages, limit, keepTrailingAssistant = false) {
  const out = [];
  const sorted = [...(messages || [])].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  for (const msg of sorted) {
    if (msg.type === "note") continue;
    let role = msg.from === "user" ? "user" : msg.from === "operator" ? "assistant" : null;
    if (!role) continue;
    let text;
    const images = []; // ảnh khách gửi: AI xem được (ai.js), khác các loại file còn lại chỉ có tên
    const files = filesOf(msg);
    if (msg.type === "text") {
      text = textOf(msg);
      if (role === "user") text = text.replace(MD_IMAGE, (all, alt, url) => (CRISP_HOST.test(url) ? (images.push(url), sentFile(alt || "image")) : all));
    } else if (msg.type === "file" || msg.type === "animation") {
      text = sentFile(files[0]?.name);
    } else if (msg.type === "picker") {
      const sel = msg.content?.choices?.find((c) => c.selected);
      if (sel) {
        role = "user";
        text = sel.label;
      } // khách đã bấm chọn
      else if (role === "assistant") text = msg.content?.text; // câu hỏi kèm nút của bot
    }
    // Tin chữ kèm file: ghi tên từng file sau chữ; ảnh thì AI xem được (tin "file" thì file đầu tiên chính là tin đó)
    const extra = msg.type === "file" || msg.type === "animation" ? files.slice(1) : files;
    for (const f of extra) text = [text, sentFile(f.name)].filter(Boolean).join("\n");
    if (role === "user") for (const f of files) if (isImageFile(f)) images.push(f.url);
    if (!text || !text.trim()) continue;
    const prev = out.at(-1);
    if (prev && prev.role === role) {
      if (!prev.content.endsWith(text)) prev.content += "\n" + text;
      for (const u of images) if (!prev.images?.includes(u)) (prev.images ||= []).push(u);
    } else {
      const uniq = [...new Set(images)];
      out.push(uniq.length ? { role, content: text, images: uniq } : { role, content: text });
    }
  }
  let h = out.slice(-limit);
  while (h.length && h[0].role !== "user") h = h.slice(1);
  if (keepTrailingAssistant) return h;
  return h.length && h.at(-1).role === "user" ? h : [];
}
