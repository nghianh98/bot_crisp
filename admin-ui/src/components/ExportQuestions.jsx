// "Export questions" on the Conversations page: read the conversations in Crisp and save what customers asked as a spreadsheet.
// With "Pull out each question and request with AI", the AI then lists every question and request for help, one row each.
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.js";
import { n, plural } from "../lib/format.js";
import { asksCsv, downloadText, questionsCsv } from "../lib/questions.js";
import { get, setS } from "../lib/store.js";
import { Btn, Modal } from "./ui.jsx";

// The periods the server accepts (src/questions.js → QUESTION_PERIODS)
const PERIODS = [
  [7, "Last 7 days"],
  [30, "Last 30 days"],
  [90, "Last 90 days"],
  [180, "Last 6 months"],
  [365, "Last 12 months"],
];

const ASK_BATCH = 20; // rows per AI call, the most the server takes (src/questions.js → ASK_BATCH)
const AI_PARALLEL = 3; // AI calls running at the same time

/** Ask the AI for the questions and requests in the rows, ASK_BATCH at a time → { asks: one list per row (null where the AI gave none), problem } */
async function sortWithAi(rows, onProgress, stop) {
  const asks = rows.map(() => null);
  let next = 0;
  let sorted = 0;
  let problem = "";
  const worker = async () => {
    while (next < rows.length && !stop.current) {
      const start = next;
      next += ASK_BATCH;
      const part = rows.slice(start, start + ASK_BATCH);
      try {
        const r = await api("/api/questions/asks", { rows: part.map((x) => ({ q: x.q, more: x.more })) });
        (r.asks || []).forEach((a, j) => (asks[start + j] = a));
      } catch (e) {
        problem = e.message; // these rows stay unsorted and go in the file as the customer wrote them
      }
      sorted += part.length;
      onProgress(sorted);
    }
  };
  await Promise.all(Array.from({ length: AI_PARALLEL }, worker));
  return { asks, problem };
}

