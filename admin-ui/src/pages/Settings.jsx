// Settings: bot name, language, mode, product and help center, working hours, email, AI provider with its key and model, connections, backup. Plus the Change log page.
import { useEffect, useRef, useState } from "react";
import { Btn, Header, Modal, act, closeModal, confirmBox, openModal } from "../components/ui.jsx";
import { api } from "../lib/api.js";
import { fmtTime, pad, pick, tzLabel } from "../lib/format.js";
import { get, set, setS, useStore } from "../lib/store.js";
import { fail, toast } from "../lib/toast.js";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const TIMES = Array.from({ length: 49 }, (_, i) => `${pad(Math.floor(i / 2))}:${i % 2 ? "30" : "00"}`);
const MODES = [
  ["off", "Off", "The bot doesn't reply to anyone. Only your team answers customers."],
  ["offline", "When team is offline", "The bot only replies when nobody on the team is online in Crisp."],
  ["always", "Always on", "The bot replies to every message, even when the team is online."],
];
const EFFORT = [
  ["off", "Off"],
  ["low", "Low (recommended)"],
  ["medium", "Medium"],
  ["high", "High (smartest, slowest)"],
]; // the levels the bot accepts (config.js)
const IMAGES = [
  ["on", "The AI looks at them"],
  ["off", "Ignore them (the bot only sees the file name)"],
];
// The AI providers the bot can use (config.js → AI_PROVIDERS). Each keeps its own key and model; field = the setting that holds its model.
const PROVIDERS = {
  anthropic: {
    name: "Claude",
    tag: "by Anthropic",
    maker: "Anthropic",
    field: "claudeModel",
    sideField: "claudeSideModel",
    envVar: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-…",
    keysUrl: "https://platform.claude.com/settings/keys",
    keysText: "platform.claude.com/settings/keys",
    modelNote: "Only models that can reply in the structured format the bot needs are listed.",
  },
  openai: {
    name: "OpenAI",
    tag: "GPT models",
    maker: "OpenAI",
    field: "model",
    sideField: "sideModel",
    envVar: "OPENAI_API_KEY",
    placeholder: "sk-…",
    keysUrl: "https://platform.openai.com/api-keys",
    keysText: "platform.openai.com/api-keys",
    modelNote: "The bot needs one that supports the Responses API with structured output (most GPT models do).",
  },
};
const PROVIDER_IDS = Object.keys(PROVIDERS);
const setModels = (id, v) => set((s) => ({ models: { ...s.models, [id]: v } }));

/** "Mon-Fri 08:00-18:00" → { days: Set of 0..6, open, close } */
export function parseBH(s) {
  const m = String(s || "")
    .trim()
    .match(/^([A-Za-z,\- ]+)\s+(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const idx = (x) => DAYS.findIndex((d) => d.toLowerCase() === x.trim().slice(0, 3).toLowerCase());
  const days = new Set();
  for (const part of m[1]
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)) {
    const [a, b] = part.split("-").map(idx);
    if (a < 0 || b === -1) return null;
    if (b === undefined) days.add(a);
    else
      for (let d = a; ; d = (d + 1) % 7) {
        days.add(d);
        if (d === b) break;
      }
  }
  return { days, open: `${pad(m[2])}:${m[3]}`, close: `${pad(m[4])}:${m[5]}` };
}

export function buildBH(days, open, close) {
  const ds = [...days].sort((a, b) => a - b);
  if (!ds.length) return "";
  const parts = [];
  let start = ds[0];
  let prev = ds[0];
  for (const d of [...ds.slice(1), 99]) {
    if (d === prev + 1) {
      prev = d;
      continue;
    }
    parts.push(start === prev ? DAYS[start] : `${DAYS[start]}-${DAYS[prev]}`);
    start = prev = d;
  }
  return `${parts.join(",")} ${open}-${close}`;
}

/** Today's date (YYYY-MM-DD) in the team's time zone, `add` days from now */
const teamDate = (offset, add = 0) => new Date(Date.now() + (Number(offset) || 0) * 3600000 + add * 86400000).toISOString().slice(0, 10);
const DAY = 86400000;
const dateMs = (date) => Date.parse(`${date}T00:00:00Z`);
/** "2026-12-24" → "Thu 24 Dec" */
const dayLabel = (date) =>
  new Date(dateMs(date)).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
/** Saved days off ("2026-12-24,2026-12-25") that aren't over yet, oldest first */
const upcomingOff = (saved, offset) =>
  [
    ...new Set(
      String(saved || "")
        .split(",")
        .map((x) => x.trim())
    ),
  ]
    .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x) && x >= teamDate(offset))
    .sort();
