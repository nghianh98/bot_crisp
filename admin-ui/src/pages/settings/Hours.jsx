// Settings → Support team: working hours and days off.
import { useState } from "react";
import { act } from "../../components/ui.jsx";
import { pad } from "../../lib/format.js";
import { useStore } from "../../lib/store.js";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const TIMES = Array.from({ length: 49 }, (_, i) => `${pad(Math.floor(i / 2))}:${i % 2 ? "30" : "00"}`);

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
export const teamDate = (offset, add = 0) => new Date(Date.now() + (Number(offset) || 0) * 3600000 + add * 86400000).toISOString().slice(0, 10);
const DAY = 86400000;
const dateMs = (date) => Date.parse(`${date}T00:00:00Z`);
/** "2026-12-24" → "Thu 24 Dec" */
const dayLabel = (date) =>
  new Date(dateMs(date)).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
/** Saved days off ("2026-12-24,2026-12-25") that aren't over yet, oldest first */
export const upcomingOff = (saved, offset) =>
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

/** The "Working hours" row. bh: the hours as saved text ("" = no days); saved: nothing here differs from what is saved; note: the "read from Cloudflare" line */
export function WorkingHours({ d, setD, bh, saved, note }) {
  const team = useStore().S.team; // what the bot is telling customers right now (follows the SAVED settings)
  const up = (k) => (e) => setD((cur) => ({ ...cur, [k]: e.target.value }));
  const timeSel = (id, k) => (
    <select className="in" id={id} style={{ width: "auto" }} value={d[k]} onChange={up(k)}>
      {TIMES.map((t) => (
        <option key={t}>{t}</option>
      ))}
    </select>
  );
  const toggleDay = (i) => setD((cur) => ({ ...cur, days: cur.days.includes(i) ? cur.days.filter((x) => x !== i) : [...cur.days, i] }));
  return (
    <div className="fr">
      <div className="lb">
        Working hours<small>In your team's time zone. Outside these hours the bot tells customers when the team is back.</small>
        {note}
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
        ) : !saved ? (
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
  );
}

/** The "Days off" row: whole dates the team doesn't work (a holiday, a sudden day off). Kept in the draft until Save settings, like the rest. */
export function DaysOff({ d, setD, note }) {
  const { S } = useStore();
  const [off, setOff] = useState({ from: "", to: "" }); // the dates being added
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
  return (
    <div className="fr">
      <div className="lb">
        Days off
        <small>
          Dates the team doesn't work, like a public holiday or a sudden day off. On those dates the bot treats the whole day as outside working hours. Past
          dates remove themselves.
        </small>
        {note}
      </div>
      <div>
        <div className="times" style={{ marginTop: 0 }}>
          <button type="button" className="btn" disabled={d.daysOff.includes(today)} onClick={act(() => addOff([today]))}>
            Off today
          </button>
          <button type="button" className="btn" disabled={d.daysOff.includes(teamDate(d.utcOffset, 1))} onClick={act(() => addOff([teamDate(d.utcOffset, 1)]))}>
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
  );
}
