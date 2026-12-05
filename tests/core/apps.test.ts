import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { createServer } from "../../src/server/server.js";
import { buildAgenda, buildCalendar, buildReminders, coversDay, dayLabel, eventsBetween, ViewInputError } from "../../src/server/apps/builders.js";
import { UI_URI, VIEW_TOOL_NAMES } from "../../src/server/apps/register.js";
import { loadBase } from "../../src/server/apps/data.js";
import { buildEvent } from "../../src/server/nextcloud/events.js";
import { buildTodo } from "../../src/server/nextcloud/todos.js";
import { HOME, ms, nextcloud, TZ, type FakeNextcloud } from "./fakenc.js";

/** Saturday, 5 December 2026, ten in the morning in Warsaw. */
const NOW = ms("2026-12-05T10:00:00+01:00");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

/** A week as a real account has it: two calendars with events, a read-only one, and a reminder list. */
function seeded(): FakeNextcloud {
  const nc = nextcloud();
  const put = (href: string, data: string) => nc.objects.set(`${HOME}${href}`, { etag: href, data });
  const event = (href: string, uid: string, input: Parameters<typeof buildEvent>[0]) => put(href, buildEvent(input, uid, TZ).toString());
  event("personal/lunch.ics", "lunch", { title: "Lunch with Ada", start: { ms: ms("2026-12-05T13:00:00+01:00") }, end: { ms: ms("2026-12-05T14:00:00+01:00") }, location: "Bistro" });
  event("personal/review.ics", "review", { title: "Quarterly review", start: { ms: ms("2026-12-08T10:00:00+01:00") }, description: "Prepare the numbers." });
  event("personal/yoga.ics", "yoga", { title: "Yoga", start: { ms: ms("2026-12-07T18:00:00+01:00") }, rrule: "FREQ=DAILY;COUNT=3" });
  event("personal/offsite.ics", "offsite", { title: "Off-site", start: { day: "2026-12-09" }, end: { day: "2026-12-11" } });
  event("personal/old.ics", "old", { title: "Long ago", start: { ms: ms("2026-11-20T10:00:00+01:00") } });
  event("work/standup.ics", "standup", { title: "Standup", start: { ms: ms("2026-12-05T09:00:00+01:00") }, end: { ms: ms("2026-12-05T09:15:00+01:00") } });
  event("contact_birthdays/birthday.ics", "birthday", { title: "Ada's birthday", start: { day: "2026-12-06" } });
  const todo = (uid: string, input: Parameters<typeof buildTodo>[0]) => put(`tasks/${uid}.ics`, buildTodo(input, uid, TZ).toString());
  todo("late", { title: "Pay the invoice", due: { day: "2026-12-01" }, priority: 1 });
  todo("today", { title: "Call the bank", due: { ms: ms("2026-12-05T14:00:00+01:00") } });
  todo("week", { title: "Buy tickets", due: { day: "2026-12-08" } });
  todo("later", { title: "Renew the passport", due: { day: "2027-01-15" } });
  todo("someday", { title: "Read the manual" });
  todo("done", { title: "Send the letter", due: { day: "2026-12-03" }, completed: true });
  return nc;
}

const ctxOf = (nc: FakeNextcloud) => ({ client: nc.client, config: nc.config });
const titles = (cards: { title: string }[]) => cards.map((c) => c.title);

