// "Export questions": turn the rows the server read from Crisp (src/questions.js) into a CSV file for Google Sheets or Excel.

/** One CSV cell. Customers wrote this text, so a cell that a spreadsheet would run as a formula (=, +, -, @) is made plain text with a leading apostrophe. */
export function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows of cells → CSV text. It starts with a byte-order mark so Excel reads accents and emoji correctly. */
export const toCsv = (rows) => `﻿${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;

const BY = { bot: "Bot", team: "Team", both: "Bot, then team", none: "No reply yet" };
const CHANNEL = { chat: "Chat", email: "Email" };

/** "2026-11-26 20:03" in the team's time zone */
export const localStamp = (t, utcOffset = 0) => new Date(t + (Number(utcOffset) || 0) * 3600000).toISOString().slice(0, 16).replace("T", " ");

export const QUESTION_COLUMNS = [
  "Date",
  "Question",
  "Follow-up messages",
  "Topic",
  "Channel",
  "Answered by",
  "Resolved",
  "Country",
  "Other segments",
  "Conversation in Crisp",
];

/** rows from /api/questions (oldest first) → CSV text, one line per time a customer contacted support */
export function questionsCsv(rows, { website, utcOffset = 0 } = {}) {
  const lines = rows.map((r) => [
    localStamp(r.t, utcOffset),
    r.q,
    (r.more || []).join("\n\n"),
    r.topic || "",
    CHANNEL[r.origin] || r.origin || "",
    BY[r.by] || "",
    r.resolved ? "Yes" : "No",
    r.country || "",
    r.segments || "",
    website && r.sid ? `https://app.crisp.chat/website/${encodeURIComponent(website)}/inbox/${encodeURIComponent(r.sid)}/` : "",
  ]);
  return toCsv([QUESTION_COLUMNS, ...lines]);
}

/** Save text as a file from the browser */
export function downloadText(name, text, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
