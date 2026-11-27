// Settings → AI: the providers the bot can use, each with its own key and model.
import { useEffect, useState } from "react";
import { Btn, act, confirmBox } from "../../components/ui.jsx";
import { api } from "../../lib/api.js";
import { fmtTime } from "../../lib/format.js";
import { get, set, setS, useStore } from "../../lib/store.js";
import { toast } from "../../lib/toast.js";

// The AI providers the bot can use (config.js → AI_PROVIDERS). Each keeps its own key and model; field = the setting that holds its model.
export const PROVIDERS = {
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
export const PROVIDER_IDS = Object.keys(PROVIDERS);
const setModels = (id, v) => set((s) => ({ models: { ...s.models, [id]: v } }));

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
export function ProviderCard({ id, d, setD }) {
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
