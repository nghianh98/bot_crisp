// "Export questions": turn the rows the server read from Crisp (src/questions.js) into a CSV file for Google Sheets or Excel.
// With the AI option, one line per question or request the AI found in them (asksCsv).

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

/** Link to a conversation in Crisp's inbox */
export const crispLink = (website, sid) =>
  website && sid ? `https://app.crisp.chat/website/${encodeURIComponent(website)}/inbox/${encodeURIComponent(sid)}/` : "";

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
    crispLink(website, r.sid),
  ]);
  return toCsv([QUESTION_COLUMNS, ...lines]);
}

const KIND = { question: "Question", request: "Help request" };

export const ASK_COLUMNS = [
  "Date",
  "Type",
  "Question or request",
  "Topic",
  "What the customer wrote",
  "Channel",
  "Answered by",
  "Resolved",
  "Country",
  "Other segments",
  "Conversation in Crisp",
];

/** rows from /api/questions (oldest first) and what the AI found in each one (asks[i]: [{ kind, text, cat }]; [] = nothing asked; null = not sorted)
    → CSV text with one line per question or request for help. Contacts that asked nothing are left out. A contact the AI didn't sort keeps one
    line with what the customer wrote, so nothing is lost. tags: [{ key, label }], for the topic names. */
export function asksCsv(rows, asks, { website, utcOffset = 0, tags = [] } = {}) {
  const topic = (key, fallback) => tags.find((t) => t.key === key)?.label || fallback || "";
  const lines = [];
  rows.forEach((r, i) => {
    const line = (type, text, topicName) => [
      localStamp(r.t, utcOffset),
      type,
      text,
      topicName,
      [r.q, ...(r.more || [])].filter(Boolean).join("\n\n"),
      CHANNEL[r.origin] || r.origin || "",
      BY[r.by] || "",
      r.resolved ? "Yes" : "No",
      r.country || "",
      r.segments || "",
      crispLink(website, r.sid),
    ];
    const found = asks?.[i];
    if (!Array.isArray(found)) lines.push(line("Not sorted by AI", "", r.topic || ""));
    else for (const a of found) lines.push(line(KIND[a.kind] || KIND.question, a.text, topic(a.cat, r.topic)));
  });
  return toCsv([ASK_COLUMNS, ...lines]);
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
