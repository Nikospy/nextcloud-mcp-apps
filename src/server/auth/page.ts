/**
 * The sign-in pages shown during OAuth authorize. Server-rendered, no JavaScript (the CSP has
 * none), light and dark. Everything that came from the client (its name) or the user is escaped.
 *
 * The sign-in itself happens on Nextcloud's page, in a tab the user opens from here; this page
 * finds out that it is done by reloading itself (a meta refresh).
 */

/** What every page knows about the connection being made. */
interface PageInput {
  pendingId: string;
  /** Fixed instance (single-instance mode) or null (the user enters one). */
  fixedInstance: string | null;
  instance: string;
  clientName: string;
  redirectHost: string;
}

interface FormInput extends PageInput {
  username: string;
  error: string;
  /** The error came from the app password form: show it open. */
  passwordOpen: boolean;
}

export interface AddressInput extends FormInput {}

export interface WaitingInput extends PageInput {
  /** Nextcloud's page to sign in on. */
  loginUrl: string;
  username?: string;
  error?: string;
  /** The error came from the app password form: the form is shown open, with the error in it. */
  passwordOpen?: boolean;
  /** Where the page asks whether the sign-in is done. */
  pollUrl: string;
  /** "poll": the first page, which goes to the poll address after two seconds. "reload": the poll page, which reloads. */
  refresh: "poll" | "reload";
}

const esc = (s: string) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CSS = `
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--text:#1b1b1a;--text-2:#5f5f5b;--line:#e3e3df;--field:#fff;--accent:#1b1b1a;--on-accent:#fff;--accent-hover:#33332f;--danger:#b42318;--danger-bg:#fdf0ee;--focus:#2f6fde}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--card:#1c1c1b;--text:#ededeb;--text-2:#a3a39e;--line:#33332f;--field:#141414;--accent:#ededeb;--on-accent:#141414;--accent-hover:#ffffff;--danger:#ff8a7a;--danger-bg:#2a1a17;--focus:#7aa7ff}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--bg);color:var(--text);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:32px}
h1{font-size:22px;line-height:1.3;font-weight:600;margin:0 0 8px}
p{margin:0}
.lead{color:var(--text-2);margin-bottom:20px}
.lead strong{color:var(--text);font-weight:600}
.meta{margin:0 0 20px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);font-size:13px}
.meta div{display:flex;justify-content:space-between;gap:16px;padding:12px 0}
.meta dt{color:var(--text-2)}
.meta dd{margin:0;color:var(--text);overflow-wrap:anywhere;text-align:right}
form{display:grid;gap:16px}
.actions{display:flex;gap:8px;align-items:center}
.actions form{display:block}
label{display:grid;gap:4px;font-size:13px;color:var(--text-2)}
input{font:inherit;color:var(--text);background:var(--field);border:1px solid var(--line);border-radius:8px;padding:10px 12px;width:100%}
input:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.hint{font-size:13px;color:var(--text-2)}
.how{margin:12px 2px 0}
.error{background:var(--danger-bg);color:var(--danger);border-radius:8px;padding:12px;font-size:13px;margin-bottom:16px}
button,.button{font:inherit;font-weight:600;border-radius:8px;padding:11px 16px;border:1px solid transparent;cursor:pointer;text-align:center;text-decoration:none}
.primary,.button.primary{background:var(--accent);color:var(--on-accent);flex:1;display:inline-block}
.primary:hover{background:var(--accent-hover)}
.quiet{background:transparent;color:var(--text-2);border-color:var(--line)}
.status{display:flex;align-items:center;gap:10px;margin:16px 0 0;padding:12px;border-radius:8px;background:var(--bg);font-size:13px;color:var(--text-2)}
.status a{color:var(--text);font-weight:600}
.dot{flex:none;width:10px;height:10px;border-radius:50%;background:var(--accent);animation:pulse 1.6s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.8)}}
@media (prefers-reduced-motion:reduce){.dot{animation:none}}
details{margin-top:24px;border-top:1px solid var(--line);padding-top:16px}
summary{cursor:pointer;font-size:13px;color:var(--text-2)}
details form{margin-top:16px}
.fine{margin-top:24px;font-size:13px;color:var(--text-2)}
`;

