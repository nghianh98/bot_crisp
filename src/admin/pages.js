// @ts-nocheck  (JavaScript thuần: tắt phần kiểm tra kiểu TypeScript của trình sửa code Cloudflare)
// Trang đăng nhập và trang trạng thái (đường dẫn /).
import { AI_PROVIDERS, MODE_LABELS, aiKey, aiModel, aiProvider, cfg, currentMode } from "../config.js";
import { localNow, parseBusinessHours, parseDaysOff, teamStatus, tzLabel } from "../time.js";
import { esc, getJSON } from "../util.js";
import { uiVersion } from "./ui.js";

export const PAGE_CSS = `*{box-sizing:border-box}body{margin:0;font:15px/1.55 "Be Vietnam Pro",system-ui,sans-serif;color:#16213a;background:#f4f5f8}
.wrap{max-width:720px;margin:48px auto;padding:0 16px}h1{font-size:24px;margin:0 0 6px}h2{font-size:16px;margin:28px 0 8px}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #e3e6ee;border-radius:10px;overflow:hidden}td{padding:10px 14px;border-bottom:1px solid #eef0f4}
tr:last-child td{border-bottom:0}.muted{color:#6b7591}a{color:#2a5be8}code{background:#eef0f4;padding:1px 5px;border-radius:4px}
.login{max-width:380px;margin:12vh auto;padding:32px;background:#fff;border:1px solid #e3e6ee;border-radius:14px}
.mark{width:36px;height:36px;border-radius:10px;background:#f0661e;display:grid;place-items:center;color:#fff;font-weight:700;margin-bottom:16px}
label{display:block;font-size:13px;font-weight:600;margin:16px 0 6px}input{width:100%;padding:11px 12px;border:1px solid #cfd4df;border-radius:8px;font:inherit}
input:focus{outline:2px solid #2a5be8;outline-offset:1px;border-color:#2a5be8}\
button{margin-top:20px;width:100%;padding:12px;border:0;border-radius:8px;background:#2a5be8;color:#fff;font:600 15px "Be Vietnam Pro",system-ui,sans-serif;cursor:pointer}
.err{color:#c62f2f;margin:12px 0 0}.hint{color:#6b7591;font-size:13px;margin:6px 0 0}`;

export const FONT_LINK = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:wght@400;500;600;700&display=swap">`;

export const html = (title, body) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${esc(title)}</title>${FONT_LINK}<style>${PAGE_CSS}</style><body>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" } }
  );

export const loginPage = (env, next, error = "", name = "") =>
  html(
    "Sign in",
    `<form class="login" method="post" action="/login"><div class="mark">T</div><h1>${esc(cfg(env, "BOT_NAME"))}</h1><p class="muted" style="margin:0">Bot admin</p>
${env.ADMIN_KEY ? "" : `<p class="err">The admin is not set up yet: add a Secret named <code>ADMIN_KEY</code> in Cloudflare.</p>`}
<input type="hidden" name="next" value="${esc(next)}">
<label for="name">Your name</label><input id="name" name="name" value="${esc(name)}" autocomplete="nickname" maxlength="40" aria-describedby="nameHint">
<p class="hint" id="nameHint">Any name you like, or leave it empty. It only shows who made a change in the change log.</p>
<label for="key">Password</label><input id="key" name="key" type="password" autocomplete="current-password" ${name ? "autofocus" : ""}>
${error ? `<p class="err">${esc(error)}</p>` : ""}<button>Sign in</button></form>`
  );

export async function statusPage(env, url) {
  const checks = [
    ["CRISP_IDENTIFIER", !!env.CRISP_IDENTIFIER],
    ["CRISP_KEY", !!env.CRISP_KEY],
    ["CRISP_HOOK_SECRET", !!env.CRISP_HOOK_SECRET || cfg(env, "VERIFY_HOOKS") === "false"],
    [`${AI_PROVIDERS[aiProvider(env)].name} API key`, !!aiKey(env)],
    ["KV binding KB", !!env.KB],
    ["ADMIN_KEY", !!env.ADMIN_KEY],
  ];
  const meta = (await getJSON(env, "kb:meta")) || {};
  const bh = cfg(env, "BUSINESS_HOURS");
  const row = (k, v) => `<tr><td>${esc(k)}</td><td>${v}</td></tr>`;
  // Giờ làm việc theo đúng tình hình lúc này: kèm múi giờ, các ngày nghỉ sắp tới và team đang làm hay nghỉ (như trang Overview)
  const offset = Number(cfg(env, "UTC_OFFSET_HOURS")) || 0;
  const tz = tzLabel(offset);
  const dayLabel = (d) =>
    new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
  const offs = (parseDaysOff(cfg(env, "DAYS_OFF")) || []).filter((d) => d >= localNow(env).date);
  const team = teamStatus(env);
  const builtAt = Date.parse(meta.builtAt);
  const built = Number.isNaN(builtAt) ? meta.builtAt : `${new Date(builtAt + offset * 3600000).toISOString().slice(0, 16).replace("T", " ")} ${tz}`;
  return html(
    cfg(env, "BOT_NAME"),
    `<div class="wrap"><h1>${esc(cfg(env, "BOT_NAME"))} is running</h1><p class="muted">Manage the bot in the <a href="/admin">admin</a>. Crisp webhook: <code>/crisp/hooks</code></p>
<h2>Configuration</h2><table>${checks.map(([k, ok]) => row(k, ok ? "✓ OK" : "✗ Missing")).join("")}</table>
<h2>Bot</h2><table>
${row("Help center", meta.pages ? `${meta.pages}/${meta.total ?? meta.urls} articles <span class="muted">(built ${esc(built)})</span>` : "Not loaded yet. Wait a few minutes after turning on the Cron trigger.")}
${row("Mode", esc(MODE_LABELS[currentMode(env)]))}
${row("Working hours", bh ? (parseBusinessHours(bh) ? `<code>${esc(bh)}</code> <span class="muted">(${esc(tz)})</span>` : `✗ Invalid format: <code>${esc(bh)}</code>`) : "Not set")}
${offs.length ? row("Days off", esc(offs.map(dayLabel).join(", "))) : ""}
${team ? row("Right now", team.open ? "Within working hours" : `${team.dayOff ? "Day off" : "Outside working hours"}. The bot tells customers the team is back ${esc(team.at)}.`) : ""}
${row("AI", `${esc(AI_PROVIDERS[aiProvider(env)].name)}, model <code>${esc(aiModel(env))}</code>`)}
${row("Admin UI version", `<code>${esc(await uiVersion(env, url.origin))}</code>`)}</table></div>`
  );
}