export function ExportQuestionsDialog() {
  const aiReady = !!get().S.aiReady;
  const [days, setDays] = useState(30);
  const [skip, setSkip] = useState(() => get().S.settings.exportSkip || ""); // test chats to leave out, saved in the bot's settings
  const [useAi, setUseAi] = useState(aiReady); // pull out each question and request with AI
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null); // { scanned, found } while the server reads Crisp, { sorted, total } while the AI sorts
  const [result, setResult] = useState(null); // { csv, name, lines, found, scanned, skipped, stopped, truncated, problem, ai, items, empty, unsorted, aiProblem }
  const stop = useRef(false);
  const open = useRef(true);
  // Closing the dialog stops the export, and nothing is saved
  useEffect(
    () => () => {
      open.current = false;
      stop.current = true;
    },
    []
  );

  const run = async () => {
    stop.current = false;
    setResult(null);
    setProgress({ scanned: 0, found: 0 });
    setBusy(true);
    const rows = [];
    const seen = new Set(); // a conversation that moved between two pages while reading is kept once
    let last = null; // the server's latest answer
    let problem = ""; // Crisp stopped answering halfway
    let ai = null; // { asks, problem } once the AI has sorted the questions
    try {
      try {
        // The list of test chats is kept for next time; the server reads it from the saved settings
        if (skip.trim() !== (get().S.settings.exportSkip || "").trim()) setS(await api("/api/settings", { settings: { exportSkip: skip } }));
        let r = await api("/api/questions", { days });
        for (;;) {
          last = r;
          for (const row of r.rows) {
            const key = `${row.sid}:${row.t}`;
            if (!seen.has(key)) {
              seen.add(key);
              rows.push(row);
            }
          }
          setProgress({ scanned: r.scanned, found: rows.length });
          if (!r.cursor || stop.current) break;
          r = await api("/api/questions", { range: r.range, cursor: r.cursor });
        }
      } catch (e) {
        if (!rows.length) throw e; // nothing was read: just show the error
        problem = e.message;
      }
      rows.sort((a, b) => a.t - b.t);
      // Stopped while reading Crisp: save what was read as it is, without waiting for the AI
      if (useAi && rows.length && !stop.current) {
        setProgress({ sorted: 0, total: rows.length });
        ai = await sortWithAi(rows, (sorted) => setProgress({ sorted, total: rows.length }), stop);
      }
    } finally {
      setBusy(false);
      setProgress(null);
    }
    if (!open.current) return;
    const date = new Date().toISOString().slice(0, 10);
    const opts = { website: last.website, utcOffset: get().S.meta.utcOffset };
    let file;
    if (ai) {
      const items = ai.asks.reduce((k, a) => k + (Array.isArray(a) ? a.length : 0), 0);
      const unsorted = ai.asks.filter((a) => !Array.isArray(a)).length;
      file = {
        name: `customer-questions-and-requests-last-${days}-days-${date}.csv`,
        csv: asksCsv(rows, ai.asks, { ...opts, tags: get().S.tags?.items || [] }),
        lines: items + unsorted,
        ai: true,
        items,
        unsorted,
        empty: ai.asks.filter((a) => Array.isArray(a) && !a.length).length,
        aiProblem: ai.problem,
      };
    } else {
      file = { name: `customer-questions-last-${days}-days-${date}.csv`, csv: questionsCsv(rows, opts), lines: rows.length };
    }
    if (file.lines) downloadText(file.name, file.csv);
    setResult({
      ...file,
      found: rows.length,
      scanned: last.scanned,
      skipped: last.skipped || 0,
      stopped: !problem && !!last.cursor,
      truncated: last.truncated,
      problem,
    });
  };

  const summary = (r) => {
    if (!r.found) return `No customer messages in ${plural(r.scanned, "conversation")} for this period.`;
    if (!r.ai) return `${plural(r.found, "question")} from ${plural(r.scanned, "conversation")} saved as ${r.name}.`;
    const contacts = plural(r.found, "time a customer got in touch", "times customers got in touch");
    let s = r.lines
      ? `${plural(r.items, "question or request", "questions and requests")} from ${contacts} saved as ${r.name}.`
      : `Nothing was asked in ${contacts}.`;
    if (r.empty && r.lines) s += ` ${plural(r.empty, "contact")} asked nothing (greetings, thanks, a code…) and ${r.empty === 1 ? "is" : "are"} left out.`;
    if (r.unsorted) {
      s += ` The AI didn't sort ${plural(r.unsorted, "contact")}, so ${r.unsorted === 1 ? "it is" : "they are"} in the file as the customer wrote ${r.unsorted === 1 ? "it" : "them"}`;
      s += r.aiProblem ? `: ${r.aiProblem}` : ".";
    }
    return s;
  };

  return (
    <Modal
      title="Export customer questions"
      footer={
        <>
          <button className="btn" value="close">
            {result ? "Close" : "Cancel"}
          </button>
          {busy ? (
            <button type="button" className="btn" onClick={() => (stop.current = true)}>
              Stop and save what was read
            </button>
          ) : (
            <Btn className="btn pri" onClick={run}>
              {result ? "Export again" : "Export"}
            </Btn>
          )}
        </>
      }
    >
      <p style={{ margin: "0 0 12px" }}>
        Reads your conversations in Crisp and saves what customers asked as a spreadsheet (CSV) you can open in Google Sheets or Excel. It covers every channel
        and every conversation, also the ones your team answered without the bot.
      </p>
      <label className="fl" htmlFor="xqDays">
        Period
      </label>
      <select className="in" id="xqDays" style={{ width: "auto" }} value={days} disabled={busy} onChange={(e) => setDays(Number(e.target.value))}>
        {PERIODS.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <label className="fl" htmlFor="xqSkip">
        Leave out test chats
      </label>
      <textarea
        className="in"
        id="xqSkip"
        rows={3}
        spellCheck={false}
        maxLength={6000}
        value={skip}
        disabled={busy}
        onChange={(e) => setSkip(e.target.value)}
        placeholder={"https://app.crisp.chat/website/…/inbox/session_…/\ntester@yourcompany.com\n@yourcompany.com"}
        aria-describedby="xqSkipHint"
      />
      <p className="meta" id="xqSkipHint">
        One per line: the link of a conversation in Crisp (the last column of the file), the email address a tester chats with, or @yourcompany.com for everyone
        at that address. The list is saved for next time.
      </p>
      <label className="chk" style={{ marginTop: 12 }}>
        <input
          type="checkbox"
          id="xqAi"
          checked={useAi && aiReady}
          disabled={busy || !aiReady}
          onChange={(e) => setUseAi(e.target.checked)}
          aria-describedby="xqAiHint"
        />{" "}
        Pull out each question and request for help with AI
      </label>
      <p className="meta" id="xqAiHint">
        {aiReady
          ? "The AI reads everything the customer wrote each time they got in touch, then lists each question and each request for help as a short English line with its topic, one row each. Greetings, thanks and chats that ask nothing are left out. It uses your AI key, not your Crisp quota."
          : "Add an AI key in Settings → AI to use this."}
      </p>
      {progress ? (
        <p className="meta" id="xqProgress" role="status" style={{ marginTop: 12 }}>
          {progress.total
            ? `The AI is sorting the questions… ${n(progress.sorted)} of ${n(progress.total)} done.`
            : `Reading Crisp… ${plural(progress.scanned, "conversation")} read, ${plural(progress.found, "question")} found so far.`}
        </p>
      ) : null}
      {result ? (
        <div className="ctx" id="xqResult" role="status" style={{ marginTop: 12 }}>
          <p>
            {summary(result)}
            {result.skipped ? ` ${plural(result.skipped, "test chat")} left out.` : ""}
            {result.stopped ? " You stopped it early, so the file has only what was read until then." : ""}
            {result.problem ? ` It stopped before the end, so the file has only what was read until then: ${result.problem}` : ""}
            {result.truncated ? ` It stopped at ${n(result.scanned)} conversations, the most one export reads: choose a shorter period for the rest.` : ""}
          </p>
          {result.lines ? (
            <p>
              <button type="button" className="lk" onClick={() => downloadText(result.name, result.csv)}>
                Download the file again
              </button>
            </p>
          ) : null}
        </div>
      ) : null}
      <p className="note">
        One row per time a customer contacted you: the date, their question, what they added later, the topic tag, the channel, who answered (bot, team or both)
        and a link to the conversation. With the AI, one row per question or request for help instead, next to what the customer wrote. Names, emails and phone
        numbers are left out. Messages are exported as the customers wrote them, except that an email's signature, legal footer and quoted earlier emails are
        cut off, and a collaborator code sent as "collab code 1234" is hidden.
      </p>
      <p className="note">
        Each conversation costs about one request of your Crisp plugin's daily quota (5,000 a day unless Crisp raised it), which the bot also needs to reply to
        customers. One export reads at most 3,000 conversations.
      </p>
    </Modal>
  );
}
