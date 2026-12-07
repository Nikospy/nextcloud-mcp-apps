/**
 * A live Nextcloud for the integration suites. Disposable instance only: the app password comes
 * from the environment and is never stored in the repository.
 *   RUN_INTEGRATION=1 NEXTCLOUD_URL=http://127.0.0.1:3458 NEXTCLOUD_USER=demo NEXTCLOUD_APP_PASSWORD=... \
 *     npx vitest run tests/core tests/domain
 * TIMEZONE is the user's zone (default Europe/Warsaw). Nextcloud allows an account ten new
 * calendars an hour (by default; `occ config:app:set dav rateLimitCalendarCreation` changes it),
 * so the suites share calendars of a fixed name instead of making new ones for every run.
 */
import { zonedToUtcMs } from "../../src/server/domain/dates.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import type { NcCalendar } from "../../src/server/nextcloud/types.js";
import { testConfig } from "./harness.js";

export const LIVE = process.env.RUN_INTEGRATION === "1";

/** The live client, its configuration and what the tools and views take as context. */
export function live() {
  const url = (process.env.NEXTCLOUD_URL ?? "").replace(/\/+$/, "");
  const user = process.env.NEXTCLOUD_USER ?? "";
  const appPassword = process.env.NEXTCLOUD_APP_PASSWORD ?? "";
  if (LIVE && (!url || !user || !appPassword)) throw new Error("RUN_INTEGRATION=1 needs NEXTCLOUD_URL, NEXTCLOUD_USER and NEXTCLOUD_APP_PASSWORD");
  const timezone = process.env.TIMEZONE ?? "Europe/Warsaw";
  const config = testConfig({ nextcloudUrl: url, nextcloudUser: user, nextcloudAppPassword: appPassword, timezone });
  const client = new NextcloudClient(url, user, appPassword, { timezone });
  return { url, user, appPassword, timezone, config, client, ctx: { client, config } };
}

/** "2027-07-14T09:30" on the user's clock: UTC milliseconds. */
export function at(wallClock: string, tz: string): number {
  const [year, month, day, hour = 0, minute = 0] = wallClock.split(/[-T:]/).map(Number);
  return zonedToUtcMs(year!, month!, day!, hour!, minute!, 0, tz);
}

/** The ids of the calendars the suites share: one for events, one for reminders. They stay on the instance. */
export const SCRATCH = { events: "mcp-it", reminders: "mcp-it-tasks" } as const;

/**
 * The shared calendars, made on the first run and found after that, and empty: what an
 * interrupted run left in them is taken out.
 */
export async function scratch(client: NextcloudClient, tz: string): Promise<{ events: NcCalendar; reminders: NcCalendar }> {
  const have = new Map((await client.listCalendars(true)).map((c) => [c.id, c]));
  const events = have.get(SCRATCH.events) ?? (await client.createCalendar({ id: SCRATCH.events, title: SCRATCH.events, kind: "events" }));
  const reminders = have.get(SCRATCH.reminders) ?? (await client.createCalendar({ id: SCRATCH.reminders, title: SCRATCH.reminders, kind: "reminders" }));
  await empty(client, events, reminders, tz);
  return { events, reminders };
}

/** Takes every event and reminder out of the shared calendars. The suites keep their dates within five years of today. */
export async function empty(client: NextcloudClient, events: NcCalendar, reminders: NcCalendar, tz: string): Promise<void> {
  const year = new Date().getUTCFullYear();
  const window = { from: at(`${year - 5}-01-01T00:00`, tz), to: at(`${year + 5}-01-01T00:00`, tz) };
  for (const o of (await client.listEvents(window, [events.id])).occurrences) await client.deleteEvent(events.id, o.uid).catch(() => undefined);
  for (const r of (await client.listReminders([reminders.id])).reminders) await client.deleteReminder(reminders.id, r.uid).catch(() => undefined);
}