describe("the agenda", () => {
  it("shows today and the six days after it: events in order, reminders on the day they are due, overdue apart", async () => {
    const nc = seeded();
    const { view, summary } = await buildAgenda(ctxOf(nc));
    expect(view.view).toBe("agenda");
    expect(view.days.map((d) => d.day)).toEqual(["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]);
    expect(titles(view.days[0]!.events)).toEqual(["Standup", "Lunch with Ada"]);
    // A whole-day event comes before the others, and one that spans days is in each of them.
    expect(titles(view.days[1]!.events)).toEqual(["Ada's birthday"]);
    expect(titles(view.days[4]!.events)).toEqual(["Off-site", "Yoga"]);
    expect(titles(view.days[5]!.events)).toEqual(["Off-site"]);
    expect(titles(view.days[2]!.reminders)).toEqual([]);
    expect(titles(view.days[0]!.reminders)).toEqual(["Call the bank"]);
    expect(titles(view.days[3]!.reminders)).toEqual(["Buy tickets"]);
    expect(titles(view.overdue)).toEqual(["Pay the invoice"]);
    expect(view.undated).toBe(1);
    expect(view.counts).toEqual({ events: 9, reminders: 2, overdue: 1 });
    expect(view).toMatchObject({ timezone: TZ, today: "2026-12-05", now: "2026-12-05T10:00:00+01:00", source: { tool: "nextcloud_show_agenda", args: {} } });
    expect(view.links).toEqual({ calendar: "http://cloud.test/apps/calendar/", tasks: "http://cloud.test/apps/tasks/" });
    expect(view.calendars.map((c) => c.id)).toEqual(["personal", "work", "contact_birthdays"]);
    expect(view.lists.map((c) => c.id)).toEqual(["tasks"]);
  });

  it("gives each item what the view needs to change it: uid, the happening's place in a series, the calendar", async () => {
    const { view } = await buildAgenda(ctxOf(seeded()));
    const [offsite, yoga] = view.days[4]!.events;
    expect(offsite).toMatchObject({ key: "offsite", uid: "offsite", occurrence: null, repeats: null, changed: false, allDay: true, start: "2026-12-09", end: "2026-12-10", calendarId: "personal", calendarTitle: "Personal", calendarColor: "#00679e", writable: true });
    expect(yoga).toMatchObject({ key: "yoga|2026-12-09T18:00:00+01:00", uid: "yoga", occurrence: "2026-12-09T18:00:00+01:00", repeats: "Every day, 3 times.", start: "2026-12-09T18:00:00+01:00" });
    expect(view.days[1]!.events[0]).toMatchObject({ calendarId: "contact_birthdays", writable: false });
    expect(view.days[0]!.reminders[0]).toMatchObject({ uid: "today", listId: "tasks", listTitle: "Tasks", completed: false, due: "2026-12-05T14:00:00+01:00" });
  });

  it("summarizes for the model without the user having to read it back", async () => {
    const { summary } = await buildAgenda(ctxOf(seeded()));
    expect(summary).toContain("Agenda for Sat 5 Dec to Fri 11 Dec (Europe/Warsaw): 9 events, 2 reminders due, 1 overdue, 1 without a date.");
    expect(summary).toContain("Overdue:\n  - Pay the invoice (Tasks), due Tue 1 Dec (4 days overdue) · uid:late");
    expect(summary).toContain("Sat 5 Dec (today):\n  - 09:00–09:15 Standup (Work) · uid:standup\n  - 13:00–14:00 Lunch with Ada (Personal), Bistro · uid:lunch\n  - Due: Call the bank (Tasks), due Sat 5 Dec 14:00 · uid:today");
    expect(summary).toContain("  - All day 9 Dec to 10 Dec: Off-site (Personal) · uid:offsite");
    expect(summary).toContain("Yoga (Personal) · uid:yoga · occurrence:2026-12-07T18:00:00+01:00 · repeats: Every day, 3 times.");
    expect(summary).toContain("Do not repeat the lists back in full.");
  });

  it("takes a number of days and one calendar, and passes on what could not be read", async () => {
    const nc = seeded();
    const { view } = await buildAgenda(ctxOf(nc), { days: 2, calendar: "Work" });
    expect(view.days.map((d) => d.day)).toEqual(["2026-12-05", "2026-12-06"]);
    expect(titles(view.days[0]!.events)).toEqual(["Standup"]);
    expect(view.source.args).toEqual({ days: 2, calendar: "work" });
    await expect(buildAgenda(ctxOf(nc), { days: 0 })).rejects.toBeInstanceOf(ViewInputError);
    await expect(buildAgenda(ctxOf(nc), { days: 15 })).rejects.toThrow(/1 to 14/);
    // A reminder list does not hold events.
    await expect(buildAgenda(ctxOf(nc), { calendar: "tasks" })).rejects.toThrow(/"Tasks" is a reminder list/);
    const wrong = await buildAgenda(ctxOf(nc), { calendar: "persnal" }).catch((err: unknown) => (err instanceof ViewInputError ? err : null));
    expect(wrong?.next.join(" ")).toContain('Did you mean "Personal"?');
  });
});

describe("the calendar", () => {
  it("centres a week on the day asked for and loads weeks around it to grow into", async () => {
    const nc = seeded();
    const { view, summary } = await buildCalendar(ctxOf(nc), { date: "2026-12-09" });
    expect(view).toMatchObject({ view: "calendar", mode: "week", anchor: "2026-12-09", from: "2026-10-26", to: "2027-01-24", calendarId: null, calendarTitle: null, source: { tool: "nextcloud_show_calendar", args: { mode: "week", date: "2026-12-09" } } });
    // Everything in the window loaded, the week's happenings included, by start.
    expect(view.events.map((e) => [e.title, e.start.slice(0, 10)])).toEqual([
      ["Long ago", "2026-11-20"],
      ["Standup", "2026-12-05"],
      ["Lunch with Ada", "2026-12-05"],
      ["Ada's birthday", "2026-12-06"],
      ["Yoga", "2026-12-07"],
      ["Quarterly review", "2026-12-08"],
      ["Yoga", "2026-12-08"],
      ["Off-site", "2026-12-09"],
      ["Yoga", "2026-12-09"],
    ]);
    expect(summary).toContain("Week of 7 Dec to Sun 13 Dec (Europe/Warsaw): 4 days with events.");
    expect(summary).toContain(
      "Mon 7 Dec: 18:00 Yoga [Personal] uid:yoga · occurrence:2026-12-07T18:00:00+01:00\n" +
        "Tue 8 Dec: 10:00 Quarterly review [Personal] uid:review; 18:00 Yoga [Personal] uid:yoga · occurrence:2026-12-08T18:00:00+01:00\n" +
        "Wed 9 Dec: all day Off-site [Personal] uid:offsite; 18:00 Yoga [Personal] uid:yoga · occurrence:2026-12-09T18:00:00+01:00\n" +
        "Thu 10 Dec: all day Off-site [Personal] uid:offsite",
    );
    expect(summary).toContain("a week grid");
  });

  it("shows a month, with the whole six-week grid loaded around it", async () => {
    const { view, summary } = await buildCalendar(ctxOf(seeded()), { mode: "month", date: "2026-12-20" });
    // The grid runs from Monday 30 November; two more weeks on either side are loaded.
    expect(view).toMatchObject({ mode: "month", anchor: "2026-12-20", from: "2026-11-16", to: "2027-01-25" });
    expect(summary).toContain("December 2026 (Europe/Warsaw): 6 days with events.");
    expect(summary).toContain("Sat 5 Dec: 09:00 Standup [Work] uid:standup; 13:00 Lunch with Ada [Personal] uid:lunch\nSun 6 Dec: all day Ada's birthday [Contact birthdays] uid:birthday");
    expect(summary).not.toContain("Long ago");
    expect(summary).toContain("a month grid");
  });

  it("defaults to the week of today, takes a calendar, and refuses what it cannot show", async () => {
    const nc = seeded();
    const { view } = await buildCalendar(ctxOf(nc));
    expect(view).toMatchObject({ mode: "week", anchor: "2026-12-05", source: { args: { mode: "week" } } });
    const work = await buildCalendar(ctxOf(nc), { calendar: "personal" });
    expect(work.view).toMatchObject({ calendarId: "personal", calendarTitle: "Personal" });
    expect(work.summary).toContain(" in Personal.");
    await expect(buildCalendar(ctxOf(nc), { mode: "year" })).rejects.toThrow(/week" or "month/);
    await expect(buildCalendar(ctxOf(nc), { date: "tomorrow" })).rejects.toThrow(/Cannot read the date/);
    // An empty date is no date: the week of today.
    expect((await buildCalendar(ctxOf(nc), { date: "" })).view.anchor).toBe("2026-12-05");
    const timed = await buildCalendar(ctxOf(nc), { date: "2026-12-09T15:00" });
    expect(timed.view.anchor).toBe("2026-12-09");
  });

  it("loads the events of any window, for the view to extend itself", async () => {
    const nc = seeded();
    const base = await loadBase(ctxOf(nc));
    const { events, notes } = await eventsBetween(ctxOf(nc), base, "2026-12-07", "2026-12-07", null);
    expect(events.map((e) => e.title)).toEqual(["Yoga"]);
    expect(notes).toEqual([]);
  });
});

describe("the reminders", () => {
  it("shows the open ones, newest order by due date, grouped as asked", async () => {
    const { view, summary } = await buildReminders(ctxOf(seeded()));
    expect(view).toMatchObject({ view: "reminders", grouping: "due", truncated: false, source: { tool: "nextcloud_show_reminders", args: {} } });
    expect(view.reminders.map((r) => [r.title, r.due])).toEqual([
      ["Pay the invoice", "2026-12-01"],
      ["Call the bank", "2026-12-05T14:00:00+01:00"],
      ["Buy tickets", "2026-12-08"],
      ["Renew the passport", "2027-01-15"],
      ["Read the manual", null],
    ]);
    expect(view.reminders[0]).toMatchObject({ listId: "tasks", listTitle: "Tasks", priority: 1, completed: false, percent: 0 });
    expect(summary).toContain("Reminders (Europe/Warsaw), open: 5 shown; 1 overdue, 1 due today, 1 next 7 days, 1 later, 1 without a date.");
    expect(summary).toContain("Overdue:\n  - Pay the invoice (Tasks), due Tue 1 Dec (4 days overdue) · uid:late");
    expect(summary).toContain("grouped by due date");
  });

  it("filters as the list tool does, by list, status and text, and takes the grouping", async () => {
    const nc = seeded();
    const grouped = await buildReminders(ctxOf(nc), { group_by: "priority" });
    expect(grouped.view.grouping).toBe("priority");
    expect(grouped.view.source.args).toEqual({ group_by: "priority" });
    const done = await buildReminders(ctxOf(nc), { status: "completed" });
    expect(titles(done.view.reminders)).toEqual(["Send the letter"]);
    expect(done.summary).toContain("completed: 1 shown, 0 of them open");
    const found = await buildReminders(ctxOf(nc), { search: "ticket" });
    expect(titles(found.view.reminders)).toEqual(["Buy tickets"]);
    expect(found.view.source.args).toEqual({ search: "ticket" });
    expect(titles((await buildReminders(ctxOf(nc), { list: "Tasks" })).view.reminders)).toHaveLength(5);
    await expect(buildReminders(ctxOf(nc), { list: "personal" })).rejects.toThrow(/"Personal" is a calendar/);
  });
});

describe("day helpers of the views", () => {
  it("names a day as the model reads it, with the year when it is not this one", () => {
    expect(dayLabel("2026-12-05", "2026-12-05")).toBe("Sat 5 Dec");
    expect(dayLabel("2027-01-15", "2026-12-05")).toBe("Fri, 15 Jan 2027");
  });

  it("knows whether an event takes part of a day, an all-day one to its last day included", () => {
    const allDay = { key: "a", uid: "a", occurrence: null, repeats: null, changed: false, calendarId: "p", calendarTitle: "P", calendarColor: null, writable: true, title: "x", description: null, location: null, url: null, status: null, allDay: true, start: "2026-12-09", end: "2026-12-10" };
    expect(coversDay(allDay, "2026-12-08", TZ)).toBe(false);
    expect(coversDay(allDay, "2026-12-09", TZ)).toBe(true);
    expect(coversDay(allDay, "2026-12-10", TZ)).toBe(true);
    expect(coversDay(allDay, "2026-12-11", TZ)).toBe(false);
    const timed = { ...allDay, allDay: false, start: "2026-12-09T23:30:00+01:00", end: "2026-12-10T00:30:00+01:00" };
    expect(coversDay(timed, "2026-12-09", TZ)).toBe(true);
    expect(coversDay(timed, "2026-12-10", TZ)).toBe(true);
    expect(coversDay(timed, "2026-12-11", TZ)).toBe(false);
  });
});

describe("registration with a real McpServer", () => {
  async function connect(nc: FakeNextcloud, html = "<!doctype html><title>views</title>") {
    const server: McpServer = createServer(ctxOf(nc), html);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
    await client.connect(clientSide);
    return client;
  }
  const textOf = (r: unknown) => JSON.stringify(r);

  it("offers the three view tools to the model, each pointing at the view resource", async () => {
    const client = await connect(seeded());
    const { tools } = await client.listTools();
    const views = tools.filter((t) => VIEW_TOOL_NAMES.includes(t.name as (typeof VIEW_TOOL_NAMES)[number]));
    expect(views.map((t) => t.name)).toEqual([...VIEW_TOOL_NAMES]);
    for (const t of views) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true });
      expect((t._meta as Record<string, unknown>)?.ui, t.name).toEqual({ resourceUri: UI_URI });
    }
    // The tool the calendar view loads more events with is marked as the view's own: hosts keep
    // such tools from the model (the server SDK itself lists them, as the spec leaves that to the host).
    const own = tools.find((t) => t.name === "nextcloud_ui_events")!;
    expect((own._meta as Record<string, unknown>)?.ui).toEqual({ resourceUri: UI_URI, visibility: ["app"] });
  });

  it("serves the view bundle as one HTML resource", async () => {
    const client = await connect(seeded(), "<!doctype html><title>the bundle</title>");
    const r = await client.readResource({ uri: UI_URI });
    expect(r.contents[0]).toMatchObject({ uri: UI_URI, mimeType: "text/html;profile=mcp-app", text: "<!doctype html><title>the bundle</title>" });
    expect((r.contents[0]!._meta as Record<string, unknown>)?.ui).toMatchObject({ prefersBorder: false });
  });

  it("answers a show tool with the view for the UI and the summary for the model", async () => {
    const client = await connect(seeded());
    const r = (await client.callTool({ name: "nextcloud_show_agenda", arguments: { days: 2 } })) as { isError?: boolean; content: { type: string; text?: string }[]; structuredContent: Record<string, unknown> };
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ view: "agenda", timezone: TZ, today: "2026-12-05" });
    expect((r.structuredContent.days as unknown[]).length).toBe(2);
    expect(r.content[0]).toMatchObject({ type: "text" });
    expect(r.content[0]!.text).toContain("Agenda for Sat 5 Dec to Sun 6 Dec");
  });

  it("answers a show tool's bad input as an error the model can act on", async () => {
    const client = await connect(seeded());
    const r = (await client.callTool({ name: "nextcloud_show_calendar", arguments: { mode: "year" } })) as { isError?: boolean; content: { text?: string }[] };
    // The schema refuses it before the handler runs, with the SDK's own wording.
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/week.*month|month.*week/);
  });

  it("loads events for the view through its own app-only tool", async () => {
    const client = await connect(seeded());
    const r = (await client.callTool({ name: "nextcloud_ui_events", arguments: { from: "2026-12-07", to: "2026-12-08" } })) as { isError?: boolean; structuredContent: { events: { title: string }[]; from: string; to: string } };
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ from: "2026-12-07", to: "2026-12-08" });
    expect(r.structuredContent.events.map((e) => e.title).sort()).toEqual(["Quarterly review", "Yoga", "Yoga"]);
    const bad = (await client.callTool({ name: "nextcloud_ui_events", arguments: { from: "2026-12-08", to: "2026-12-07" } })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
  });
});