/** Dates next to each other become one stretch: ["…-24", "…-25", "…-28"] → [["…-24", "…-25"], ["…-28"]] */
function stretches(dates) {
  const out = [];
  for (const x of dates) {
    const last = out.at(-1);
    if (last && dateMs(x) - dateMs(last.at(-1)) === DAY) last.push(x);
    else out.push([x]);
  }
  return out;
}

/** What is saved → what the page edits until Save settings */
function draftOf(S) {
  const s = S.settings;
  const bh = parseBH(s.businessHours) || { days: new Set(), open: "08:00", close: "24:00" };
  return {
    botName: s.botName,
    language: /^auto$/i.test(s.language) ? "auto" : s.language,
    mode: s.mode,
    days: [...bh.days],
    open: pick(TIMES, bh.open),
    close: pick(TIMES, bh.close),
    daysOff: upcomingOff(s.daysOff, s.utcOffset),
    utcOffset: pick(S.meta.utcOffsets, String(s.utcOffset)),
    supportEmail: s.supportEmail,
    product: s.product === "our product" ? "" : s.product,
    productDesc: s.productDesc,
    helpUrl: s.helpUrl,
    helpSections: s.helpSections,
    helpPages: s.helpPages,
    helpSelector: s.helpSelector,
    aiProvider: pick(PROVIDER_IDS, s.aiProvider),
    model: s.model,
    claudeModel: s.claudeModel,
    sideModel: s.sideModel || "",
    claudeSideModel: s.claudeSideModel || "",
    effort: pick(
      EFFORT.map((e) => e[0]),
      s.effort
    ),
    customerImages: pick(
      IMAGES.map((e) => e[0]),
      s.customerImages
    ),
  };
}

/* ------------------------------ AI providers: key + model ------------------------------ */

async function loadModels(id) {
  setModels(id, { loading: true });
  try {
    setModels(id, { list: (await api("/api/ai", { op: "models", provider: id })).models });
  } catch (e) {
    setModels(id, { error: `Couldn't load models: ${e.message}` });
  }
}

async function removeKey(id) {
  const { S } = get();
  const P = PROVIDERS[id];
  const text = S.ai?.[id]?.cloudflare
    ? `The bot goes back to the ${P.envVar} set in Cloudflare.`
    : S.settings.aiProvider === id
      ? "The bot uses this key now and no other one is set, so it stops answering customers until you add a key."
      : `The bot doesn't use ${P.name} right now, so nothing changes for customers.`;
  if (!(await confirmBox(`Remove the saved ${P.name} key?`, text, "Remove", true))) return;
  await api("/api/ai", { op: "removeKey", provider: id });
  setS(await api("/api/state"));
  setModels(id, undefined);
  toast("Key removed");
}

/** warn: the bot uses (or is about to use) this provider, so a missing key matters */
function KeyStatus({ id, warn }) {
  const { S } = useStore();
  const ai = S.ai?.[id];
  const P = PROVIDERS[id];
  if (ai?.from === "admin") {
    const who = [ai.by && `by ${ai.by}`, ai.at && fmtTime(ai.at)].filter(Boolean).join(", ");
    return (
      <>
        ✓ Key saved here: <code>{ai.hint}</code>
        {who ? ` (${who})` : ""}.{" "}
        <button type="button" className="lk" onClick={act(() => removeKey(id))}>
          Remove
        </button>
      </>
    );
  }
  if (ai?.from === "cloudflare") {
    return (
      <>
        ✓ Using <code>{P.envVar}</code> from Cloudflare (<code>{ai.hint}</code>). A key saved here replaces it.
      </>
    );
  }
  if (!warn) return <>No {P.name} key saved yet.</>;
  return (
    <>
      <b style={{ color: "var(--red)" }}>No key yet.</b> The bot can't answer customers with {P.name} until you add one.
    </>
  );
}

