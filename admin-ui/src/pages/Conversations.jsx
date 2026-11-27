// Conversations: one entry per customer, with their messages and the bot's replies underneath; improve, delete, open in Crisp.
import { useEffect, useRef, useState } from "react";
import { Chips, MonthNav, Questions, crispUrl } from "../components/common.jsx";
import { ExportQuestionsDialog } from "../components/ExportQuestions.jsx";
import { openImprove } from "../components/Snippet.jsx";
import { Btn, Header, Modal, More, closeModal, confirmBox, openModal } from "../components/ui.jsx";
import { api } from "../lib/api.js";
import { fmtClock, fmtDay, monthLabel, plural } from "../lib/format.js";
import { groupByChat } from "../lib/chats.js";
import { useLog } from "../lib/hooks.js";
import { set, setS, shownMonth, useStore } from "../lib/store.js";
import { toast } from "../lib/toast.js";

const replies = (k) => plural(k, "reply", "replies");
const chats = (k) => plural(k, "conversation");

const FIRST_MSGS = 2; // messages of a conversation shown before "Show more"

// The log keeps the customer's text up to 300 characters and the bot's reply up to 700 (bot.js → appendLog): a text that long was cut
const cut = (s, max) => (s && s.length >= max ? "…" : "");

/**
 * Delete bot replies for good (for example a chat the team used for testing). They leave Conversations, Suggestions and
 * the month's numbers; a conversation with no reply left is taken out of the numbers completely. There is no undo.
 */
async function removeReplies(m, ids, done = `${replies(ids.length)} deleted`) {
  await api("/api/log", { month: m, ids, remove: true });
  set((s) => ({ log: { ...s.log, [m]: (s.log[m] || []).filter((x) => !ids.includes(x.id)) }, an: { ...s.an, [m]: undefined } }));
  toast(done);
  // Overview (latest replies) and the Suggestions count follow
  api("/api/state")
    .then(setS)
    .catch(() => {});
}

/** Delete one reply, or with the box ticked every reply of that conversation */
function DeleteDialog({ x, month, others }) {
  const [whole, setWhole] = useState(false);
  const go = async () => {
    await removeReplies(month, whole ? [x.id, ...others] : [x.id]);
    closeModal();
  };
  return (
    <Modal
      title="Delete reply?"
      footer={
        <>
          <button className="btn" value="close">
            Cancel
          </button>
          <Btn className="btn pri danger" onClick={go}>
            {whole ? `Delete ${replies(others.length + 1)}` : "Delete"}
          </Btn>
        </>
      }
    >
      <p style={{ margin: 0 }}>
        "{(x.q || "(a file or a button click)").slice(0, 90)}" and the bot's reply will be deleted from Conversations, Suggestions and this month's numbers.
        This can't be undone. The chat in Crisp stays as it is.
      </p>
      {others.length ? (
        <label className="chk" style={{ marginTop: 12 }}>
          <input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} /> Delete the whole conversation: {replies(others.length + 1)}{" "}
          this month
        </label>
      ) : null}
    </Modal>
  );
}

/** One customer message with the bot's reply to it */
function Msg({ x, month, others, day }) {
  const [open, setOpen] = useState(false); // the full reply is shown
  return (
    <div className="cv-msg">
      <div className="cv-time">
        {day ? <b>{day}</b> : null}
        {x.t ? fmtClock(x.t) : ""}
      </div>
      <div className="cv-body">
        <p className="qtxt">{x.q ? `${x.q}${cut(x.q, 300)}` : "(the customer sent a file or clicked a button)"}</p>
        <Questions x={x} />
        {x.a ? (
          <p className={`sub clamp ans${open ? " open" : ""}`} title="Click to see the full reply" onClick={() => setOpen(!open)}>
            {x.a}
            {cut(x.a, 700)}
          </p>
        ) : (
          <p className="meta">Recorded by the old report, so there's no reply text.</p>
        )}
        <div className="chips">
          <Chips x={x} />
        </div>
      </div>
      <div className="acts">
        <button type="button" className="btn sm" onClick={() => openImprove({ q: x.q, a: x.a, sources: x.src || [], fix: { month, ids: [x.id] } })}>
          Improve
        </button>
        <More label="More actions for this reply">
          <button type="button" className="danger" onClick={() => openModal(<DeleteDialog x={x} month={month} others={others} />)}>
            Delete
          </button>
        </More>
      </div>
    </div>
  );
}

