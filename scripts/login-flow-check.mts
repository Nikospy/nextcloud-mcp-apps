/**
 * Completes Nextcloud Login Flow v2 headless against a throwaway instance and checks CalDAV with the
 * app password, then revokes it. Proves the sign-in path the OAuth page will use.
 *   NC_URL=http://127.0.0.1:3458 NC_USER=demo NC_PASSWORD=... npx tsx scripts/login-flow-check.mts
 * Needs Playwright's Chromium (npx playwright install chromium).
 */
import { chromium } from "playwright";

const B = (process.env.NC_URL ?? "http://127.0.0.1:3458").replace(/\/+$/, "");
const USER = process.env.NC_USER ?? "demo";
const PASSWORD = process.env.NC_PASSWORD ?? "";

const start = (await (await fetch(`${B}/index.php/login/v2`, { method: "POST", headers: { "User-Agent": "nextcloud-mcp-apps check" } })).json()) as {
  login: string;
  poll: { token: string; endpoint: string };
};
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.goto(start.login);
await page.getByText("Log in", { exact: true }).click();
await page.waitForSelector('input[name="user"]', { timeout: 15000 });
await page.fill('input[name="user"]', USER);
await page.fill('input[name="password"]', PASSWORD);
await page.click('button[type="submit"]');
await page.getByText("Grant access", { exact: true }).click({ timeout: 15000 });

let creds: { server: string; loginName: string; appPassword: string } | undefined;
for (let i = 0; i < 20 && !creds; i++) {
  const r = await fetch(start.poll.endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: start.poll.token }) });
  if (r.status === 200) creds = (await r.json()) as typeof creds;
  else await new Promise((res) => setTimeout(res, 1000));
}
await browser.close();
if (!creds) throw new Error("Login Flow v2 did not return an app password");
console.log("flow done; login:", creds.loginName, "server:", creds.server);

const auth = `Basic ${Buffer.from(`${creds.loginName}:${creds.appPassword}`).toString("base64")}`;
const dav = await fetch(`${B}/remote.php/dav/calendars/${creds.loginName}/`, { method: "PROPFIND", headers: { authorization: auth, depth: "1" } });
console.log("CalDAV with app password:", dav.status);
const revoke = await fetch(`${B}/ocs/v2.php/core/apppassword`, { method: "DELETE", headers: { authorization: auth, "OCS-APIRequest": "true" } });
const after = await fetch(`${B}/remote.php/dav/calendars/${creds.loginName}/`, { method: "PROPFIND", headers: { authorization: auth, depth: "0" } });
console.log("revoke:", revoke.status, "CalDAV after revoke:", after.status);
