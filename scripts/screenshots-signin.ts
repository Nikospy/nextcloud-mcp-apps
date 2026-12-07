/**
 * Renders the sign-in pages of the OAuth flow in headless Chromium and saves screenshots, with
 * sample content and without a server.
 *
 *   npx tsx scripts/screenshots-signin.ts [outDir] [widths]
 *
 * outDir defaults to docs/screenshots; widths to 480 (a sign-in page is one column). THEMES
 * limits the themes (default light,dark). The README shows `sign-in.png` and `sign-in-dark.png`
 * (the waiting page) and the other pages in light only.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { renderAddress, renderExpired, renderMessage, renderWaiting } from "../src/server/auth/page.js";

const out = resolve(process.argv[2] ?? "docs/screenshots");
const widths = (process.argv[3] ?? "480").split(",").map(Number);
const themes = (process.env.THEMES ?? "light,dark").split(",") as ("light" | "dark")[];
mkdirSync(out, { recursive: true });

const base = { pendingId: "PENDING", clientName: "Claude", redirectHost: "claude.ai" };
const pages: [string, string][] = [
  ["sign-in", renderWaiting({ ...base, fixedInstance: "https://cloud.example.com", instance: "https://cloud.example.com", loginUrl: "https://cloud.example.com/login/v2/flow/showcase", pollUrl: "/oauth/poll?pending=PENDING", refresh: "poll" })],
  ["sign-in-address", renderAddress({ ...base, fixedInstance: null, instance: "", username: "", error: "", passwordOpen: false })],
  ["sign-in-error", renderWaiting({ ...base, fixedInstance: "https://cloud.example.com", instance: "https://cloud.example.com", loginUrl: "https://cloud.example.com/login/v2/flow/showcase", pollUrl: "/oauth/poll?pending=PENDING", refresh: "reload", username: "alice", error: "Wrong user name or app password.", passwordOpen: true })],
  ["sign-in-expired", renderExpired("/oauth/authorize?response_type=code&client_id=demo")],
  ["sign-in-refused", renderMessage("Unknown application", "This sign-in link comes from an application this server does not know. Start the connection again from your assistant.")],
];

const browser = await chromium.launch();
const errors: string[] = [];
for (const [name, html] of pages) {
  for (const theme of themes) {
    for (const width of widths) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: 1 });
      const tag = `${name}/${theme}/${width}`;
      page.on("pageerror", (e) => errors.push(`${tag}: ${e.message}`));
      const file = join(out, `.tmp-${name}.html`);
      writeFileSync(file, html);
      await page.goto(`file://${file}`);
      await page.waitForSelector("main");
      await page.waitForTimeout(100);
      const suffix = width === 480 ? "" : `-${width}`;
      const card = (await page.locator("main").boundingBox())!;
      const height = Math.ceil(card.y + card.height + Math.min(card.y, 24));
      await page.screenshot({ path: join(out, `${name}${theme === "dark" ? "-dark" : ""}${suffix}.png`), fullPage: true, clip: { x: 0, y: 0, width, height } });
      await page.close();
    }
  }
}
await browser.close();
for (const f of readdirSync(out)) if (f.startsWith(".tmp-")) rmSync(join(out, f));
console.log(errors.length ? `Errors:\n${errors.join("\n")}` : "No page errors.");