/** The model for small tasks: "same as the main model", or one from the list once the key's models are loaded (a text box before that) */
function SideModelBox({ id, value, onChange }) {
  const { models } = useStore();
  const M = models[id];
  const cur = value.trim();
  if (M?.list?.length) {
    const ids = M.list.map((m) => m.id);
    return (
      <div className="copy" style={{ maxWidth: 460 }}>
        <select className="in" id={`sm-${id}`} value={cur} onChange={(e) => onChange(e.target.value)}>
          <option value="">Same as the main model</option>
          {cur && !ids.includes(cur) ? <option value={cur}>{cur} (not available for this key)</option> : null}
          {M.list.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
            </option>
          ))}
        </select>
      </div>
    );
  }
  return (
    <div className="copy" style={{ maxWidth: 460 }}>
      <input
        className="in"
        id={`sm-${id}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        maxLength={60}
        spellCheck={false}
        placeholder="Same as the main model"
      />
    </div>
  );
}

/** A provider's model field: a list once its key's models are loaded, a text box before that */
function ModelBox({ id, value, onChange }) {
  const { S, models } = useStore();
  const P = PROVIDERS[id];
  const M = models[id];
  const hasKey = !!S.ai?.[id]?.from;
  const cur = value.trim() || S.settings[P.field];
  if (M?.list?.length) {
    const ids = M.list.map((m) => m.id);
    return (
      <>
        <div className="copy" style={{ maxWidth: 460 }}>
          <select className="in" id={`md-${id}`} value={cur} onChange={(e) => onChange(e.target.value)}>
            {ids.includes(cur) ? null : <option value={cur}>{cur} (not available for this key)</option>}
            {M.list.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
              </option>
            ))}
          </select>
          <Btn className="btn" onClick={() => loadModels(id)}>
            Reload
          </Btn>
        </div>
        <p className="meta">
          {ids.length} models this key can use, newest first. {P.modelNote}
        </p>
      </>
    );
  }
  const note = M?.loading ? "Loading the models your key can use…" : M?.error ? M.error : hasKey ? "" : "Add a key above to choose from the models it can use.";
  return (
    <>
      <div className="copy" style={{ maxWidth: 460 }}>
        <input className="in" id={`md-${id}`} value={value} onChange={(e) => onChange(e.target.value)} maxLength={60} spellCheck={false} />
        {hasKey && !M?.loading ? (
          <Btn className="btn" onClick={() => loadModels(id)}>
            Load models
          </Btn>
        ) : null}
      </div>
      {note ? <p className="meta">{note}</p> : null}
    </>
  );
}

/**
 * One AI provider: the radio that makes the bot use it (applied by Save settings), and its own key and model.
 * The provider the page has picked is always open; the other one folds to one line, so its key and model stay within reach.
 */
function ProviderCard({ id, d, setD }) {
  const { S, models } = useStore();
  const P = PROVIDERS[id];
  const ai = S.ai?.[id] || {};
  const inUse = S.settings.aiProvider === id; // the bot uses it now (saved)
  const picked = d.aiProvider === id; // chosen on this page
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [ws, setWs] = useState(ai.workspace || "");
  const [wsOpen, setWsOpen] = useState(!!ai.workspace);
  const shown = picked || open;
  const other = PROVIDERS[S.settings.aiProvider]?.name;

  // List the key's models the first time the card is opened
  useEffect(() => {
    if (shown && ai.from && !models[id]) loadModels(id);
  }, [shown, ai.from, !models[id]]);
  // The workspace ID box follows the saved key: after a key is saved or removed it shows what is stored, not what was typed before
  useEffect(() => {
    setWs(ai.workspace || "");
    setWsOpen(!!ai.workspace);
  }, [ai.from, ai.workspace]);

  const saveProviderKey = async () => {
    const k = key.trim();
    if (!k) throw new Error("Paste the key first");
    let r;
    try {
      r = await api("/api/ai", { op: "saveKey", provider: id, key: k, workspace: ws.trim() });
    } catch (e) {
      if (e.code === "workspace") setWsOpen(true); // the key needs a workspace ID: show that box
      throw e;
    }
    setS(await api("/api/state"));
    setModels(id, r.models ? { list: r.models } : { error: r.warning });
    setKey("");
    toast(r.warning || `Key saved and checked with ${P.maker}`);
  };
  const saveWorkspace = async () => {
    const r = await api("/api/ai", { op: "saveWorkspace", provider: id, workspace: ws.trim() });
    setS({ ai: r.ai });
    setModels(id, { list: r.models });
    toast(ws.trim() ? "Workspace ID saved and checked with Anthropic" : "Workspace ID removed");
  };

  return (
    <div className={`prov${picked ? " on" : ""}`} id={`prov-${id}`}>
      <div className="prov-h">
        <label className="prov-pick">
          <input type="radio" name="aiProvider" value={id} checked={picked} onChange={() => setD((cur) => ({ ...cur, aiProvider: id }))} />
          <span>
            <b>
              {P.name} <span className="muted">{P.tag}</span>
            </b>
            <small>{ai.from ? `Key ${ai.hint} · model ${S.settings[P.field]}` : "No key yet"}</small>
          </span>
        </label>
        <span className="prov-st">
          {inUse ? <span className="chip c-answer">In use</span> : null}
          {picked && !inUse ? <span className="chip c-ask">Not saved yet</span> : null}
        </span>
        {picked ? null : (
          <button type="button" className="lk" aria-expanded={open} aria-controls={`prov-b-${id}`} onClick={() => setOpen(!open)}>
            {open ? "Hide" : ai.from ? "Edit" : "Add key"}
          </button>
        )}
      </div>
      {picked && !inUse ? (
        <p className="prov-note" role="status">
          {ai.from
            ? `The bot still uses ${other}. To see how ${P.name} answers first, set AI to "try: ${P.name}" in Test the bot. Save settings makes the switch: ${P.name} gets one test request, and the bot only switches if it answers.`
            : `The bot still uses ${other}. Add a ${P.name} API key below, then click Save settings.`}
        </p>
      ) : null}
      {shown ? (
        <div className="prov-b" id={`prov-b-${id}`}>
          <div className="fr">
            <label htmlFor={`ak-${id}`}>
              API key
              <small>
                Create one at{" "}
                <a href={P.keysUrl} target="_blank" rel="noopener">
                  {P.keysText}
                </a>
                . It's checked with {P.maker} before saving and is never shown again in full.
              </small>
            </label>
            <div>
              <p className="meta" style={{ margin: "0 0 8px" }}>
                <KeyStatus id={id} warn={inUse || picked} />
              </p>
              <div className="copy">
                <input
                  className="in"
                  id={`ak-${id}`}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={300}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder={ai.from ? "Paste a new key to replace it" : P.placeholder}
                />
                <Btn className="btn" onClick={saveProviderKey}>
                  Save key
                </Btn>
              </div>
              {id !== "anthropic" ? null : ai.from === "cloudflare" ? (
                ai.workspace ? (
                  <p className="meta">
                    Workspace ID from Cloudflare (<code>ANTHROPIC_WORKSPACE_ID</code>): <code>{ai.workspace}</code>
                  </p>
                ) : null
              ) : (
                <div className="wsid">
                  {wsOpen ? (
                    <>
                      <label className="fl" htmlFor="wsid">
                        Workspace ID
                      </label>
                      <div className="copy">
                        <input
                          className="in"
                          id="wsid"
                          value={ws}
                          onChange={(e) => setWs(e.target.value)}
                          maxLength={80}
                          spellCheck={false}
                          placeholder="wrkspc_…"
                          aria-describedby="wsHint"
                        />
                        {ai.from === "admin" ? (
                          <Btn className="btn" onClick={saveWorkspace}>
                            Save workspace
                          </Btn>
                        ) : null}
                      </div>
                      <p className="meta" id="wsHint">
                        Only for a key that works in several workspaces: Claude then has to be told which one to use. The ID is in Claude Console → Workspaces.
                        Leave it empty for a key created for one workspace.
                        {ai.from === "admin" ? "" : " It is saved together with the key."}
                      </p>
                    </>
                  ) : (
                    <button type="button" className="lk" onClick={() => setWsOpen(true)}>
                      My key isn't tied to one workspace
                    </button>
                  )}
                </div>
              )}
              {id === "anthropic" ? (
                <p className="note">
                  For a bot the whole team relies on, a service account key is safer than a personal key: a personal key stops working when its owner leaves the
                  Claude organization. A key with an expiry date stops the bot on that date.
                </p>
              ) : null}
            </div>
          </div>
          <div className="fr">
            <label htmlFor={`md-${id}`}>
              Model<small>Only models your key can use are listed. Click Save settings to switch.</small>
              {S.sources[P.field] === "cloudflare" ? <small>Currently read from a Cloudflare variable; saving here uses the new value instead.</small> : null}
            </label>
            <div>
              <ModelBox id={id} value={d[P.field]} onChange={(v) => setD((cur) => ({ ...cur, [P.field]: v }))} />
            </div>
          </div>
          <div className="fr">
            <label htmlFor={`sm-${id}`}>
              Model for small tasks
              <small>
                Picking the help center articles for a question and tagging a resolved chat. These are short and need no thinking, so a small, cheap model does
                them well. Replies to customers always use the model above.
              </small>
            </label>
            <div>
              <SideModelBox id={id} value={d[P.sideField]} onChange={(v) => setD((cur) => ({ ...cur, [P.sideField]: v }))} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* --------------------------------- Restore --------------------------------- */

function RestoreDialog({ data }) {
  const parts = get().S.meta.restoreSections;
  const all = Object.keys(parts);
  // Nothing is ticked at first: a ticked part replaces what the bot has now, so restoring each part is a choice
  const [ticked, setTicked] = useState([]);
  const when = data.exportedAt ? fmtTime(Date.parse(data.exportedAt)) : "an unknown date";
  const go = async () => {
    if (!ticked.length) throw new Error("Tick at least one part");
    await api("/api/import", { data, sections: all.filter((k) => ticked.includes(k)) });
    closeModal();
    toast("Restored. Reloading…");
    setTimeout(() => location.reload(), 900);
  };
  return (
    <Modal
      title="Restore from backup"
      footer={
        <>
          <button className="btn" value="close">
            Cancel
          </button>
          <Btn className="btn pri danger" disabled={!ticked.length} onClick={go}>
            Restore
          </Btn>
        </>
      }
    >
      <p style={{ margin: "0 0 12px" }}>
        Backup from {when}. Tick the parts to restore. Each ticked part <b>replaces</b> what this bot has now; unticked parts stay as they are.
      </p>
      <button type="button" className="btn sm" onClick={() => setTicked(ticked.length === all.length ? [] : all)}>
        {ticked.length === all.length ? "Untick all" : "Tick all"}
      </button>
      <div className="checks" id="impParts" style={{ gridTemplateColumns: "1fr" }}>
        {Object.entries(parts).map(([k, label]) => (
          <label className="chk" key={k}>
            <input
              type="checkbox"
              value={k}
              checked={ticked.includes(k)}
              onChange={(e) => setTicked(e.target.checked ? [...ticked, k] : ticked.filter((x) => x !== k))}
            />{" "}
            {label}
          </label>
        ))}
      </div>
      <p className="note">
        Setting up a bot for another product? Tick everything except "Product and knowledge sources" and "Snippets" to bring over only how the bot behaves.
        Download a backup of the current setup first.
      </p>
    </Modal>
  );
}

async function restoreFrom(file) {
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    toast("Couldn't read that file. Choose a .json file from the Download backup button.", { err: true });
    return;
  }
  openModal(<RestoreDialog data={data} />);
}

/* ---------------------------------- Page ---------------------------------- */

export default function Settings() {
  const { S } = useStore();
  const s = S.settings;
  const [d, setD] = useState(() => draftOf(S));
  const [off, setOff] = useState({ from: "", to: "" }); // the dates being added under Days off
  const [busyLabel, setBusyLabel] = useState("Saving…"); // what the Save settings button says while it works
  const hook = useRef(null);
  const file = useRef(null);
  const up = (k) => (e) => setD((cur) => ({ ...cur, [k]: e.target.value }));

  // Bot mode switched in the box above the menu: show it here too
  useEffect(() => setD((cur) => ({ ...cur, mode: s.mode })), [s.mode]);
  const bh = buildBH(new Set(d.days), d.open, d.close);
  const src = (k) => (S.sources[k] === "cloudflare" ? <small>Currently read from a Cloudflare variable; saving here uses the new value instead.</small> : null);
  const timeSel = (id, k) => (
    <select className="in" id={id} style={{ width: "auto" }} value={d[k]} onChange={up(k)}>
      {TIMES.map((t) => (
        <option key={t}>{t}</option>
      ))}
    </select>
  );
  const toggleDay = (i) => setD((cur) => ({ ...cur, days: cur.days.includes(i) ? cur.days.filter((x) => x !== i) : [...cur.days, i] }));
  // Days off: whole dates the team doesn't work (a holiday, a sudden day off). Kept in the draft until Save settings, like the rest.
  const today = teamDate(d.utcOffset);
  const addOff = (dates) => {
    const next = [...new Set([...d.daysOff, ...dates])].filter((x) => x >= today).sort();
    if (next.length > S.meta.maxDaysOff) throw new Error(`Up to ${S.meta.maxDaysOff} days off. Remove some first.`);
    setD((cur) => ({ ...cur, daysOff: next }));
  };
  const addRange = () => {
    if (!off.from) throw new Error("Pick the date first");
    const end = off.to > off.from ? off.to : off.from;
    const dates = [];
    for (let ms = dateMs(off.from); ms <= dateMs(end) && dates.length <= S.meta.maxDaysOff; ms += DAY) dates.push(new Date(ms).toISOString().slice(0, 10));
    addOff(dates);
    setOff({ from: "", to: "" });
  };
  const dropOff = (dates) => setD((cur) => ({ ...cur, daysOff: cur.daysOff.filter((x) => !dates.includes(x)) }));
  // What the bot is telling customers right now. It follows the SAVED settings, so it is hidden while there are unsaved changes here.
  const team = S.team;
  const savedDraft = draftOf(S);
  const hoursSaved = ["days", "open", "close", "daysOff", "utcOffset"].every((k) => JSON.stringify(d[k]) === JSON.stringify(savedDraft[k]));

  // The provider and the model the bot will use after Save settings. When either changes, the server sends that AI one test request before saving.
  const nextModel = d[PROVIDERS[d.aiProvider].field].trim() || s[PROVIDERS[d.aiProvider].field];
  const aiChanged = d.aiProvider !== s.aiProvider || nextModel !== s[PROVIDERS[s.aiProvider].field];
  const save = async () => {
    if (bh && d.open >= d.close) throw new Error("The end time must be after the start time");
    setBusyLabel(aiChanged ? "Testing the AI…" : "Saving…");
    const settings = {
      botName: d.botName,
      language: d.language,
      mode: d.mode,
      businessHours: bh,
      daysOff: d.daysOff.filter((x) => x >= today).join(","),
      utcOffset: d.utcOffset,
      supportEmail: d.supportEmail.trim(),
      product: d.product.trim(),
      productDesc: d.productDesc.trim(),
      helpUrl: d.helpUrl.trim().replace(/\/+$/, ""),
      helpSections: d.helpSections.trim(),
      helpPages: d.helpPages
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join("\n"),
      helpSelector: d.helpSelector.trim(),
      aiProvider: d.aiProvider,
      model: d.model.trim() || s.model, // an emptied model box keeps the saved model
      claudeModel: d.claudeModel.trim() || s.claudeModel,
      sideModel: d.sideModel.trim(), // empty = the main model does the small tasks too
      claudeSideModel: d.claudeSideModel.trim(),
      effort: d.effort,
      customerImages: d.customerImages,
    };
    const switched = d.aiProvider !== s.aiProvider;
    const r = await api("/api/settings", { settings });
    setS(r);
    setD(draftOf({ ...S, ...r }));
    if (switched) setS(await api("/api/state")); // the "AI key" line under Secret keys follows the provider
    toast(
      r.helpSync
        ? "Settings saved. The help center is syncing again: see progress on the Knowledge page."
        : switched
          ? `Settings saved. The bot now answers with ${PROVIDERS[d.aiProvider].name}: try it in Test the bot.`
          : "Settings saved"
    );
  };
  const copyHook = async () => {
    try {
      await navigator.clipboard.writeText(S.webhookUrl);
      toast("Webhook link copied");
    } catch {
      hook.current.select();
      toast("Press Ctrl+C (or Cmd+C) to copy");
    }
  };
  const customLanguage = !["English", "auto"].includes(d.language);

  return (
    <>
      <Header title="Settings" desc="Changes reach real customers within about a minute." />
      <section className="sec">
        <h2>Bot</h2>
        <div className="form">
          <div className="fr">
            <label htmlFor="bn">
              Bot name<small>Customers see this name in the chat</small>
              {src("botName")}
            </label>
            <input className="in" id="bn" value={d.botName} onChange={up("botName")} maxLength={40} />
          </div>
          <div className="fr">
            <label htmlFor="lg">Reply language{src("language")}</label>
            <select className="in" id="lg" value={d.language} onChange={up("language")}>
              <option value="English">Always reply in English</option>
              <option value="auto">Match the customer's language</option>
              {customLanguage ? <option value={d.language}>{d.language}</option> : null}
            </select>
          </div>
          <div className="fr">
            <div className="lb">Mode</div>
            <div className="radios">
              {MODES.map(([v, t, text]) => (
                <label className="radio" key={v}>
                  <input type="radio" name="mode" value={v} checked={d.mode === v} onChange={() => setD({ ...d, mode: v })} />
                  <div>
                    <b>{t}</b>
                    <span>{text}</span>
                  </div>
                </label>
              ))}
            </div>
          </div>
        </div>
      </section>
      <section className="sec">
        <h2>Product</h2>
        <div className="form">
          <div className="fr">
            <label htmlFor="pn">
              Product name<small>The app or service the bot supports</small>
              {src("product")}
            </label>
            <input className="in" id="pn" value={d.product} onChange={up("product")} maxLength={60} placeholder="My App" />
          </div>
          <div className="fr">
            <label htmlFor="pd">
              About the product
              <small>What it does and who the customers are, plus anything the bot must always know. The bot reads this before every reply.</small>
              {src("productDesc")}
            </label>
            <textarea
              className="in"
              id="pd"
              rows={4}
              maxLength={1000}
              value={d.productDesc}
              onChange={up("productDesc")}
              placeholder="My App helps … Customers are …"
            />
          </div>
          <div className="fr">
            <label htmlFor="hu">
              Help center link
              <small>The bot reads every article listed in the site's sitemap (found automatically). Leave empty if you don't have a help center yet.</small>
              {src("helpUrl")}
            </label>
            <input className="in" id="hu" type="url" value={d.helpUrl} onChange={up("helpUrl")} maxLength={200} placeholder="https://help.example.com" />
          </div>
          <div className="fr">
            <label htmlFor="hs">
              Help center sections
              <small>Only read articles under these paths, separated by commas (for example docs,faq). Leave empty to read the whole site.</small>
              {src("helpSections")}
            </label>
            <input className="in" id="hs" value={d.helpSections} onChange={up("helpSections")} maxLength={200} placeholder="docs,faq" />
          </div>
          <div className="fr">
            <label htmlFor="hp">
              Help center pages
              <small>Optional. One article link per line. Use it when the help center has no sitemap, or to add articles the sitemap misses.</small>
              {src("helpPages")}
            </label>
            <textarea
              className="in"
              id="hp"
              rows={3}
              maxLength={40000}
              spellCheck={false}
              value={d.helpPages}
              onChange={up("helpPages")}
              placeholder="https://help.example.com/articles/getting-started"
            />
          </div>
          <div className="fr">
            <label htmlFor="hc">
              Article content area
              <small>
                Advanced, optional. The bot finds the article text by itself on most help centers. If it picks up menus or misses text, enter the CSS selector
                of the article body, for example .article-body.
              </small>
              {src("helpSelector")}
            </label>
            <input className="in" id="hc" value={d.helpSelector} onChange={up("helpSelector")} maxLength={120} spellCheck={false} placeholder=".article-body" />
          </div>
        </div>
      </section>
      <section className="sec">
        <h2>Support team</h2>
        <div className="form">
          <div className="fr">
            <label htmlFor="tz">
              Time zone<small>Your team's time zone. Working hours, reports and "the team is back at…" use it.</small>
              {src("utcOffset")}
            </label>
            <select className="in" id="tz" style={{ width: "auto" }} value={d.utcOffset} onChange={up("utcOffset")}>
              {S.meta.utcOffsets.map((o) => (
                <option key={o} value={o}>
                  {tzLabel(o)}
                </option>
              ))}
            </select>
          </div>
          <div className="fr">
            <div className="lb">
              Working hours<small>In your team's time zone. Outside these hours the bot tells customers when the team is back.</small>
              {src("businessHours")}
            </div>
            <div>
              <div className="days" role="group" aria-label="Working days">
                {DAYS.map((day, i) => (
                  <label key={day}>
                    <input type="checkbox" value={i} checked={d.days.includes(i)} onChange={() => toggleDay(i)} />
                    <span>{day}</span>
                  </label>
                ))}
              </div>
              <div className="times">
                From {timeSel("bo", "open")} to {timeSel("bc", "close")}
              </div>
              {!bh ? (
                <p className="meta" id="bhx">
                  No days selected: the bot won't tell customers your working hours.
                </p>
              ) : !hoursSaved ? (
                <p className="meta" id="bhx">
                  Save settings to see what the bot tells customers now.
                </p>
              ) : team ? (
                <p className="teamnow" id="bhx">
                  <span className={`dot${team.open ? "" : " off"}`} aria-hidden="true" />
                  {team.open
                    ? "Right now: within working hours."
                    : `Right now: ${team.dayOff ? "day off" : "outside working hours"}. The bot tells customers the team is back ${team.at}.`}
                </p>
              ) : null}
            </div>
          </div>
          <div className="fr">
            <div className="lb">
              Days off
              <small>
                Dates the team doesn't work, like a public holiday or a sudden day off. On those dates the bot treats the whole day as outside working hours.
                Past dates remove themselves.
              </small>
              {src("daysOff")}
            </div>
            <div>
              <div className="times" style={{ marginTop: 0 }}>
                <button type="button" className="btn" disabled={d.daysOff.includes(today)} onClick={act(() => addOff([today]))}>
                  Off today
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={d.daysOff.includes(teamDate(d.utcOffset, 1))}
                  onClick={act(() => addOff([teamDate(d.utcOffset, 1)]))}
                >
                  Off tomorrow
                </button>
              </div>
              <div className="times">
                <label htmlFor="dof">Other dates: from</label>
                <input
                  className="in"
                  type="date"
                  id="dof"
                  style={{ width: "auto" }}
                  min={today}
                  value={off.from}
                  onChange={(e) => setOff({ ...off, from: e.target.value })}
                />
                <label htmlFor="dot">to</label>
                <input
                  className="in"
                  type="date"
                  id="dot"
                  style={{ width: "auto" }}
                  min={off.from || today}
                  value={off.to}
                  onChange={(e) => setOff({ ...off, to: e.target.value })}
                  aria-describedby="doth"
                />
                <button type="button" className="btn" onClick={act(addRange)}>
                  Add
                </button>
              </div>
              <p className="meta" id="doth">
                Leave "to" empty for a single day.
              </p>
              {d.daysOff.length ? (
                <div className="offs" id="offs">
                  {stretches(d.daysOff).map((g) => (
                    <span className="chip" key={g[0]}>
                      {g.length > 1 ? `${dayLabel(g[0])} to ${dayLabel(g.at(-1))} (${g.length} days)` : dayLabel(g[0])}
                      {g.includes(today) ? " · today" : ""}
                      <button
                        type="button"
                        onClick={() => dropOff(g)}
                        aria-label={`Remove ${g.length > 1 ? `${dayLabel(g[0])} to ${dayLabel(g.at(-1))}` : dayLabel(g[0])}`}
                      >
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="meta" id="offs">
                  No days off planned.
                </p>
              )}
            </div>
          </div>
          <div className="fr">
            <label htmlFor="em">
              Support email<small>The bot suggests this email when it hands off</small>
              {src("supportEmail")}
            </label>
            <input className="in" id="em" type="email" value={d.supportEmail} onChange={up("supportEmail")} maxLength={120} placeholder="support@…" />
          </div>
        </div>
      </section>
      <section className="sec">
        <h2>AI</h2>
        <p className="hint">
          Choose which AI writes the bot's replies. Each one keeps its own key and model, so you can switch, and switch back, without setting anything up again.
        </p>
        <div className="provs" role="radiogroup" aria-label="AI that writes the replies">
          {PROVIDER_IDS.map((id) => (
            <ProviderCard key={id} id={id} d={d} setD={setD} />
          ))}
        </div>
        <div className="form" style={{ marginTop: 10 }}>
          <div className="fr">
            <label htmlFor="ef">
              Reasoning effort
              <small>
                How long the AI thinks before it answers. Higher is smarter on hard questions and slower. High needs "Long thinking time" to be ready (see
                Status below); without it the bot uses Medium.
                {d.aiProvider === "anthropic" ? " Claude always thinks a little before it answers, so Off works like Low." : ""}
              </small>
            </label>
            <select className="in" id="ef" style={{ width: "auto" }} value={d.effort} onChange={up("effort")}>
              {EFFORT.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <div className="fr">
            <label htmlFor="ci">
              Images from customers
              <small>
                Screenshots and photos customers send in the chat. The AI looks at the newest few with each reply, which adds a little AI cost per image. Try it
                with "Attach a screenshot" in Test the bot.
              </small>
            </label>
            <select className="in" id="ci" style={{ width: "auto" }} value={d.customerImages} onChange={up("customerImages")}>
              {IMAGES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>
      <div className="savebar">
        <p className="meta">You can also switch the bot mode from the box above the menu.</p>
        <Btn className="btn pri" onClick={save} busyText={busyLabel}>
          Save settings
        </Btn>
      </div>

      <section className="sec">
        <h2>Crisp connection</h2>
        <div className="form">
          <div className="fr">
            <label htmlFor="wh">
              Webhook link<small>Paste into Crisp Marketplace → your plugin → Settings → Events</small>
            </label>
            <div className="copy">
              <input className="in" id="wh" value={S.webhookUrl} readOnly ref={hook} />
              <button type="button" className="btn" onClick={copyHook}>
                Copy
              </button>
            </div>
          </div>
          <div className="fr">
            <div className="lb">
              Secret keys<small>Crisp keys: Cloudflare → this Worker → Settings → Variables and secrets. AI key: the AI section above.</small>
            </div>
            <div className="rows">
              {S.health.map((h) => (
                <div className="row" key={h.label}>
                  <span className={`st ${h.ok ? "ok" : "bad"}`} aria-hidden="true">
                    {h.ok ? "✓" : "!"}
                  </span>
                  <div className="grow">
                    <p className="t">{h.label}</p>
                    <p className="sub">{h.ok ? h.detail || "Set" : h.fix}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
      <section className="sec">
        <h2>Backup</h2>
        <div className="form">
          <div className="fr">
            <div className="lb">
              All bot settings
              <small>
                Snippets, guidance, writing style, escalation, tags, settings and the list of articles that are off. When restoring you choose which parts to
                bring back, so one bot's setup can start another product's bot.
              </small>
            </div>
            <div className="toolbar" style={{ margin: 0 }}>
              <a className="btn" href="/api/export" download>
                Download backup
              </a>
              <button type="button" className="btn" onClick={() => file.current.click()}>
                Restore from file
              </button>
              <input
                type="file"
                id="impf"
                accept="application/json,.json"
                hidden
                ref={file}
                onChange={(e) => {
                  const f = e.target.files[0];
                  e.target.value = ""; // the same file can be chosen again
                  restoreFrom(f);
                }}
              />
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

/* -------------------------------- Change log -------------------------------- */

export function Changelog() {
  const { S } = useStore();
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    api("/api/state")
      .then((r) => {
        if (!live) return;
        setS({ changelog: r.changelog });
        setLoaded(true);
      })
      .catch(fail);
    return () => {
      live = false;
    };
  }, []);
  if (!loaded) {
    return (
      <>
        <Header title="Change log" />
        <p className="loading">Loading…</p>
      </>
    );
  }
  return (
    <>
      <Header title="Change log" desc="Who changed what in the admin, newest first. Names come from the Your name field at sign-in." />
      <section className="sec">
        {S.changelog.length ? (
          <table className="tbl">
            <thead>
              <tr>
                <th style={{ width: 120 }}>Time</th>
                <th style={{ width: 140 }}>Changed by</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {S.changelog.map((c, i) => (
                <tr key={i}>
                  <td className="num" style={{ textAlign: "left" }}>
                    {fmtTime(c.t)}
                  </td>
                  <td>{c.who}</td>
                  <td>{c.what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="rows">
            <div className="empty">No changes yet.</div>
          </div>
        )}
      </section>
    </>
  );
}
