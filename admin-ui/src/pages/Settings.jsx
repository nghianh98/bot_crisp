// Settings: bot name, language, mode, product and help center, working hours, email, AI provider with its key and model, connections, backup.
// The bigger parts live in ./settings/: Ai.jsx (providers), Hours.jsx (working hours, days off), Backup.jsx. The Change log page is ./settings/Changelog.jsx.
import { useEffect, useRef, useState } from "react";
import { Btn, Header } from "../components/ui.jsx";
import { api } from "../lib/api.js";
import { pick, tzLabel } from "../lib/format.js";
import { setS, useStore } from "../lib/store.js";
import { toast } from "../lib/toast.js";
import { PROVIDERS, PROVIDER_IDS, ProviderCard } from "./settings/Ai.jsx";
import { Backup } from "./settings/Backup.jsx";
import { DaysOff, TIMES, WorkingHours, buildBH, parseBH, teamDate, upcomingOff } from "./settings/Hours.jsx";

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

/* ---------------------------------- Page ---------------------------------- */

export default function Settings() {
  const { S } = useStore();
  const s = S.settings;
  const [d, setD] = useState(() => draftOf(S));
  const [busyLabel, setBusyLabel] = useState("Saving…"); // what the Save settings button says while it works
  const hook = useRef(null);
  const up = (k) => (e) => setD((cur) => ({ ...cur, [k]: e.target.value }));

  // Bot mode switched in the box above the menu: show it here too
  useEffect(() => setD((cur) => ({ ...cur, mode: s.mode })), [s.mode]);
  const bh = buildBH(new Set(d.days), d.open, d.close);
  const src = (k) => (S.sources[k] === "cloudflare" ? <small>Currently read from a Cloudflare variable; saving here uses the new value instead.</small> : null);
  const today = teamDate(d.utcOffset);
  // The working-hours note follows the SAVED settings, so it is hidden while there are unsaved changes to the hours.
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
          <WorkingHours d={d} setD={setD} bh={bh} saved={hoursSaved} note={src("businessHours")} />
          <DaysOff d={d} setD={setD} note={src("daysOff")} />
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
      <Backup />
    </>
  );
}
