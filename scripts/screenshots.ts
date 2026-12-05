/**
 * Renders the built UI (dist/ui/app.html) with the fixtures in src/ui/dev/fixtures in headless
 * Chromium and saves screenshots, without an MCP host (preview mode).
 *
 *   npx tsx scripts/screenshots.ts [outDir] [views] [widths]
 *
 * outDir defaults to test-results/shots; views and widths are comma-separated (default: every
 * view, 390,760,1100). Each view is taken alone and with its first item opened in the side panel.
 * THEMES=light or dark limits the themes.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const out = resolve(process.argv[2] ?? "test-results/shots");
const onlyList = (process.argv[3] ?? "").split(",").filter(Boolean);
const only = onlyList.length ? onlyList : undefined;
const widths = (process.argv[4] ?? "390,760,1100").split(",").map(Number);
const themes = (process.env.THEMES ?? "light,dark").split(",") as ("light" | "dark")[];
/** The first thing to click to open the side panel, per view. */
const FIRST_ITEM: Record<string, string> = { agenda: ".row .row-main", "calendar-week": ".cal-ev", "calendar-month": ".cal-chip", reminders: ".row .row-main" };
const firstVisible = (selector: string) => `${selector}>>visible=true`;

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const html = readFileSync("dist/ui/app.html", "utf8");
const fixtures = readdirSync("src/ui/dev/fixtures").filter((f) => f.endsWith(".json") && (!only || only.includes(f.replace(/\.json$/, ""))));

const browser = await chromium.launch();
const errors: string[] = [];
for (const file of fixtures) {
  const name = file.replace(/\.json$/, "");
  const view = JSON.parse(readFileSync(join("src/ui/dev/fixtures", file), "utf8"));
  for (const theme of themes) {
    for (const width of widths) {
      const preview = `<script>window.__NEXTCLOUD_PREVIEW__=${JSON.stringify({ view, theme, locale: "en-US" })}</script>`;
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme, deviceScaleFactor: 1 });
      const tag = `${name}/${theme}/${width}`;
      page.on("pageerror", (e) => errors.push(`${tag}: ${e.message}`));
      page.on("console", (m) => m.type() === "error" && errors.push(`${tag}: ${m.text()}`));
      const tmp = join(out, `.tmp-${name}.html`);
      writeFileSync(tmp, html.replace("<head>", `<head>${preview}`));
      await page.goto(`file://${tmp}`);
      await page.waitForSelector(".app-body", { timeout: 5000 }).catch(() => errors.push(`${tag}: did not render`));
      await page.waitForTimeout(200);
      const crop = async (file: string) => {
        // What a host would size the iframe to, capped for long lists.
        const root = await page.locator("#root").boundingBox();
        const height = Math.min(Math.ceil((root?.y ?? 0) + (root?.height ?? 0)), 1400);
        await page.screenshot({ path: join(out, file), fullPage: true, clip: { x: 0, y: 0, width, height } });
      };
      await crop(`${name}-${theme}-${width}.png`);
      const first = FIRST_ITEM[name];
      if (first) {
        await page.locator(firstVisible(first)).first().click({ timeout: 3000 }).catch(() => errors.push(`${tag}: nothing to open with ${first}`));
        await page.waitForTimeout(200);
        await crop(`${name}-${theme}-${width}-detail.png`);
      }
      await page.close();
    }
  }
}
await browser.close();
for (const f of readdirSync(out)) if (f.startsWith(".tmp-")) rmSync(join(out, f));
console.log(errors.length ? `Errors:\n${errors.join("\n")}` : "No page errors.");
console.log(`${readdirSync(out).filter((f) => f.endsWith(".png")).length} screenshots in ${out}`);
