/**
 * End-to-end: real server over HTTP, real Nextcloud, views rendered in a sandboxed iframe by a
 * minimal AppBridge host, driven with Playwright. Every UI action is checked in Nextcloud itself.
 *
 *   RUN_E2E=1 NEXTCLOUD_URL=... NEXTCLOUD_USER=... NEXTCLOUD_APP_PASSWORD=... npm run test:e2e
 *
 * Needs a Nextcloud with the demo data (scripts/seed-demo.ts), made on any day: the tests read
 * from Nextcloud on which days the demo events are. It changes that data and puts it back.
 *
 * The tests wait for the view's call to be answered before they look at Nextcloud, and never write
 * to Nextcloud while the view is writing: a Nextcloud on SQLite, as the throwaway instance is,
 * locks its database under concurrent access and answers 500.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { type Browser, chromium, type FrameLocator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, dayIn, startOfWeek } from "../../src/server/domain/dates.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";

const RUN = process.env.RUN_E2E === "1";
const PORT = 3996;
const SERVER = `http://127.0.0.1:${PORT}/mcp`;
const HOST_PORT = 3995;
// Served over http on loopback: Chrome blocks file:// pages from calling local servers.
const HOST = `http://127.0.0.1:${HOST_PORT}/`;
const SHOTS = resolve(process.env.E2E_SHOTS ?? "test-results/e2e");
const TZ = "Europe/Warsaw";

let server: ChildProcess;
let hostServer: Server;
let browser: Browser;
const nc = new NextcloudClient(process.env.NEXTCLOUD_URL ?? "", process.env.NEXTCLOUD_USER ?? "", process.env.NEXTCLOUD_APP_PASSWORD ?? "", { retries: 0, timezone: TZ });

const UID = (name: string) => `demo-${name}@nextcloud-mcp-apps`;
const TEAM = "demo-team";
const today = dayIn(TZ);
/** Monday of the week that holds today, for what "Today" goes back to. */
const monday = startOfWeek(today);
/** Monday of the week the demo events were seeded in, read from Nextcloud before the tests. */
let seedMonday = "";
const at = (day: string, time: string) => Date.parse(`${day}T${time}:00+01:00`);

async function open(tool: string, args: Record<string, unknown> = {}, opts: { theme?: string; width?: number } = {}) {
  const page = await browser.newPage({ viewport: { width: (opts.width ?? 760) + 40, height: 1000 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const qs = new URLSearchParams({ server: SERVER, tool, args: JSON.stringify(args), theme: opts.theme ?? "light", width: String(opts.width ?? 760) });
  await page.goto(`${HOST}?${qs}`);
  await page.waitForFunction(() => window.__host?.ready || window.__host?.error, null, { timeout: 20000 });
  const hostError = await page.evaluate(() => window.__host.error);
  if (hostError) throw new Error(hostError);
  const frame = page.frameLocator("iframe");
  await frame.locator(".app-body").waitFor({ timeout: 10000 });
  return { page, frame, errors };
}

interface Answer {
  isError: boolean;
  text: string;
}

/** Waits until the view's n-th call to the server has been answered, and gives the answer. */
async function answered(page: Page, n: number): Promise<Answer> {
  await page.waitForFunction((k) => window.__host.toolResults.length >= k, n, { timeout: 15_000 });
  return page.evaluate((k) => window.__host.toolResults[k - 1], n);
}

/** A write the view made: it has to have gone through. */
function writeOk(answer: Answer) {
  expect(answer.isError, answer.text).toBe(false);
}

/** Waits until every call the view made has been answered, so that nothing is still on its way. */
async function settled(page: Page) {
  await page.waitForFunction(() => window.__host.toolCalls.every((_c, i) => window.__host.toolResults[i] !== undefined), null, { timeout: 15_000 });
}

/** Waits for something in the view itself (a title, a count) to become what it should. */
const poll = <T,>(fn: () => Promise<T>, options: { timeout?: number; interval?: number } = {}) => expect.poll(fn, { timeout: 10_000, interval: 200, ...options });

const toolCalls = (page: Page) => page.evaluate(() => window.__host.toolCalls.map((c) => c.name));
const callArgs = (page: Page, n: number) => page.evaluate((k) => window.__host.toolCalls[k]?.arguments as Record<string, unknown> | undefined, n);
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

/** Spaces as one, narrow or not: the browser and Node space a range differently. */
const squish = (text: string) => text.replace(/[\s\u00a0\u202f]+/g, " ").trim();

/** "Nov 30 – Dec 6": the range as the view's locale formats it. */
function range(a: string, b: string): string {
  return squish(new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).formatRange(new Date(`${a}T12:00:00Z`), new Date(`${b}T12:00:00Z`)));
}

/** A selector for an element of the week asked for: the strip also holds the weeks around it. */
const IN_WEEK = ".cal-week:nth-child(3) ";

/** Presses on an element, moves by the given distance and lets go. */
async function dragBy(page: Page, frame: FrameLocator, source: string, dx: number, dy: number) {
  // Late in the day the week opens on the evening, so an event in the morning has to come into
  // view first, and into the middle of it: the row of day names sticks to the top and would take the press.
  await frame.locator(source).first().evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
  const box = await frame.locator(source).first().boundingBox();
  if (!box) throw new Error(`Cannot find ${source}`);
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 12));
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 4, box.y + Math.min(box.height / 2, 12) + 4, { steps: 3 });
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + Math.min(box.height / 2, 12) + dy, { steps: 12 });
  await page.mouse.up();
}

