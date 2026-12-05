#!/usr/bin/env tsx
/**
 * Puts demo data on a Nextcloud: a week of meetings, a repeating event, whole-day and multi-day
 * events, and three reminder lists with reminders overdue, due today, this week, later and
 * without a date. Everything lies relative to today, so the agenda, the calendar and the lists
 * are always populated. Running it again replaces what it put there before (it knows its own
 * items by their uid). For a throwaway instance only.
 *
 *   NEXTCLOUD_URL=... NEXTCLOUD_USER=... NEXTCLOUD_APP_PASSWORD=... npm run seed:demo
 */
import { addDays, dayIn, startOfWeek, zonedToUtcMs } from "../src/server/domain/dates.js";
import { NextcloudClient } from "../src/server/nextcloud/client.js";
import type { EventInput, NcCalendar, ReminderInput } from "../src/server/nextcloud/types.js";

const { NEXTCLOUD_URL, NEXTCLOUD_USER, NEXTCLOUD_APP_PASSWORD } = process.env;
if (!NEXTCLOUD_URL || !NEXTCLOUD_USER || !NEXTCLOUD_APP_PASSWORD) {
  console.error("Set NEXTCLOUD_URL, NEXTCLOUD_USER and NEXTCLOUD_APP_PASSWORD.");
  process.exit(1);
}
const tz = process.env.TIMEZONE || "Europe/Warsaw";
const client = new NextcloudClient(NEXTCLOUD_URL, NEXTCLOUD_USER, NEXTCLOUD_APP_PASSWORD, { timezone: tz });
const PREFIX = "demo-";
const uid = (name: string) => `${PREFIX}${name}@nextcloud-mcp-apps`;

const today = dayIn(tz);
const monday = startOfWeek(today);
const day = (weekday: number) => addDays(monday, weekday);
/** A wall-clock time on a day, as the instant it is in the user's zone (never that of the machine running this). */
function on(day: string, time: string): number {
  const [y, mo, d] = day.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  return zonedToUtcMs(y, mo, d, h, mi, 0, tz);
}
/** An event on a weekday of this week (0 = Monday), from one time to another. */
const at = (weekday: number, from: string, to: string) => ({ start: { ms: on(day(weekday), from) }, end: { ms: on(day(weekday), to) } });

/** A calendar or list by title, created when there is none (one deleted to the trash keeps its name, so another id is fine). */
async function home(title: string, kind: "events" | "reminders", color: string): Promise<NcCalendar> {
  const existing = (await client.listCalendars(true)).find((c) => c.title === title && c.components.includes(kind === "events" ? "VEVENT" : "VTODO"));
  if (existing) return existing;
  console.log(`creating ${kind === "events" ? "calendar" : "list"} "${title}"`);
  return client.createCalendar({ title, kind, color });
}

async function clear(c: NcCalendar) {
  if (c.components.includes("VEVENT")) {
    const { occurrences } = await client.listEvents({ from: Date.UTC(2000, 0, 1), to: Date.UTC(2100, 0, 1) }, [c.id]);
    for (const uid of new Set(occurrences.map((o) => o.uid))) {
      if (uid.startsWith(PREFIX)) await client.deleteEvent(c.id, uid);
    }
  }
  if (c.components.includes("VTODO")) {
    for (const r of (await client.listReminders([c.id])).reminders) {
      if (r.uid.startsWith(PREFIX)) await client.deleteReminder(c.id, r.uid);
    }
  }
}