/** One customer: their messages (each with the bot's reply) one under the other */
function ConvGroup({ g, month, sel, onPick, sameChat }) {
  const [open, setOpen] = useState(false); // all messages are shown
  const box = useRef(null);
  const ids = g.items.map((x) => x.id);
  const on = ids.filter((id) => sel.has(id)).length;
  useEffect(() => {
    if (box.current) box.current.indeterminate = on > 0 && on < ids.length; // some of its replies are ticked
  });
  const chat = g.items.find((x) => x.w && x.sid);
  const first = g.items[0];
  const fold = g.items.length > FIRST_MSGS + 1; // one message more is not worth a fold
  const rest = g.items.length - FIRST_MSGS;
  const visible = fold && !open ? g.items.slice(0, FIRST_MSGS) : g.items;
  return (
    <div className="row conv cv-chat">
      <input ref={box} type="checkbox" className="pick" checked={on === ids.length} onChange={() => onPick(ids)} aria-label="Select this conversation" />
      <div className="when">
        <b>{first.t ? fmtDay(first.t) : ""}</b>
      </div>
      <div className="grow">
        {visible.map((x) => (
          <Msg key={x.id} x={x} month={month} others={sameChat(x)} day={x.t && fmtDay(x.t) !== fmtDay(first.t) ? fmtDay(x.t) : null} />
        ))}
        {fold ? (
          <button type="button" className="cv-more" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Show fewer messages" : `Show ${plural(rest, "more message")}`}
            <span aria-hidden="true">{open ? " ▴" : " ▾"}</span>
          </button>
        ) : null}
      </div>
      <div className="acts">
        {chat ? (
          <a className="btn sm" href={crispUrl(chat)} target="_blank" rel="noopener">
            Open in Crisp
          </a>
        ) : null}
      </div>
    </div>
  );
}

export default function Conversations() {
  const s = useStore();
  const m = shownMonth(s);
  const log = useLog(m);
  const [sel, setSel] = useState(() => new Set()); // ids ticked for deleting together
  const head = (
    <Header
      title="Conversations"
      desc="Every customer who wrote to the bot, with their messages and the bot's replies. Click Improve to fix an answer for next time."
      right={
        <div className="ph-acts">
          <button type="button" className="btn" id="exportQuestions" onClick={() => openModal(<ExportQuestionsDialog />)}>
            Export questions
          </button>
          <MonthNav />
        </div>
      }
    />
  );
  if (!log) {
    return (
      <>
        {head}
        <p className="loading">Loading conversations…</p>
      </>
    );
  }
  const items = log
    .filter((x) => !x.legacy)
    .slice()
    .reverse();
  const shown = items.slice(0, 200);
  const picked = items.filter((x) => sel.has(x.id)).map((x) => x.id); // ticks of another month or of deleted replies don't count
  const groups = groupByChat(shown);
  const pickedChats = groups.filter((g) => g.items.some((x) => sel.has(x.id))).length; // the count is conversations, not messages
  const allShown = shown.length > 0 && shown.every((x) => sel.has(x.id));
  // Ticks (or unticks) every reply of one conversation entry
  const tickMany = (ids) =>
    setSel((cur) => {
      const next = new Set(cur);
      const all = ids.every((id) => next.has(id));
      for (const id of ids) all ? next.delete(id) : next.add(id);
      return next;
    });
  // Ticks (or unticks) every reply shown
  const tickShown = () =>
    setSel((cur) => {
      const next = new Set(cur);
      for (const x of shown) allShown ? next.delete(x.id) : next.add(x.id);
      return next;
    });
  const delPicked = async () => {
    const one = pickedChats === 1;
    if (
      !(await confirmBox(
        `Delete ${chats(pickedChats)}?`,
        `${one ? "Its" : "Their"} ${replies(picked.length)} will be deleted from Conversations, Suggestions and this month's numbers. This can't be undone. The ${one ? "chat in Crisp stays" : "chats in Crisp stay"} as ${one ? "it is" : "they are"}.`
      ))
    )
      return;
    await removeReplies(m, picked, `${chats(pickedChats)} deleted`);
    setSel(new Set());
  };
  // The other replies of the same conversation this month (for "Delete the whole conversation")
  const sameChat = (x) => (x.sid ? items.filter((y) => y.sid === x.sid && y.id !== x.id).map((y) => y.id) : []);
  return (
    <>
      {head}
      <section className="sec">
        <div className="rows" id="cvlist">
          {items.length ? (
            <>
              <div className="row bulk">
                <label className="chk">
                  <input type="checkbox" checked={allShown} onChange={tickShown} />{" "}
                  {picked.length ? `${chats(pickedChats)} selected` : `Select all ${chats(groups.length)}`}
                </label>
                {picked.length ? (
                  <div className="acts">
                    <Btn className="btn sm danger" onClick={delPicked}>
                      Delete
                    </Btn>
                    <button type="button" className="btn ghost sm" onClick={() => setSel(new Set())}>
                      Clear
                    </button>
                  </div>
                ) : (
                  <span className="meta">Tick conversations to delete several at once, for example a test chat.</span>
                )}
              </div>
              {groups.map((g) => (
                <ConvGroup key={g.key} g={g} month={m} sel={sel} onPick={tickMany} sameChat={sameChat} />
              ))}
              {items.length > 200 ? <div className="empty">Showing the 200 newest replies.</div> : null}
            </>
          ) : (
            <div className="empty">{`No bot replies in ${monthLabel(m)} yet. When the bot replies to customers, the conversations show up here.`}</div>
          )}
        </div>
      </section>
    </>
  );
}