/** Puts an event of the demo data back where the seed put it. */
async function restore(uid: string, start: number, end: number) {
  await nc.updateEvent(TEAM, uid, { start: { ms: start }, end: { ms: end } });
}

describe.skipIf(!RUN)("MCP Apps views end to end", () => {
  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    server = spawn("npx", ["tsx", "src/server/cli.ts", "--http"], {
      env: { ...process.env, PORT: String(PORT), CORS_ORIGINS: "*", MCP_AUTH_TOKEN: "", TIMEZONE: TZ, LOG_LEVEL: process.env.LOG_LEVEL ?? "warn" },
      stdio: "inherit",
    });
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const hostHtml = readFileSync(resolve("tests/e2e/.host/index.html"));
    hostServer = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(hostHtml));
    await new Promise<void>((r) => hostServer.listen(HOST_PORT, "127.0.0.1", () => r()));
    browser = await chromium.launch();
    // The seed puts its meetings in the week it ran in: take that week from the data, not from today.
    seedMonday = startOfWeek((await nc.getEvent(TEAM, UID("planning"))).start.slice(0, 10));
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    server?.kill();
    hostServer?.close();
  });

  it("renders every view without page errors, in both themes", async () => {
    for (const [tool, args] of [
      ["nextcloud_show_agenda", {}],
      ["nextcloud_show_calendar", {}],
      ["nextcloud_show_calendar", { mode: "month" }],
      ["nextcloud_show_reminders", {}],
    ] as const) {
      for (const theme of ["light", "dark"]) {
        const { page, errors } = await open(tool, args, { theme });
        await shot(page, `${tool.replace("nextcloud_show_", "")}${"mode" in args ? `-${args.mode}` : ""}-${theme}`);
        expect(errors, `${tool} ${JSON.stringify(args)} ${theme}`).toEqual([]);
        // The view asked the host for its size a few times, not in a loop.
        expect((await page.evaluate(() => window.__host.sizes.length)), tool).toBeLessThan(12);
        expect(await toolCalls(page), tool).toEqual([]);
        await page.close();
      }
    }
  }, 120000);

  it("calendar: dragging an event down an hour moves it in Nextcloud, with Undo", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { date: seedMonday });
    const before = await nc.getEvent(TEAM, UID("planning"));
    try {
      // 48 pixels are an hour.
      await dragBy(page, frame, `${IN_WEEK}.cal-ev[aria-label^="Sprint planning"]`, 0, 48);
      writeOk(await answered(page, 1));
      expect((await nc.getEvent(TEAM, UID("planning"))).start).toBe(`${seedMonday}T11:00:00+01:00`);
      await frame.getByRole("button", { name: "Undo" }).click();
      writeOk(await answered(page, 2));
      expect((await nc.getEvent(TEAM, UID("planning"))).start).toBe(before.start);
    } finally {
      await settled(page);
      await restore(UID("planning"), Date.parse(before.start), Date.parse(before.end));
    }
    await page.close();
  }, 60000);

  it("calendar: dragging an event into the next day moves its day, keeping the time", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { date: seedMonday });
    const selector = `${IN_WEEK}.cal-ev[aria-label^="1:1 with Ada"]`;
    const column = (await frame.locator(`${IN_WEEK}.cal-col`).nth(1).boundingBox())!;
    const before = await nc.getEvent(TEAM, UID("one-on-one"));
    try {
      await dragBy(page, frame, selector, column.width, 0);
      writeOk(await answered(page, 1));
      expect((await nc.getEvent(TEAM, UID("one-on-one"))).start).toBe(`${addDays(seedMonday, 2)}T${before.start.slice(11)}`);
    } finally {
      await settled(page);
      await restore(UID("one-on-one"), Date.parse(before.start), Date.parse(before.end));
    }
    await page.close();
  }, 60000);

  it("calendar: one happening of a repeating event is moved on its own", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { date: seedMonday });
    // Monday's standup is the first happening of the series, in the week asked for.
    const occurrence = `${seedMonday}T09:15:00+01:00`;
    await dragBy(page, frame, `${IN_WEEK}.cal-ev[aria-label^="Team standup"]`, 0, 24);
    writeOk(await answered(page, 1));
    expect(await callArgs(page, 0)).toMatchObject({ uid: UID("standup"), occurrence });
    const week = () => nc.listEvents({ from: at(seedMonday, "00"), to: at(addDays(seedMonday, 7), "00") }, [TEAM]);
    const standups = (await (await week()).occurrences.filter((o) => o.uid === UID("standup")).map((o) => o.start)).sort();
    // Monday's is half an hour later; the other happenings are where they were.
    expect(standups).toEqual([`${seedMonday}T09:45:00+01:00`, `${addDays(seedMonday, 2)}T09:15:00+01:00`, `${addDays(seedMonday, 4)}T09:15:00+01:00`].sort());
    // Back: the happening put on its old time.
    await nc.updateEvent(TEAM, UID("standup"), { start: { ms: at(seedMonday, "09:15") } }, occurrence);
    expect((await (await week()).occurrences.filter((o) => o.uid === UID("standup")).map((o) => o.start)).sort()).toEqual([`${seedMonday}T09:15:00+01:00`, `${addDays(seedMonday, 2)}T09:15:00+01:00`, `${addDays(seedMonday, 4)}T09:15:00+01:00`].sort());
    await page.close();
  }, 60000);

  it("calendar: the keyboard moves an event by a quarter of an hour, Shift and arrows change the end", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { date: seedMonday });
    const block = () => frame.locator(`${IN_WEEK}.cal-ev[aria-label^="Sprint planning"]`);
    const before = await nc.getEvent(TEAM, UID("planning"));
    try {
      await block().focus();
      await page.keyboard.press("ArrowDown");
      writeOk(await answered(page, 1));
      expect((await nc.getEvent(TEAM, UID("planning"))).start).toBe(`${seedMonday}T10:15:00+01:00`);
      // The end moved with the start; Shift and up now take a quarter of an hour off it.
      await block().focus();
      await page.keyboard.press("Shift+ArrowUp");
      writeOk(await answered(page, 2));
      expect((await nc.getEvent(TEAM, UID("planning"))).end).toBe(`${seedMonday}T11:30:00+01:00`);
    } finally {
      await settled(page);
      await restore(UID("planning"), Date.parse(before.start), Date.parse(before.end));
    }
    await page.close();
  }, 60000);

  it("calendar: events of a calendar this account may only read cannot be dragged", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { mode: "month" });
    const locked = frame.locator(".cal-chip.is-locked").first();
    await expect.poll(() => locked.count()).toBeGreaterThan(0);
    const label = (await locked.getAttribute("aria-label"))!;
    expect(label).not.toContain("Arrow keys");
    expect(await toolCalls(page)).toEqual([]);
    await page.close();
  }, 60000);

  it("calendar: opens with today's day in view, on a phone and on a desktop", async () => {
    for (const width of [390, 1100]) {
      const { page, frame } = await open("nextcloud_show_calendar", {}, { width });
      const cal = (await frame.locator(".cal").boundingBox())!;
      const gutter = (await frame.locator(".cal-gutter").first().boundingBox())!;
      const today = (await frame.locator(`${IN_WEEK}.cal-col.is-today`).boundingBox())!;
      // Right of the gutter of hours, and not past the right edge.
      expect(today.x, `width ${width}: today starts past the gutter`).toBeGreaterThanOrEqual(cal.x + gutter.width - 1);
      expect(today.x + today.width, `width ${width}: today ends inside the view`).toBeLessThanOrEqual(cal.x + cal.width + 1);
      // Every calendar is named in the legend, in its color.
      const legend = frame.locator(".cal-legend");
      await expect.poll(() => legend.locator(".cal-legend-item").count()).toBeGreaterThanOrEqual(2);
      // Hiding a calendar takes its events off the grid; showing it brings them back.
      const standups = () => frame.locator(`${IN_WEEK} .cal-ev[aria-label^="Team standup"]`).count();
      await legend.locator(".cal-legend-item", { hasText: "Demo: Team" }).click();
      await expect.poll(standups).toBe(0);
      await legend.locator(".cal-legend-item", { hasText: "Demo: Team" }).click();
      await expect.poll(standups).toBeGreaterThan(0);
      await page.close();
    }
  }, 60000);

  it("calendar: the week scrolls on through the weeks and grows at both edges", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { date: seedMonday, width: 390 });
    const cal = frame.locator(".cal");
    const size = () => cal.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, sl: el.scrollLeft }));
    const first = await size();
    expect(first.sw).toBeGreaterThan(first.cw);
    // Weeks are added as the end comes near. Their events are asked for only once the strip
    // outgrows the window loaded with the view, which ends seven weeks after its anchor week.
    for (let i = 0; i < 12 && !(await toolCalls(page)).includes("nextcloud_ui_events"); i++) {
      await cal.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
      await page.waitForTimeout(350);
    }
    writeOk(await answered(page, 1));
    expect(await callArgs(page, 0)).toMatchObject({ from: addDays(seedMonday, 49), to: addDays(seedMonday, 55) });
    await expect.poll(async () => (await size()).sw).toBeGreaterThan(first.sw);
    const grown = await size();
    await cal.evaluate((el) => el.scrollTo({ left: 0 }));
    // Weeks are added on the left and the view keeps its place, so it is not stuck at 0.
    await expect.poll(async () => (await size()).sl).toBeGreaterThan(0);
    expect((await size()).sw).toBeGreaterThan(grown.sw);
    expect(await frame.locator(".head-title").textContent()).toMatch(/^Week of /);
    await shot(page, "calendar-scrolled");
    await page.close();
  }, 60000);

  it("calendar: ‹ › Today and the switch to the month", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { date: addDays(monday, 28) });
    const title = async () => squish((await frame.locator(".head-title").textContent()) ?? "");
    await frame.getByRole("button", { name: "Next week" }).click();
    await poll(async () => title()).toBe(`Week of ${range(addDays(monday, 35), addDays(monday, 41))}`);
    await frame.getByRole("button", { name: "Today" }).click();
    await poll(async () => title()).toBe(`Week of ${range(monday, addDays(monday, 6))}`);
    // The month of the week in view, not of the day the view was opened with.
    await frame.getByRole("button", { name: "Month" }).click();
    await frame.locator(".cal-month").waitFor();
    const monthName = (first: string) => new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${first}T12:00:00Z`));
    const [y, m] = today.split("-").map(Number);
    const next = `${m === 12 ? y! + 1 : y!}-${String(m === 12 ? 1 : m! + 1).padStart(2, "0")}-01`;
    await poll(title).toBe(monthName(`${today.slice(0, 7)}-01`));
    await frame.getByRole("button", { name: "Next month" }).click();
    await poll(title).toBe(monthName(next));
    await shot(page, "calendar-month-after-next");
    await page.close();
  }, 60000);

  it("reminders: ticking one marks it done in Nextcloud, Undo reopens it", async () => {
    const { page, frame } = await open("nextcloud_show_reminders");
    const row = () => frame.locator(".row", { hasText: "Update the roadmap" });
    await row().locator(".donebox").click();
    writeOk(await answered(page, 1));
    expect((await nc.getReminder("demo-work", UID("roadmap"))).status).toBe("completed");
    await shot(page, "reminders-after-done");
    await frame.getByRole("button", { name: "Undo" }).click();
    writeOk(await answered(page, 2));
    expect((await nc.getReminder("demo-work", UID("roadmap"))).status).toBe("needs-action");
    // Ticked off it sits under Done; Undo puts it back under its day.
    await poll(() => row().count()).toBe(1);
    // The view must not resize itself in a loop (each resize is a host round-trip).
    expect((await page.evaluate(() => window.__host.sizes.length))).toBeLessThan(12);
    await page.close();
  }, 60000);

  it("agenda: a reminder ticked off leaves its day, and Undo brings it back", async () => {
    const { page, frame } = await open("nextcloud_show_agenda");
    // Not on the agenda before: it has no date.
    expect(await frame.locator(".row", { hasText: "Water the plants" }).count()).toBe(0);
    const row = () => frame.locator(".row", { hasText: "Book the next dentist" });
    await row().locator(".donebox").click();
    writeOk(await answered(page, 1));
    expect(await row().count()).toBe(0);
    expect((await nc.getReminder("demo-personal", UID("book-dentist"))).status).toBe("completed");
    await frame.getByRole("button", { name: "Undo" }).click();
    writeOk(await answered(page, 2));
    expect((await nc.getReminder("demo-personal", UID("book-dentist"))).status).toBe("needs-action");
    await poll(() => row().count()).toBe(1);
    await page.close();
  }, 60000);

  it("detail: changing the place of an event saves it to Nextcloud", async () => {
    // The appointment the seed puts on the day it ran: a brunch on a weekend day, a dentist otherwise.
    // Whichever exists is found through Nextcloud, so this holds whenever the seed was made.
    const exists = async (name: string) => nc.getEvent(TEAM, UID(name)).then(() => true, () => false);
    const [title, name, placeBefore] = (await exists("brunch")) ? ["Brunch with Nina", "brunch", "Café Central"] : ["Dentist", "dentist", "Clinic"];
    const day = (await nc.getEvent(TEAM, UID(name))).start.slice(0, 10);
    const { page, frame } = await open("nextcloud_show_calendar", { date: day });
    try {
      await frame.locator(`${IN_WEEK}.cal-ev[aria-label^="${title}"]`).click();
      await frame.locator(".detail").waitFor();
      const place = frame.locator(".detail").getByLabel("Location");
      await place.fill("Trattoria");
      await place.blur();
      writeOk(await answered(page, 1));
      expect((await nc.getEvent(TEAM, UID(name))).location).toBe("Trattoria");
    } finally {
      await settled(page);
      await nc.updateEvent(TEAM, UID(name), { location: placeBefore });
    }
    await page.close();
  }, 60000);

  it("detail: Discuss in chat sends a message, and the selection tells the model what is looked at", async () => {
    const { page, frame } = await open("nextcloud_show_reminders");
    await frame.locator(".row", { hasText: "Send the invoice" }).locator(".row-main").click();
    await frame.locator(".detail").waitFor();
    await frame.getByRole("button", { name: "Discuss in chat" }).click();
    await page.waitForFunction(() => window.__host.messages.length > 0);
    const context = await page.evaluate(() => JSON.stringify(window.__host.context));
    expect(context).toContain(UID("send-invoice"));
    await shot(page, "reminders-detail");
    await page.close();
  }, 60000);

  it("app tools: the model can highlight and open items, and drive the view (WebMCP bridge)", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { mode: "month", date: seedMonday });
    const call = (p: Page, name: string, args: Record<string, unknown>) =>
      p.evaluate(
        async ([n, a]) => JSON.stringify(await window.__host.bridge!.callTool({ name: n, arguments: a })),
        [name, args] as const,
      );
    const names = await page.evaluate(async () => (await window.__host.bridge!.listTools({})).tools.map((t) => t.name));
    expect(names).toEqual(expect.arrayContaining(["view_filter", "view_highlight_items", "view_open_item", "view_get_state", "view_navigate", "view_group_reminders", "view_refresh"]));
    expect(await call(page, "view_highlight_items", { events: [{ uid: UID("planning") }] })).toContain("Highlighted 1 of 1");
    await expect.poll(() => frame.locator(".cal-chip.is-highlight").count()).toBe(1);
    await call(page, "view_open_item", { uid: UID("planning") });
    await frame.locator(".detail").waitFor();
    const state = await call(page, "view_get_state", {});
    expect(state).toContain(UID("planning"));
    expect(state).toContain("calendar");
    await call(page, "view_navigate", { mode: "week" });
    await frame.locator(".cal").waitFor();
    await page.close();

    const list = await open("nextcloud_show_reminders");
    expect(await call(list.page, "view_group_reminders", { group_by: "list" })).toContain("Grouped by list");
    await expect.poll(() => list.frame.locator(".group", { hasText: "Demo: Shopping" }).count()).toBe(1);
    await list.page.close();
  }, 60000);

  it("a view of a calendar nobody may write to opens all the same", async () => {
    const { page, frame } = await open("nextcloud_show_calendar", { calendar: "contact_birthdays" });
    await frame.locator(".cal-week").first().waitFor();
    // The legend names that calendar alone: the view was asked for one.
    const legend = frame.locator(".cal-legend .cal-legend-item");
    expect(await legend.count()).toBe(1);
    expect(await legend.textContent()).toContain("Contact birthdays");
    await page.close();
  }, 60000);
});