const weekend = [5, 6].includes((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7);

const EVENTS: [string, EventInput][] = [
  ["standup", { title: "Team standup", ...at(0, "09:15", "09:45"), rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR", description: "Fifteen minutes: what moved, what is stuck." }],
  ["planning", { title: "Sprint planning", ...at(0, "10:00", "11:30"), location: "Room Mars", alarms: [{ minutesBefore: 10 }] }],
  ["one-on-one", { title: "1:1 with Ada", ...at(1, "11:00", "11:30"), location: "Call" }],
  ["design-review", { title: "Design review", ...at(2, "13:00", "14:30"), location: "Room Jupiter", description: "The new navigation. Bring the prototype.", alarms: [{ minutesBefore: 15 }] }],
  ["client-call", { title: "Client call: Harbor", ...at(3, "12:00", "13:00"), location: "Video call", url: "https://example.com/call/harbor" }],
  ["lunch", { title: "Lunch with Niko", ...at(3, "12:30", "13:15"), location: "Bistro" }],
  ["prep", { title: "Prep the quarterly review", ...at(3, "12:45", "13:30") }],
  ["quarterly", { title: "Quarterly review", ...at(4, "14:00", "16:00"), location: "Big room", description: "Numbers of the quarter, then the plan for the next one.", alarms: [{ minutesBefore: 30 }] }],
  ["vacation", { title: "Ada on vacation", start: { day: day(2) }, end: { day: addDays(day(2), 3) } }],
  // The client takes iCalendar's end: the day after the last one (the tools and views show the last day, included).
  ["release", { title: "Release day", start: { day: day(4) }, end: { day: day(5) }, alarms: [{ minutesBefore: 0 }] }],
  ["conference", { title: "Conference: Craft of Interfaces", start: { ms: on(addDays(monday, 8), "09:00") }, end: { ms: on(addDays(monday, 10), "17:00") }, location: "Hall B" }],
  ["retro", { title: "Retrospective", ...at(4, "16:30", "17:00"), status: "TENTATIVE" }],
  // Today gets an appointment of its own, whichever day of the week it is.
  weekend
    ? ["brunch", { title: "Brunch with Nina", start: { ms: on(today, "11:00") }, end: { ms: on(today, "12:30") }, location: "Café Central" }]
    : ["dentist", { title: "Dentist", start: { ms: on(today, "16:00") }, end: { ms: on(today, "16:45") }, location: "Clinic", alarms: [{ minutesBefore: 60 }] }],
];

const due = (offset: number) => ({ day: addDays(today, offset) });
const dueAt = (time: string) => ({ ms: on(today, time) });
const LISTS: [string, string, [string, ReminderInput][]][] = [
  ["Demo: Personal", "#e9d859", [
    ["renew-passport", { title: "Renew the passport", due: due(30), priority: 1, categories: ["admin"] }],
    ["book-dentist", { title: "Book the next dentist appointment", due: dueAt("09:00"), alarms: [{ minutesBefore: 0 }] }],
    ["return-books", { title: "Return the library books", due: due(-2) }],
    ["gift", { title: "Buy a gift for Mom", due: due(5), priority: 5, categories: ["family"] }],
    ["plants", { title: "Water the plants" }],
    ["letter", { title: "Send the letter to the landlord", due: due(-1), completed: true }],
  ]],
  ["Demo: Work", "#7e22ce", [
    ["send-invoice", { title: "Send the invoice to Harbor", due: due(-1), priority: 1, categories: ["client", "money"] }],
    ["prepare-review", { title: "Prepare the quarterly review", due: dueAt("13:00"), priority: 1, alarms: [{ minutesBefore: 60 }], location: "Office" }],
    ["roadmap", { title: "Update the roadmap", due: due(3), priority: 5 }],
    ["tax-office", { title: "Reply to the tax office", due: due(10) }],
    ["backlog", { title: "Clean up the backlog", priority: 9 }],
    ["offsite", { title: "Plan the team off-site" }],
  ]],
  ["Demo: Shopping", "#157f3c", [
    ["groceries", { title: "Milk, bread, coffee", categories: ["home"] }],
    ["shoes", { title: "New running shoes", due: due(7), priority: 9, categories: ["sport"] }],
    ["bulbs", { title: "Light bulbs for the hallway", categories: ["home"] }],
  ]],
];

const team = await home("Demo: Team", "events", "#1d4ed8");
await clear(team);
for (const [name, input] of EVENTS) {
  try {
    await client.createEvent(team.id, input, uid(name));
  } catch (err) {
    throw new Error(`Could not create the event "${input.title}": ${(err as Error).message}`, { cause: err });
  }
}
console.log(`events: ${EVENTS.length} in "${team.title}" (${team.id})`);

for (const [title, color, reminders] of LISTS) {
  const list = await home(title, "reminders", color);
  await clear(list);
  for (const [name, input] of reminders) {
    try {
      await client.createReminder(list.id, input, uid(name));
    } catch (err) {
      throw new Error(`Could not create the reminder "${input.title}": ${(err as Error).message}`, { cause: err });
    }
  }
  console.log(`reminders: ${reminders.length} in "${list.title}" (${list.id})`);
}
console.log(`Done. Today is ${today} (${tz}).`);
