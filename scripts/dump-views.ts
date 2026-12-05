#!/usr/bin/env tsx
/**
 * Writes what each view tool answers (its structuredContent) to src/ui/dev/fixtures/, for
 * developing and reviewing the UI without an MCP host, and prints the text the model would get.
 *
 *   NEXTCLOUD_URL=... NEXTCLOUD_USER=... NEXTCLOUD_APP_PASSWORD=... npx tsx scripts/dump-views.ts
 *
 * Point it at an instance with the demo data (scripts/seed-demo.ts). The fixtures are committed;
 * the UI takes "today" from them, so they keep showing what they showed when they were made.
 * Only what the seed put there is kept (and the birthdays calendar every account has), so the
 * fixtures can be made again from the seed whatever else is on the instance.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/server/config.js";
import { buildAgenda, buildCalendar, buildReminders } from "../src/server/apps/builders.js";
import { NextcloudClient } from "../src/server/nextcloud/client.js";
import type { ToolContext } from "../src/server/context.js";
import type { AnyView, EventCard, ReminderCard } from "../src/shared/views.js";

const config = loadConfig({ ...process.env, TIMEZONE: process.env.TIMEZONE || "Europe/Warsaw" } as NodeJS.ProcessEnv);
const ctx: ToolContext = { config, client: new NextcloudClient(config.nextcloudUrl, config.nextcloudUser!, config.nextcloudAppPassword!, { timezone: config.timezone }) };
const out = new URL("../src/ui/dev/fixtures/", import.meta.url);
mkdirSync(out, { recursive: true });

const jobs = {
  agenda: () => buildAgenda(ctx),
  "calendar-week": () => buildCalendar(ctx),
  "calendar-month": () => buildCalendar(ctx, { mode: "month" }),
  reminders: () => buildReminders(ctx),
};

const SEED_PREFIX = "demo-";
/** The calendar of birthdays Nextcloud makes for every account, which the seed leaves alone. */
const KEPT_CALENDARS = new Set(["contact_birthdays"]);

const fromSeed = (uid: string, calendarId: string) => uid.startsWith(SEED_PREFIX) || KEPT_CALENDARS.has(calendarId);
const events = (cards: EventCard[]) => cards.filter((e) => fromSeed(e.uid, e.calendarId));
const reminders = (cards: ReminderCard[]) => cards.filter((r) => fromSeed(r.uid, r.listId));

/** The view without whatever else is on the instance. */
function onlySeeded(view: AnyView): AnyView {
  if (view.view === "agenda") return { ...view, days: view.days.map((d) => ({ ...d, events: events(d.events), reminders: reminders(d.reminders) })), overdue: reminders(view.overdue) };
  if (view.view === "calendar") return { ...view, events: events(view.events) };
  return { ...view, reminders: reminders(view.reminders) };
}

for (const [name, job] of Object.entries(jobs)) {
  const { view, summary } = await job();
  writeFileSync(new URL(`${name}.json`, out), `${JSON.stringify(onlySeeded(view), null, 2)}\n`);
  console.log(`--- ${name}\n${summary.slice(0, 700)}\n`);
}
