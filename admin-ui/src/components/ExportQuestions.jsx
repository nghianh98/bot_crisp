// "Export questions" on the Conversations page: read the conversations in Crisp and save what customers asked as a spreadsheet.
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.js";
import { n, plural } from "../lib/format.js";
import { downloadText, questionsCsv } from "../lib/questions.js";
import { get } from "../lib/store.js";
import { Btn, Modal } from "./ui.jsx";

// The periods the server accepts (src/questions.js → QUESTION_PERIODS)
const PERIODS = [
  [7, "Last 7 days"],
  [30, "Last 30 days"],
  [90, "Last 90 days"],
  [180, "Last 6 months"],
  [365, "Last 12 months"],
];

export function ExportQuestionsDialog() {
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null); // { scanned, found } while the server reads Crisp
  const [result, setResult] = useState(null); // { csv, name, found, scanned, stopped, truncated }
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
    try {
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
    } finally {
      setBusy(false);
      setProgress(null);
    }
    if (!open.current) return;
    rows.sort((a, b) => a.t - b.t);
    const name = `customer-questions-last-${days}-days-${new Date().toISOString().slice(0, 10)}.csv`;
    const csv = questionsCsv(rows, { website: last.website, utcOffset: get().S.meta.utcOffset });
    if (rows.length) downloadText(name, csv);
    setResult({ csv, name, found: rows.length, scanned: last.scanned, stopped: !problem && !!last.cursor, truncated: last.truncated, problem });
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
        Reads your conversations in Crisp and saves what customers asked as a spreadsheet (CSV) you can open in Google Sheets or Excel. It covers every channel and every conversation, also the ones your team answered without the bot.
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
      {progress ? (
        <p className="meta" id="xqProgress" role="status" style={{ marginTop: 12 }}>
          Reading Crisp… {plural(progress.scanned, "conversation")} read, {plural(progress.found, "question")} found so far.
        </p>
      ) : null}
      {result ? (
        <div className="ctx" id="xqResult" role="status" style={{ marginTop: 12 }}>
          <p>
            {result.found
              ? `${plural(result.found, "question")} from ${plural(result.scanned, "conversation")} saved as ${result.name}.`
              : `No customer messages in ${plural(result.scanned, "conversation")} for this period.`}
            {result.stopped ? " You stopped it early, so the file has only what was read until then." : ""}
            {result.problem ? ` It stopped before the end, so the file has only what was read until then: ${result.problem}` : ""}
            {result.truncated ? ` It stopped at ${n(result.scanned)} conversations, the most one export reads: choose a shorter period for the rest.` : ""}
          </p>
          {result.found ? (
            <p>
              <button type="button" className="lk" onClick={() => downloadText(result.name, result.csv)}>
                Download the file again
              </button>
            </p>
          ) : null}
        </div>
      ) : null}
      <p className="note">
        One row per time a customer contacted you: the date, their question, what they added later, the topic tag, the channel, who answered (bot, team or both) and a link to the conversation. Names, emails and phone numbers are left out; the messages are exported as the customers wrote them.
      </p>
      <p className="note">Each conversation costs about one request of your Crisp plugin's daily quota (5,000 a day unless Crisp raised it), which the bot also needs to reply to customers. One export reads at most 3,000 conversations.</p>
    </Modal>
  );
}
