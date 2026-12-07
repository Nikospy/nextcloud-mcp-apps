/**
 * The view builders against a live Nextcloud: what the agenda, the calendar and the reminders
 * views get, built from what the server really gives back. Needs a disposable instance; see
 * tests/core/live.ts. The dates are relative to today, so the suite holds whatever day it runs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildAgenda, buildCalendar, buildReminders } from "../../src/server/apps/builders.js";
import { addDays, dayIn, startOfWeek, toZonedIso } from "../../src/server/domain/dates.js";
import type { EventInput, NcCalendar, ReminderInput } from "../../src/server/nextcloud/types.js";
import { at, empty, live, LIVE, scratch } from "./live.js";

describe.skipIf(!LIVE)("the views against a live Nextcloud", () => {
  const { client, timezone: tz, ctx } = live();
  const stamp = Date.now().toString(36);
  let cal: NcCalendar;
  let list: NcCalendar;
  let today = "";
  const named = (title: string) => `${title} ${stamp}`;

  /** "10:00" on the user's clock. */
  const clock = (iso: string) => toZonedIso(Date.parse(iso), tz).slice(11, 16);
  const titles = (cards: { title: string }[]) => cards.map((c) => c.title);

  beforeAll(async () => {
    ({ events: cal, reminders: list } = await scratch(client, tz));
    today = dayIn(tz);
    const day = (n: number) => addDays(today, n);
    const at_ = (n: number, time: string) => at(`${day(n)}T${time}`, tz);
    const events: [string, EventInput][] = [
      ["standup", { title: named("Stand-up"), start: { ms: at_(1, "10:00") }, end: { ms: at_(1, "10:30") }, location: "Room 1" }],
      // Today and the two days after: its end is the day after the last one.
      ["offsite", { title: named("Off-site"), start: { day: day(0) }, end: { day: day(3) } }],
      ["series", { title: named("Daily sync"), start: { ms: at_(3, "09:00") }, end: { ms: at_(3, "09:15") }, rrule: "FREQ=DAILY;COUNT=3" }],
      // Past midnight: on two days of the agenda.
      ["late", { title: named("Late dinner"), start: { ms: at_(1, "22:30") }, end: { ms: at_(2, "00:30") } }],
    ];
    const reminders: [string, ReminderInput][] = [
      ["dueToday", { title: named("Buy bread"), due: { ms: at_(0, "17:00") }, priority: 1 }],
      ["overdue", { title: named("Pay rent"), due: { day: day(-2) } }],
      ["undated", { title: named("Call the dentist") }],
      ["done", { title: named("Sent the letter"), due: { day: day(0) }, completed: true }],
    ];
    for (const [key, input] of events) ids[key] = (await client.createEvent(cal.id, input)).event.uid;
    for (const [key, input] of reminders) ids[key] = (await client.createReminder(list.id, input)).reminder.uid;
  }, 60_000);

  afterAll(async () => {
    if (cal && list) await empty(client, cal, list, tz);
  }, 60_000);

  const ids: Record<string, string> = {};

  it("agenda: every day from today with what is on it, overdue apart and finished ones out", async () => {
    const { view, summary } = await buildAgenda(ctx, { days: 7, calendar: cal.id });
    expect(view).toMatchObject({ view: "agenda", today, timezone: tz });
    expect(view.days.map((d) => d.day)).toEqual(Array.from({ length: 7 }, (_, i) => addDays(today, i)));
    const day = (n: number) => view.days[n]!;
    // Whole-day events first, then by start; an event that goes past midnight is in each of its days.
    expect(titles(day(0).events)).toEqual([named("Off-site")]);
    expect(titles(day(1).events)).toEqual([named("Off-site"), named("Stand-up"), named("Late dinner")]);
    expect(titles(day(2).events)).toEqual([named("Off-site"), named("Late dinner")]);
    expect(titles(day(6).events)).toEqual([]);
    expect(day(1).events[1]).toMatchObject({ uid: ids.standup, calendarId: cal.id, calendarTitle: cal.title, location: "Room 1", allDay: false, occurrence: null, repeats: null, changed: false, writable: true });
    expect(clock(day(1).events[1]!.start)).toBe("10:00");
    expect(clock(day(1).events[1]!.end)).toBe("10:30");
    // An all-day event's last day, included.
    expect(day(0).events[0]).toMatchObject({ allDay: true, start: today, end: addDays(today, 2) });
    // Three happenings on three days, each known by its own occurrence.
    for (const n of [3, 4, 5]) {
      expect(day(n).events).toHaveLength(1);
      expect(day(n).events[0]).toMatchObject({ uid: ids.series, key: `${ids.series}|${day(n).events[0]!.occurrence}` });
      expect(day(n).events[0]!.repeats).toMatch(/day/i);
    }
    expect(new Set([3, 4, 5].map((n) => day(n).events[0]!.occurrence)).size).toBe(3);

    // Reminders come from every list: the instance's own may be due too, so: what is ours is there.
    expect(titles(day(0).reminders)).toContain(named("Buy bread"));
    expect(titles(view.overdue)).toContain(named("Pay rent"));
    expect(view.undated).toBeGreaterThanOrEqual(1);
    expect([...view.days.flatMap((d) => d.reminders), ...view.overdue].some((r) => r.title === named("Sent the letter"))).toBe(false);
    expect(view.counts.events).toBe(9);
    expect(view.counts.overdue).toBeGreaterThanOrEqual(1);
    expect(summary).toMatch(new RegExp(`^Agenda for .* to .* \\(${tz.replace("/", "\\/")}\\): 9 events, \\d+ reminders due, \\d+ overdue, \\d+ without a date\\.`));
    expect(summary).toContain(`Due: Buy bread ${stamp} (${list.title}), due`);
    expect(summary).toContain(`10:00–10:30 Stand-up ${stamp} (${cal.title}), Room 1 · uid:${ids.standup}`);
    expect(summary).toMatch(new RegExp(`All day( \\d+ \\w+ to \\d+ \\w+)?: Off-site ${stamp} \\(${cal.title}\\) · uid:${ids.offsite.replaceAll(".", "\\.")}`));
    // The way the view asks for itself again.
    expect(view.source).toEqual({ tool: "nextcloud_show_agenda", args: { days: 7, calendar: cal.id } });
    expect(view.calendars.map((c) => c.id)).toContain(cal.id);
    expect(view.lists.map((c) => c.id)).toContain(list.id);
    expect(view.links).toEqual({ calendar: `${client.baseUrl.replace(/\/+$/, "")}/apps/calendar/`, tasks: `${client.baseUrl.replace(/\/+$/, "")}/apps/tasks/` });
  });

  it("calendar: the week with what is on its days, and the month around a day", async () => {
    const week = await buildCalendar(ctx, { mode: "week", calendar: cal.id });
    expect(week.view).toMatchObject({ view: "calendar", mode: "week", anchor: today, calendarId: cal.id, calendarTitle: cal.title });
    // Every happening is loaded, whatever week it falls in.
    expect(titles(week.view.events).sort()).toEqual([named("Daily sync"), named("Daily sync"), named("Daily sync"), named("Late dinner"), named("Off-site"), named("Stand-up")].sort());
    expect(week.view.events.every((e) => e.calendarId === cal.id)).toBe(true);
    // Six weeks around the shown one, for the view to grow into.
    const monday = startOfWeek(today);
    expect(week.view.from).toBe(addDays(monday, -42));
    expect(week.view.to).toBe(addDays(monday, 48));
    // The days with events are ours from today up to the end of the week.
    const daysWithEvents = Array.from({ length: 6 }, (_, i) => addDays(today, i)).filter((d) => d <= addDays(monday, 6)).length;
    expect(week.summary).toContain(`: ${daysWithEvents} days with events in ${cal.title}.`);
    expect(week.summary).toContain(`all day Off-site ${stamp}`);
    expect(week.summary).toContain(`10:00 Stand-up ${stamp} [${cal.title}] uid:${ids.standup}`);
    expect(week.summary).toContain("nextcloud_update_event");

    const month = await buildCalendar(ctx, { mode: "month", calendar: cal.id });
    expect(month.view).toMatchObject({ view: "calendar", mode: "month", anchor: today });
    const first = `${today.slice(0, 7)}-01`;
    expect(month.view.from).toBe(addDays(startOfWeek(first), -14));
    expect(month.view.to).toBe(addDays(startOfWeek(first), 56));
    expect(month.summary).toMatch(new RegExp(`^[A-Z][a-z]+ \\d{4} \\(${tz.replace("/", "\\/")}\\): \\d+ days? with events in ${cal.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.`));
    expect(month.view.source).toEqual({ tool: "nextcloud_show_calendar", args: { mode: "month", calendar: cal.id } });
  });

  it("reminders: open ones by due date, finished ones only when asked, one list on its own", async () => {
    const open = await buildReminders(ctx, { list: list.id });
    expect(open.view).toMatchObject({ view: "reminders", grouping: "due", truncated: false });
    // By what is due first; the ones without a date last.
    expect(titles(open.view.reminders)).toEqual([named("Pay rent"), named("Buy bread"), named("Call the dentist")]);
    expect(open.view.reminders[1]).toMatchObject({ uid: ids.dueToday, listId: list.id, listTitle: list.title, completed: false, completedAt: null, priority: 1, percent: 0, due: toZonedIso(at(`${today}T17:00`, tz), tz), start: null, categories: [] });
    expect(open.summary).toMatch(new RegExp(`^Reminders of ${list.title} \\(${tz.replace("/", "\\/")}\\), open: 3 shown; 1 overdue, 1 due today, 0 next 7 days, 0 later, 1 without a date\\.`));
    expect(open.summary).toContain(`Overdue:\n  - Pay rent ${stamp} (${list.title}), due`);
    expect(open.summary).toContain("Due today:");
    expect(open.view.source).toEqual({ tool: "nextcloud_show_reminders", args: { list: list.id } });

    const all = await buildReminders(ctx, { list: list.id, status: "all" });
    expect(titles(all.view.reminders)).toContain(named("Sent the letter"));
    expect(all.view.reminders.find((r) => r.uid === ids.done)).toMatchObject({ completed: true, completedAt: expect.stringMatching(/^\d{4}-/) });
    const finished = await buildReminders(ctx, { list: list.id, status: "completed" });
    expect(titles(finished.view.reminders)).toEqual([named("Sent the letter")]);
    const searched = await buildReminders(ctx, { list: list.id, search: "dentist" });
    expect(titles(searched.view.reminders)).toEqual([named("Call the dentist")]);
    const byPriority = await buildReminders(ctx, { list: list.id, group_by: "priority" });
    expect(byPriority.view.grouping).toBe("priority");
  });

  it("says what is wrong with an argument, and the way out", async () => {
    await expect(buildAgenda(ctx, { days: 30 })).rejects.toMatchObject({ name: "ViewInputError", next: [expect.any(String)] });
    await expect(buildCalendar(ctx, { mode: "year" })).rejects.toMatchObject({ name: "ViewInputError" });
    await expect(buildCalendar(ctx, { calendar: `no such ${stamp}` })).rejects.toMatchObject({ name: "ViewInputError" });
    // A reminder list holds no events.
    await expect(buildAgenda(ctx, { calendar: list.id })).rejects.toMatchObject({ name: "ViewInputError" });
  });
});