/** The page around the body. `refresh` makes it reload after two seconds, or go to an address. */
function shell(title: string, body: string, refresh?: { reload: true } | { url: string }) {
  const meta = !refresh ? "" : `<meta http-equiv="refresh" content="2${"url" in refresh ? `;url=${esc(refresh.url)}` : ""}">`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>${meta}<style>${CSS}</style></head>
<body><main>${body}</main></body></html>`;
}

/** "…asks to read and change your calendar and reminders. After you sign in you return to X." */
function lead(p: PageInput) {
  // An app's own scheme has no host: the page says "the Cursor app".
  const back = / app$/.test(p.redirectHost) ? `the ${p.redirectHost}` : p.redirectHost;
  return `<p class="lead"><strong>${esc(p.clientName)}</strong> asks to read and change your calendar and reminders. After you sign in you return to <strong>${esc(back)}</strong>.</p>`;
}

function metaRows(instance: string): string {
  if (!instance) return "";
  return `<dl class="meta"><div><dt>Nextcloud</dt><dd>${esc(new URL(instance).host)}</dd></div></dl>`;
}

const finePrint = (clientName: string) =>
  `<p class="fine">You sign in on Nextcloud itself. This server gets a separate app password for <strong>${esc(clientName)}</strong> and never sees your Nextcloud password. Revoke the app password in Nextcloud at any time.</p>`;

function instanceField(p: PageInput, id: string): string {
  if (p.fixedInstance) return "";
  return `<label for="${id}">Nextcloud address<input id="${id}" name="instance" type="text" inputmode="url" autocomplete="url" placeholder="cloud.example.com" value="${esc(p.instance)}" required></label>`;
}

/**
 * Cancels the connection: the client is told the user refused. Its own form, next to the others:
 * a form inside a form is not allowed in HTML, and a browser drops the inner tag, so its fields
 * would be sent with the outer one.
 */
function cancelButton(pendingId: string): string {
  return `<form method="post" action="authorize"><input type="hidden" name="pending" value="${esc(pendingId)}"><button class="quiet" type="submit" name="action" value="deny" formnovalidate>Cancel</button></form>`;
}

/**
 * For users who cannot go through the sign-in flow: an app password they created in Nextcloud.
 * An error of this form is shown in it, where the user looks.
 */
function passwordForm(p: FormInput, withInstance: boolean): string {
  return `<details${p.passwordOpen ? " open" : ""}><summary>Use an app password instead</summary>
<form method="post" action="authorize">
<input type="hidden" name="pending" value="${esc(p.pendingId)}"><input type="hidden" name="method" value="password">
${p.passwordOpen && p.error ? `<p class="error" role="alert">${esc(p.error)}</p>` : ""}
${withInstance ? instanceField(p, "instance-p") : ""}
<label for="username">User name<input id="username" name="username" type="text" autocomplete="username" value="${esc(p.username)}" required></label>
<label for="app_password">App password<input id="app_password" name="app_password" type="password" autocomplete="off" required aria-describedby="app-password-hint"></label>
<p class="hint" id="app-password-hint">Create one under Nextcloud → Settings → Security → Devices &amp; sessions. It is deleted in Nextcloud when this connection is revoked, so make a new one.</p>
<div class="actions"><button class="primary" type="submit" name="action" value="approve">Connect with app password</button></div>
</form></details>`;
}

/**
 * Multi-instance mode, before the user said which Nextcloud: the address, and the sign-in on
 * Nextcloud's page starts. Shown again with an error when something was wrong.
 */
export function renderAddress(p: AddressInput): string {
  return shell(
    "Connect to Nextcloud",
    `<h1>Connect to Nextcloud</h1>
${lead(p)}
${p.error && !p.passwordOpen ? `<p class="error" role="alert">${esc(p.error)}</p>` : ""}
<form method="post" action="authorize" id="address">
<input type="hidden" name="pending" value="${esc(p.pendingId)}"><input type="hidden" name="action" value="flow">
${instanceField(p, "instance")}
</form>
<div class="actions"><button class="primary" type="submit" form="address">Continue</button>${cancelButton(p.pendingId)}</div>
${passwordForm(p, true)}
${finePrint(p.clientName)}`,
  );
}

/**
 * The sign-in on Nextcloud's page is open or about to be: the button that opens it, and this
 * page's own waiting. After two seconds it asks Nextcloud whether the sign-in is done.
 */
export function renderWaiting(p: WaitingInput): string {
  const first = p.refresh === "poll";
  const host = p.instance ? new URL(p.instance).host : "";
  return shell(
    "Connect to Nextcloud",
    `<h1>Connect to Nextcloud</h1>
${lead(p)}
${metaRows(p.instance)}
${p.error && !p.passwordOpen ? `<p class="error" role="alert">${esc(p.error)}</p>` : ""}
<div class="actions"><a class="button primary" href="${esc(p.loginUrl)}" target="_blank" rel="noopener noreferrer">Sign in with Nextcloud</a>${cancelButton(p.pendingId)}</div>
<p class="hint how" id="sign-in-hint">Nextcloud opens in a new tab. Sign in and allow access there — two-factor codes and single sign-on work as always — then come back.</p>
<p class="status" role="status"><span class="dot" aria-hidden="true"></span><span>${first ? "Once you have signed in, this page goes on by itself." : `Waiting for the sign-in on ${esc(host)}…`} <a href="${esc(p.pollUrl)}">Check now</a></span></p>
${passwordForm({ ...p, username: p.username ?? "", error: p.error ?? "", passwordOpen: Boolean(p.passwordOpen) }, false)}
${finePrint(p.clientName)}`,
    first ? { url: p.pollUrl } : { reload: true },
  );
}

/** Nextcloud has forgotten the sign-in, or this page was left open too long. */
export function renderExpired(restartQuery: string, message = "Nextcloud keeps a sign-in open for 20 minutes, and this one is over."): string {
  const canRestart = restartQuery.startsWith("/oauth/authorize?");
  return shell(
    "Sign-in expired",
    `<h1>Sign-in expired</h1>
<p class="lead">${esc(message)}${canRestart ? "" : " Start the connection again from your assistant."}</p>
${canRestart ? `<div class="actions"><a class="button primary" href="${esc(restartQuery)}">Start again</a></div>` : ""}`,
  );
}

export function renderMessage(title: string, message: string): string {
  return shell(title, `<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p>`);
}
