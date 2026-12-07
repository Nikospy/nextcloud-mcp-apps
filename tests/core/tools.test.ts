import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { toCalDavUtc } from "../../src/server/domain/dates.js";
import { buildEvent } from "../../src/server/nextcloud/events.js";
import { buildTodo } from "../../src/server/nextcloud/todos.js";
import { CORE_TOOL_NAMES, registerCoreTools } from "../../src/server/tools/core/index.js";
import { DEFAULT_COLLECTIONS, HOME, ms, nextcloud, prop, sabre, TZ } from "./fakenc.js";
import { makeTools } from "./harness.js";

/** Saturday, 5 December 2026, ten in the morning in Warsaw. */
const NOW = ms("2026-12-05T10:00:00+01:00");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const hourOfStart = (body: string) => Number(/DTSTART[^:]*:\d{8}T(\d{2})/.exec(body)![1]);
const putBodies = (nc: ReturnType<typeof nextcloud>) => nc.callsOf("PUT").map((c) => c.body!);
const titles = (r: { json: Record<string, any> }, key: string) => r.json[key].map((x: Record<string, unknown>) => x.title);
const words = (r: { json: Record<string, any> }) => [r.json.error, ...(r.json.next ?? [])].filter(Boolean).join(" ");

/** A VCALENDAR as another client may have stored it, one VEVENT, with the lines given. */
export const vevent = (lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Nextcloud//EN", "BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n") + "\r\n";

describe("registration", () => {
  it("registers the eleven tools, each with a schema the SDK accepts, a description and annotations", () => {
    const nc = nextcloud();
    const { tools } = nc.tools();
    expect([...tools.keys()].sort()).toEqual([...CORE_TOOL_NAMES].sort());
    expect(CORE_TOOL_NAMES).toHaveLength(11);
    for (const [name, t] of tools) {
      expect(name.startsWith("nextcloud_")).toBe(true);
      expect(() => z.toJSONSchema(t.config.inputSchema), name).not.toThrow();
      expect(t.config.description, name).toBeTruthy();
      expect(t.config.annotations, name).toMatchObject({ openWorldHint: false });
    }
    // The SDK checks the shapes when a real server registers them.
    expect(() => registerCoreTools(new McpServer({ name: "t", version: "0" }), { client: nc.client, config: nc.config })).not.toThrow();
  });

  it("declares reads read-only and deletions destructive", () => {
    const { tools } = nextcloud().tools();
    const ann = (n: string) => tools.get(n)!.config.annotations!;
    for (const n of ["nextcloud_workspace_metadata", "nextcloud_list_events", "nextcloud_get_event", "nextcloud_list_reminders"]) {
      expect(ann(n).readOnlyHint, n).toBe(true);
      expect(ann(n).destructiveHint, n).toBe(false);
    }
    for (const n of ["nextcloud_delete_event", "nextcloud_delete_reminder", "nextcloud_manage_calendar"]) expect(ann(n).destructiveHint, n).toBe(true);
    for (const n of ["nextcloud_create_event", "nextcloud_create_reminder"]) expect(ann(n).idempotentHint, n).toBe(false);
    for (const n of ["nextcloud_update_event", "nextcloud_update_reminder"]) expect(ann(n).idempotentHint, n).toBe(true);
  });
});

describe("nextcloud_workspace_metadata", () => {
  it("describes the account: calendars, lists, the defaults, the time and the rules", async () => {
    const { call } = nextcloud().tools();
    const r = await call("nextcloud_workspace_metadata");
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ now: "2026-12-05T10:00:00+01:00", today: "2026-12-05", timezone: TZ });
    expect(r.json.calendars.map((c: { id: string }) => c.id)).toEqual(["personal", "work", "contact_birthdays"]);
    expect(r.json.calendars[2]).toMatchObject({ id: "contact_birthdays", writable: false, shared: true, accepts: ["events"] });
    expect(r.json.reminder_lists).toEqual([expect.objectContaining({ id: "tasks", title: "Tasks", accepts: ["reminders"], writable: true })]);
    expect(r.json.defaults).toEqual({ calendar: { id: "personal", title: "Personal" }, reminder_list: { id: "tasks", title: "Tasks" } });
    expect(r.json.quickLookup.calendarIdByName).toEqual({ personal: "personal", work: "work", "contact birthdays": "contact_birthdays" });
    expect(r.json.reference.priorities).toEqual([
      { name: "none", value: 0 },
      { name: "high", value: 1 },
      { name: "medium", value: 5 },
      { name: "low", value: 9 },
    ]);
    expect(r.json.statistics).toBeUndefined();
    expect(r.json.next.join(" ")).toContain("nextcloud_list_events");
  });

  it("counts today's events and the open reminders per group when asked", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    nc.objects.set(`${HOME}personal/today.ics`, { etag: "1", data: buildEvent({ title: "Today", start: { ms: ms("2026-12-05T15:00:00+01:00") } }, "today", TZ).toString() });
    nc.objects.set(`${HOME}work/week.ics`, { etag: "2", data: buildEvent({ title: "In the week", start: { ms: ms("2026-12-08T15:00:00+01:00") } }, "week", TZ).toString() });
    for (const [uid, due] of [["late", "2026-12-01"], ["soon", "2026-12-05"], ["undated", null]] as const) {
      nc.objects.set(`${HOME}tasks/${uid}.ics`, { etag: "3", data: buildTodo({ title: uid, due: due ? { day: due } : null }, uid, TZ).toString() });
    }
    const r = await call("nextcloud_workspace_metadata", { include: ["statistics"] });
    expect(r.json.statistics).toMatchObject({ events_today: 1, events_next_7_days: 2, reminders_open: { overdue: 1, today: 1, week: 0, later: 0, none: 1 } });
    expect(r.json.calendars).toBeUndefined();
  });
});

describe("naming a calendar or list", () => {
  const start = "2026-12-10T10:00";

  it("takes an id, a title in any case, or a unique part of a title", async () => {
    const { call } = nextcloud().tools();
    for (const calendar of ["work", "WORK", "Work"]) {
      expect((await call("nextcloud_create_event", { title: "a", start, calendar })).json.calendar_id, calendar).toBe("work");
    }
    // What a name means is found first; whether it may take the item is the next question.
    expect((await call("nextcloud_create_event", { title: "a", start, calendar: "tasks" })).json).toMatchObject({ code: "unsupported_list" });
    expect((await call("nextcloud_create_reminder", { title: "a", list: "ask" })).json.list_id).toBe("tasks");
    expect((await call("nextcloud_create_reminder", { title: "a", list: "pers" })).json).toMatchObject({ code: "unsupported_list" });
  });

  it("does not guess an unknown name: it offers the closest and where to look", async () => {
    const { call } = nextcloud().tools();
    const r = await call("nextcloud_create_event", { title: "a", start, calendar: "persnal" });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ code: "invalid_input", error: expect.stringContaining('"persnal"') });
    expect(words(r)).toContain('Did you mean "Personal"?');
    expect(words(r)).toContain("nextcloud_workspace_metadata");
    // Nothing reached Nextcloud.
    expect(nextcloud().callsOf("PUT")).toEqual([]);
  });

  it("names the candidates when a part matches several", async () => {
    const collections = [...DEFAULT_COLLECTIONS, { id: "clients", title: "Client calls", components: "VEVENT" as const, color: "#112233", readOnly: false }, { id: "client-notes", title: "Client notes", components: "VEVENT" as const, color: "#112233", readOnly: false }];
    const r = await nextcloud(undefined, collections).tools().call("nextcloud_create_event", { title: "a", start, calendar: "client" });
    expect(r.isError).toBe(true);
    expect(words(r)).toContain("Client calls (clients); Client notes (client-notes)");
  });

  it("uses the first calendar or list this account may write to, and says which", async () => {
    const { call } = nextcloud().tools();
    const event = await call("nextcloud_create_event", { title: "a", start });
    expect(event.json.calendar_id).toBe("personal");
    expect(words(event)).toContain('went to "Personal" (personal)');
    const reminder = await call("nextcloud_create_reminder", { title: "a" });
    expect(reminder.json.list_id).toBe("tasks");
    expect(words(reminder)).toContain('went to "Tasks" (tasks)');
  });

  it("asks for a list to be created when the account has none it may write to", async () => {
    const nc = nextcloud(undefined, DEFAULT_COLLECTIONS.filter((c) => c.components !== "VTODO"));
    const r = await nc.tools().call("nextcloud_create_reminder", { title: "a" });
    expect(r.isError).toBe(true);
    expect(words(r)).toContain('nextcloud_manage_calendar: action=create, kind="reminders"');
    expect(nc.callsOf("PUT")).toEqual([]);
  });
});

describe("nextcloud_list_events", () => {
  function week(nc: ReturnType<typeof nextcloud>) {
    nc.objects.set(`${HOME}personal/lunch.ics`, { etag: "1", data: buildEvent({ title: "Lunch with Ada", start: { ms: ms("2026-12-05T13:00:00+01:00") }, end: { ms: ms("2026-12-05T14:00:00+01:00") }, location: "Bistro" }, "lunch", TZ).toString() });
    nc.objects.set(`${HOME}personal/review.ics`, { etag: "2", data: buildEvent({ title: "Quarterly review", start: { ms: ms("2026-12-08T10:00:00+01:00") }, description: "Prepare the numbers for Q4." }, "review", TZ).toString() });
    nc.objects.set(`${HOME}personal/yoga.ics`, { etag: "3", data: buildEvent({ title: "Yoga", start: { ms: ms("2026-12-07T18:00:00+01:00") }, rrule: "FREQ=DAILY;COUNT=3" }, "yoga", TZ).toString() });
    nc.objects.set(`${HOME}personal/old.ics`, { etag: "4", data: buildEvent({ title: "Long ago", start: { ms: ms("2026-11-20T10:00:00+01:00") } }, "old", TZ).toString() });
    nc.objects.set(`${HOME}work/standup.ics`, { etag: "5", data: buildEvent({ title: "Standup", start: { ms: ms("2026-12-05T09:00:00+01:00") }, end: { ms: ms("2026-12-05T09:15:00+01:00") } }, "standup", TZ).toString() });
    return nc;
  }

  it("lists today and the 7 days after it, repeating events expanded, newest last", async () => {
    const nc = week(nextcloud());
    const r = await nc.tools().call("nextcloud_list_events");
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ from: "2026-12-05T00:00:00+01:00", to: "2026-12-12T00:00:00+01:00", count: 6, matched: 6, calendar: null, search: null });
    expect(r.json.events.map((e: Record<string, unknown>) => [e.title, e.start, e.recurrence_id ?? null])).toEqual([
      ["Standup", "2026-12-05T09:00:00+01:00", null],
      ["Lunch with Ada", "2026-12-05T13:00:00+01:00", null],
      ["Yoga", "2026-12-07T18:00:00+01:00", "2026-12-07T18:00:00+01:00"],
      ["Quarterly review", "2026-12-08T10:00:00+01:00", null],
      ["Yoga", "2026-12-08T18:00:00+01:00", "2026-12-08T18:00:00+01:00"],
      ["Yoga", "2026-12-09T18:00:00+01:00", "2026-12-09T18:00:00+01:00"],
    ]);
    expect(r.json.events[1]).toMatchObject({ uid: "lunch", calendar_id: "personal", calendar: "Personal", end: "2026-12-05T14:00:00+01:00", all_day: false, location: "Bistro" });
    expect(r.json.events[2]).toMatchObject({ uid: "yoga", repeat: "Every day, 3 times.", rrule: "FREQ=DAILY;COUNT=3" });
    expect(r.json.events[3]).toMatchObject({ uid: "review", description: "Prepare the numbers for Q4." });
    // The window asked of Nextcloud is 26 hours wider on both sides: it matches floating times in its own zone.
    const report = nc.callsOf("REPORT").find((c) => c.path === `${HOME}personal/`)!;
    expect(report.body).toContain(`<C:time-range start="${toCalDavUtc(ms("2026-12-05T00:00:00+01:00") - 26 * 3_600_000)}" end="${toCalDavUtc(ms("2026-12-12T00:00:00+01:00") + 26 * 3_600_000)}"/>`);
    expect(r.json.next.join(" ")).toContain("nextcloud_get_event");
    expect(r.json.next.join(" ")).toContain("recurrence_id");
  });

  it("reads one calendar only, by id or title", async () => {
    const nc = week(nextcloud());
    const r = await nc.tools().call("nextcloud_list_events", { calendar: "Work" });
    expect(titles(r, "events")).toEqual(["Standup"]);
    expect(r.json.calendar).toBe("Work");
    expect(nc.callsOf("REPORT").map((c) => c.path)).toEqual([`${HOME}work/`]);
  });

  it("finds by text in the title, description or location, a month back and a year ahead", async () => {
    const nc = week(nextcloud());
    const r = await nc.tools().call("nextcloud_list_events", { search: "numbers" });
    expect(titles(r, "events")).toEqual(["Quarterly review"]);
    expect(r.json).toMatchObject({ from: "2026-11-05T00:00:00+01:00", to: "2027-12-06T00:00:00+01:00", search: "numbers" });
    expect(titles(await nc.tools().call("nextcloud_list_events", { search: "bistro" }), "events")).toEqual(["Lunch with Ada"]);
    const none = await nc.tools().call("nextcloud_list_events", { search: "dentist" });
    expect(titles(none, "events")).toEqual([]);
    expect(words(none)).toContain('Nothing matches "dentist"');
  });

  it("takes a window in days, and says when it is empty", async () => {
    const nc = week(nextcloud());
    const r = await nc.tools().call("nextcloud_list_events", { from: "2026-12-20", days: 3 });
    expect(r.json).toMatchObject({ from: "2026-12-20T00:00:00+01:00", to: "2026-12-23T00:00:00+01:00", count: 0 });
    expect(words(r)).toContain("Widen the window");
    const to = await nc.tools().call("nextcloud_list_events", { to: "2026-11-20" });
    expect(titles(to, "events")).toEqual(["Long ago"]);
    expect(to.json.from).toBe("2026-11-14T00:00:00+01:00");
    const shut = await nc.tools().call("nextcloud_list_events", { from: "2026-12-10", to: "2026-12-05" });
    expect(shut.isError).toBe(true);
    expect(shut.json.code).toBe("invalid_input");
  });

  it("cuts a long answer and says so", async () => {
    const nc = week(nextcloud());
    const r = await nc.tools().call("nextcloud_list_events", { limit: 2 });
    expect(r.json).toMatchObject({ count: 2, matched: 6 });
    expect(r.json.next.join(" ")).toContain("Showing 2 of 6");
  });

  it("says so when asked for a reminder list instead of a calendar, instead of answering nothing", async () => {
    const nc = week(nextcloud());
    const r = await nc.tools().call("nextcloud_list_events", { calendar: "Tasks" });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ code: "invalid_input", error: expect.stringContaining('"Tasks" is a reminder list') });
    expect(r.json.next.join(" ")).toContain("action=list");
  });
});

describe("nextcloud_create_event", () => {
  it("writes the event as iCalendar in the user's zone, with UTC stamps", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_event", { title: "Dentist", start: "2026-12-10T09:30", end: "2026-12-10T10:00", description: "Bring the card.", location: "Clinic" });
    expect(r.isError).toBe(false);
    const body = putBodies(nc)[0];
    expect(nc.callsOf("PUT")[0]!.path).toBe(`${HOME}personal/${encodeURIComponent(r.json.uid)}.ics`);
    expect(prop(body, "DTSTART")).toBe("DTSTART;TZID=Europe/Warsaw:20261210T093000");
    expect(prop(body, "DTEND")).toBe("DTEND;TZID=Europe/Warsaw:20261210T100000");
    expect(prop(body, "DTSTAMP")).toMatch(/^DTSTAMP:\d{8}T\d{6}Z$/);
    expect(prop(body, "SUMMARY")).toBe("SUMMARY:Dentist");
    expect(r.json).toMatchObject({ title: "Dentist", start: "2026-12-10T09:30:00+01:00", end: "2026-12-10T10:00:00+01:00", all_day: false, calendar_id: "personal", description: "Bring the card.", location: "Clinic", created: true });
    expect(r.json.uid).toMatch(/^[A-Za-z0-9_-]{14}@nextcloud-mcp-apps$/);
    expect(r.json.next[0]).toContain("its uid is");
  });

  it("makes an all-day event from a day, and shows its last day as it was given", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const r = await call("nextcloud_create_event", { title: "Off-site", start: "2026-12-10", end: "2026-12-12" });
    const body = putBodies(nc)[0];
    expect(prop(body, "DTSTART")).toBe("DTSTART;VALUE=DATE:20261210");
    expect(prop(body, "DTEND")).toBe("DTEND;VALUE=DATE:20261213");
    expect(r.json).toMatchObject({ start: "2026-12-10", end: "2026-12-12", all_day: true });
    const one = await call("nextcloud_create_event", { title: "Holiday", start: "2026-12-24" });
    expect(one.json).toMatchObject({ start: "2026-12-24", end: "2026-12-24", all_day: true });
  });

  it("lets all_day win over a time: the event takes the whole days the times lie on", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_event", { title: "Conference", start: "2026-12-10T09:00", end: "2026-12-11T18:00", all_day: true });
    const body = putBodies(nc)[0];
    expect(prop(body, "DTSTART")).toBe("DTSTART;VALUE=DATE:20261210");
    expect(prop(body, "DTEND")).toBe("DTEND;VALUE=DATE:20261212");
    expect(r.json).toMatchObject({ start: "2026-12-10", end: "2026-12-11", all_day: true });
  });

  it("refuses what it will not send, before asking Nextcloud", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const dayTimed = await call("nextcloud_create_event", { title: "x", start: "2026-12-10", all_day: false });
    expect(dayTimed.json).toMatchObject({ code: "invalid_input", error: expect.stringContaining("all-day") });
    const backwards = await call("nextcloud_create_event", { title: "x", start: "2026-12-10T10:00", end: "2026-12-10T09:00" });
    expect(backwards.json.code).toBe("invalid_input");
    const unreadable = await call("nextcloud_create_event", { title: "x", start: "tomorrow at nine" });
    expect(unreadable.json.error).toContain('"tomorrow at nine"');
    expect(words(unreadable)).toContain("YYYY-MM-DD");
    const both = await call("nextcloud_create_event", { title: "x", start: "2026-12-10T09:00", repeat: { frequency: "daily" }, rrule: "FREQ=DAILY" });
    expect(both.json.error).toContain("either repeat or rrule");
    const alarm = await call("nextcloud_create_event", { title: "x", start: "2026-12-10T09:00", alarms: [{}] });
    expect(alarm.json.error).toContain("minutes_before or at");
    const emptyAlarm = await call("nextcloud_create_event", { title: "x", start: "2026-12-10T09:00", alarms: [{ at: "" }] });
    expect(emptyAlarm.json.error).toContain("when does it ring");
    const impossibleUntil = await call("nextcloud_create_event", { title: "x", start: "2027-02-01T09:00", repeat: { frequency: "daily", until: "2027-02-31" } });
    expect(impossibleUntil.json.error).toContain("real day");
    const february = await call("nextcloud_create_event", { title: "x", start: "2026-02-31T09:00" });
    expect(february.json.error).toContain("not a real calendar date");
    for (const r of [dayTimed, backwards, unreadable, both, alarm, emptyAlarm, impossibleUntil, february]) expect(r.isError).toBe(true);
    expect(nc.callsOf("PUT")).toEqual([]);
  });

  it("takes a timestamp with fractions of a second", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_event", { title: "x", start: "2026-12-10T09:00:00.250Z", end: "2026-12-10T10:00:00Z" });
    expect(r.json.start).toBe("2026-12-10T10:00:00+01:00");
  });

  it("repeats as told, in plain terms", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const r = await call("nextcloud_create_event", { title: "Yoga", start: "2027-01-04T18:00", repeat: { frequency: "weekly", on: ["mo", "we"], until: "2027-06-30" } });
    // UNTIL is the end of the last day, in UTC as RFC 5545 wants next to a timed start.
    const stored = prop(putBodies(nc)[0], "RRULE")!;
    expect(stored).toMatch(/^RRULE:FREQ=WEEKLY;/);
    expect(stored).toContain("BYDAY=MO,WE");
    expect(stored).toContain("UNTIL=20270630T215959Z");
    expect(r.json.rrule).toBe(stored.slice("RRULE:".length));
    expect(r.json.repeat).toBe("Every week on Monday and Wednesday, until 30 June 2027.");
    expect(r.json.next.join(" ")).toContain("It repeats");
    const monthly = await call("nextcloud_create_event", { title: "Board", start: "2027-01-08T10:00", repeat: { frequency: "monthly", position: "first", weekday: "fr", count: 12 } });
    expect(prop(putBodies(nc)[1], "RRULE")).toBe("RRULE:FREQ=MONTHLY;COUNT=12;BYDAY=1FR");
    expect(monthly.json.repeat).toBe("Every month on the first Friday, 12 times.");
    const raw = await call("nextcloud_create_event", { title: "x", start: "2027-01-08T10:00", rrule: "FREQ=MONTHLY;BYMONTHDAY=15" });
    expect(raw.json.repeat).toBe("Every month on day 15.");
    const wrong = await call("nextcloud_create_event", { title: "x", start: "2027-01-08T10:00", repeat: { frequency: "monthly", position: "first" } });
    expect(wrong.isError).toBe(true);
    expect(wrong.json.error).toContain("both repeat.position");
  });

  it("writes an alarm so many minutes before the start, or at a fixed time", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_event", { title: "x", start: "2026-12-10T09:00", alarms: [{ minutes_before: 30 }, { at: "2026-12-09T18:00", action: "email" }] });
    const body = putBodies(nc)[0];
    expect(body).toContain("TRIGGER;RELATED=START:-PT30M");
    expect(body).toContain("TRIGGER;VALUE=DATE-TIME:20261209T170000Z");
    expect(body).toContain("ACTION:EMAIL");
    // A fixed alarm is shown as the fixed time it is: it does not move when the event does.
    expect(r.json.alarms).toEqual([{ minutes_before: 30 }, { at: "2026-12-09T18:00:00+01:00", action: "email" }]);
  });

  it("is idempotent by key: a retry returns the event that exists, not a second one", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const first = await call("nextcloud_create_event", { title: "Dentist", start: "2026-12-10T09:30", key: "dentist-dec" });
    expect(first.json).toMatchObject({ uid: "dentist-dec@nextcloud-mcp-apps", created: true });
    const again = await call("nextcloud_create_event", { title: "Dentist (changed)", start: "2026-12-11T09:30", key: "dentist-dec" });
    expect(again.isError).toBe(false);
    expect(again.json).toMatchObject({ uid: "dentist-dec@nextcloud-mcp-apps", created: false, title: "Dentist", start: "2026-12-10T09:30:00+01:00" });
    expect(words(again)).toContain("used before");
    expect(nc.objects.size).toBe(1);
  });

  it("does not write into a calendar this account may only read", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_event", { title: "x", start: "2026-12-10T09:00", calendar: "contact_birthdays" });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ code: "list_read_only" });
    expect(r.json.error).toContain("Contact birthdays");
    expect(r.json.next.join(" ")).toContain("nextcloud_workspace_metadata");
    expect(nc.callsOf("PUT")).toEqual([]);
  });
});

/**
 * The timezone-offset bug of the previous server: a start given with an offset went through
 * toISOString(), and ical.js read "17:00:00.000Z" as a floating time, so the calendar showed
 * 17:00 for a meeting at 19:00. (tests/unit/calendar-tz-offset.test.js there.)
 */
describe("a start given with a timezone offset keeps its local hour (a regression of the previous server)", () => {
  it("19:00 with +02:00 in summer is written as 19:00, not 17:00", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_event", { title: "Meeting", start: "2026-07-01T19:00:00+02:00", end: "2026-07-01T20:00:00+02:00" });
    const body = putBodies(nc)[0];
    expect(hourOfStart(body)).toBe(19);
    expect(body).not.toMatch(/DTSTART[^:]*:20260701T170000/);
    expect(r.json.start).toBe("2026-07-01T19:00:00+02:00");
  });

  it("19:00 without an offset is read in the user's timezone, and is 19:00 as well", async () => {
    const nc = nextcloud();
    await nc.tools().call("nextcloud_create_event", { title: "Meeting", start: "2026-07-01T19:00:00", end: "2026-07-01T20:00:00" });
    expect(hourOfStart(putBodies(nc)[0])).toBe(19);
  });

  it("moving an event that another client stored without a zone keeps 19:00 for +01:00 in winter", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}personal/evt-1.ics`, { etag: "old", data: vevent(["UID:evt-1", "DTSTAMP:20260101T000000Z", "SUMMARY:Old", "DTSTART:20260115T090000", "DTEND:20260115T100000"]) });
    const r = await nc.tools().call("nextcloud_update_event", { uid: "evt-1", start: "2026-01-15T19:00:00+01:00" });
    const put = nc.callsOf("PUT")[0]!;
    expect(put.headers["if-match"]).toBe('"old"');
    // The form the event was written in stays: a floating time, 19:00 in the user's zone.
    expect(hourOfStart(put.body!)).toBe(19);
    expect(r.json).toMatchObject({ title: "Old", start: "2026-01-15T19:00:00+01:00", end: "2026-01-15T20:00:00+01:00" });
  });
});

describe("nextcloud_update_event", () => {
  const seedMeeting = (nc: ReturnType<typeof nextcloud>) => {
    nc.objects.set(
      `${HOME}personal/meeting.ics`,
      { etag: "1", data: buildEvent({ title: "Meeting", start: { ms: ms("2026-12-10T10:00:00+01:00") }, end: { ms: ms("2026-12-10T11:00:00+01:00") }, description: "Agenda", location: "Room 1", alarms: [{ minutesBefore: 15 }] }, "meeting", TZ).toString() },
    );
    return nc;
  };
  const seriesData = (uid: string, title: string) => buildEvent({ title, start: { ms: ms("2026-12-10T10:00:00+01:00") }, rrule: "FREQ=DAILY;COUNT=5" }, uid, TZ).toString();

  it("changes only what it is told, and keeps the rest", async () => {
    const r = await seedMeeting(nextcloud()).tools().call("nextcloud_update_event", { uid: "meeting", title: "Weekly meeting" });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ uid: "meeting", title: "Weekly meeting", description: "Agenda", location: "Room 1", start: "2026-12-10T10:00:00+01:00", alarms: [{ minutes_before: 15 }] });
    expect(r.json.next.join(" ")).toContain("Only the fields you passed");
  });

  it("moves the event, clears text with \"\" and alarms with []", async () => {
    const nc = seedMeeting(nextcloud());
    const r = await nc.tools().call("nextcloud_update_event", { uid: "meeting", start: "2026-12-13T14:00", description: "", alarms: [] });
    expect(r.json).toMatchObject({ start: "2026-12-13T14:00:00+01:00", end: "2026-12-13T15:00:00+01:00", location: "Room 1" });
    expect(r.json.description).toBeUndefined();
    expect(r.json.alarms).toBeUndefined();
    expect(prop(putBodies(nc)[0], "SUMMARY")).toBe("SUMMARY:Meeting");
  });

  it("changes one happening of a repeating event on its own", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}personal/series.ics`, { etag: "1", data: seriesData("series", "Standup") });
    const r = await nc.tools().call("nextcloud_update_event", { uid: "series", occurrence: "2026-12-11T10:00:00+01:00", start: "2026-12-11T15:00:00+01:00" });
    expect(r.isError).toBe(false);
    expect(prop(putBodies(nc)[0], "RECURRENCE-ID")).toBe("RECURRENCE-ID;TZID=Europe/Warsaw:20261211T100000");
    expect(r.json).toMatchObject({ uid: "series", title: "Standup", start: "2026-12-11T15:00:00+01:00", end: "2026-12-11T16:00:00+01:00", recurrence_id: "2026-12-11T10:00:00+01:00", changed_occurrence: true, occurrence: "2026-12-11T10:00:00+01:00" });
    expect(r.json.next.join(" ")).toContain("Only this happening");
    // The other happenings are as before.
    const rest = await nc.tools().call("nextcloud_list_events", { from: "2026-12-10", to: "2026-12-14" });
    expect(rest.json.events.map((e: Record<string, unknown>) => [e.start, e.changed_occurrence ?? false])).toEqual([
      ["2026-12-10T10:00:00+01:00", false],
      ["2026-12-11T15:00:00+01:00", true],
      ["2026-12-12T10:00:00+01:00", false],
      ["2026-12-13T10:00:00+01:00", false],
      ["2026-12-14T10:00:00+01:00", false],
    ]);
    // A change of the title alone keeps the happening on its own day (it used to jump to the first one).
    nc.objects.set(`${HOME}personal/series2.ics`, { etag: "9", data: seriesData("series2", "Daily") });
    const titled = await nc.tools().call("nextcloud_update_event", { uid: "series2", occurrence: "2026-12-13T10:00:00+01:00", title: "Only the title" });
    expect(titled.json).toMatchObject({ title: "Only the title", start: "2026-12-13T10:00:00+01:00", end: "2026-12-13T11:00:00+01:00" });
    const days = await nc.tools().call("nextcloud_list_events", { from: "2026-12-10", to: "2026-12-14", calendar: "personal" });
    expect(days.json.events.filter((e: { uid: string }) => e.uid === "series2").map((e: Record<string, unknown>) => [e.start.slice(0, 10), e.title])).toEqual([
      ["2026-12-10", "Daily"],
      ["2026-12-11", "Daily"],
      ["2026-12-12", "Daily"],
      ["2026-12-13", "Only the title"],
      ["2026-12-14", "Daily"],
    ]);
  });

  it("changes one day of an all-day series on its own", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}personal/trip.ics`, { etag: "1", data: buildEvent({ title: "Trip", start: { day: "2026-12-10" }, rrule: "FREQ=DAILY;COUNT=3" }, "trip", TZ).toString() });
    const { call } = nc.tools();
    const r = await call("nextcloud_update_event", { uid: "trip", occurrence: "2026-12-11", title: "Trip (a day off)" });
    expect(r.isError).toBe(false);
    expect(prop(putBodies(nc)[0], "RECURRENCE-ID")).toBe("RECURRENCE-ID;VALUE=DATE:20261211");
    expect(r.json).toMatchObject({ title: "Trip (a day off)", start: "2026-12-11", end: "2026-12-11", all_day: true, recurrence_id: "2026-12-11", changed_occurrence: true });
    const dry = await call("nextcloud_delete_event", { uid: "trip", occurrence: "2026-12-12", dry_run: true });
    expect(dry.json.would_delete).toMatchObject({ scope: "occurrence", start: "2026-12-12" });
    const gone = await call("nextcloud_delete_event", { uid: "trip", occurrence: "2026-12-12", confirm: true });
    expect(gone.json.scope).toBe("occurrence");
    expect(prop(putBodies(nc)[1], "EXDATE")).toBe("EXDATE;VALUE=DATE:20261212");
  });

  it("changes the whole series otherwise, the happenings changed on their own included", async () => {
    const nc = nextcloud();
    const lines = ["SUMMARY:Standup", "DTSTART;TZID=Europe/Warsaw:20261207T090000", "DTEND;TZID=Europe/Warsaw:20261207T093000", "DTSTAMP:20260101T000000Z"];
    nc.objects.set(`${HOME}personal/series.ics`, {
      etag: "1",
      data: ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:series", ...lines, "RRULE:FREQ=DAILY;COUNT=5", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER;RELATED=START:-PT10M", "END:VALARM", "END:VEVENT", "BEGIN:VEVENT", "UID:series", "RECURRENCE-ID;TZID=Europe/Warsaw:20261208T090000", ...lines.map((l) => l.replace("20261207", "20261208").replace("T090000", "T140000")), "END:VEVENT", "END:VCALENDAR"].join("\r\n"),
    });
    const r = await nc.tools().call("nextcloud_update_event", { uid: "series", title: "Daily standup", alarms: [{ minutes_before: 5 }] });
    const body = putBodies(nc)[0];
    expect(body.match(/SUMMARY:Daily standup/g)).toHaveLength(2);
    expect(body.match(/TRIGGER;RELATED=START:-PT5M/g)).toHaveLength(2);
    expect(r.json).toMatchObject({ title: "Daily standup", changed_occurrences: 1, repeat: "Every day, 5 times." });
  });
  it("stops the repeating with repeat=null, and with it what only one happening had", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}personal/series.ics`, { etag: "1", data: seriesData("series", "Standup") });
    await nc.tools().call("nextcloud_update_event", { uid: "series", title: "Only Wednesday", occurrence: "2026-12-12T10:00:00+01:00" });
    const r = await nc.tools().call("nextcloud_update_event", { uid: "series", repeat: null });
    expect(prop(putBodies(nc).at(-1)!, "RRULE")).toBeNull();
    expect(r.json.rrule).toBeUndefined();
    expect(r.json.changed_occurrences).toBeUndefined();
    expect(r.json.next.join(" ")).toContain("does not repeat");
  });

  it("refuses what cannot be meant, without writing anything", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}personal/one.ics`, { etag: "1", data: buildEvent({ title: "One", start: { ms: ms("2026-12-10T10:00:00+01:00") } }, "one", TZ).toString() });
    nc.objects.set(`${HOME}personal/series.ics`, { etag: "2", data: seriesData("series", "Series") });
    const { call } = nc.tools();
    const nothing = await call("nextcloud_update_event", { uid: "one" });
    expect(nothing.json.error).toContain("Nothing to update");
    const notRecurring = await call("nextcloud_update_event", { uid: "one", occurrence: "2026-12-10T10:00:00+01:00", title: "x" });
    expect(notRecurring.json.error).toContain("does not repeat");
    const rule = await call("nextcloud_update_event", { uid: "series", occurrence: "2026-12-11T10:00:00+01:00", repeat: { frequency: "weekly" } });
    expect(rule.json.error).toContain("cannot change how the event repeats");
    const missing = await call("nextcloud_update_event", { uid: "nobody", title: "x" });
    expect(missing.json).toMatchObject({ code: "not_found" });
    expect(words(missing)).toContain("nextcloud_list_events");
    const cleared = await call("nextcloud_update_event", { uid: "one", start: "" });
    expect(cleared.json.error).toContain("always has a start");
    for (const r of [nothing, notRecurring, rule, missing, cleared]) expect(r.isError).toBe(true);
    expect(nc.callsOf("PUT")).toEqual([]);
  });

  it("reports a change made in the meantime instead of writing over it", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}personal/one.ics`, { etag: "1", data: buildEvent({ title: "One", start: { ms: ms("2026-12-10T10:00:00+01:00") } }, "one", TZ).toString() });
    const href = `${HOME}personal/one.ics`;
    const hook = nc.hook(
      (call) => call.method === "PUT",
      () => nc.objects.set(href, { etag: "theirs", data: buildEvent({ title: "Theirs", start: { ms: ms("2026-12-10T10:00:00+01:00") } }, "one", TZ).toString() }),
    );
    const r = await nc.tools().call("nextcloud_update_event", { uid: "one", title: "Ours" });
    expect(hook.consumed()).toBe(true);
    expect(r.json).toMatchObject({ code: "precondition_failed" });
    expect(words(r)).toContain("nextcloud_get_event");
    expect(prop(nc.objects.get(href)!.data, "SUMMARY")).toBe("SUMMARY:Theirs");
  });
});

describe("nextcloud_delete_event", () => {
  const seed = (nc: ReturnType<typeof nextcloud>) => {
    nc.objects.set(`${HOME}personal/one.ics`, { etag: "1", data: buildEvent({ title: "One", start: { ms: ms("2026-12-10T10:00:00+01:00") } }, "one", TZ).toString() });
    nc.objects.set(`${HOME}personal/series.ics`, { etag: "2", data: buildEvent({ title: "Series", start: { ms: ms("2026-12-10T10:00:00+01:00") }, rrule: "FREQ=DAILY;COUNT=5" }, "series", TZ).toString() });
    return nc;
  };

  it("deletes nothing without confirm, and says how to look first and what else could be done", async () => {
    const nc = seed(nextcloud());
    const r = await nc.tools().call("nextcloud_delete_event", { uid: "one" });
    expect(r.isError).toBe(true);
    expect(r.json.error).toContain("not confirmed");
    expect(r.json.next.join(" ")).toContain("dry_run=true");
    expect(r.json.next.join(" ")).toContain('status="cancelled"');
    expect(nc.objects.size).toBe(2);
  });

  it("shows with dry_run what would go, a whole series included, and deletes nothing", async () => {
    const nc = seed(nextcloud());
    const r = await nc.tools().call("nextcloud_delete_event", { uid: "series", dry_run: true });
    expect(r.isError).toBe(false);
    expect(r.json.dry_run).toBe(true);
    expect(r.json.would_delete).toMatchObject({ uid: "series", title: "Series", scope: "series", permanent: true, repeat: "Every day, 5 times." });
    expect(r.json.next.join(" ")).toContain("whole series");
    expect(nc.objects.size).toBe(2);
  });

  it("deletes for good with confirm, and one happening with occurrence", async () => {
    const nc = seed(nextcloud());
    const { call } = nc.tools();
    const gone = await call("nextcloud_delete_event", { uid: "one", confirm: true });
    expect(gone.json).toMatchObject({ uid: "one", deleted: true, scope: "event", title: "One" });
    expect(nc.callsOf("DELETE")[0]!.path).toBe(`${HOME}personal/one.ics`);
    const one = await call("nextcloud_delete_event", { uid: "series", occurrence: "2026-12-11T10:00:00+01:00", confirm: true, dry_run: true });
    expect(one.json.would_delete).toMatchObject({ scope: "occurrence", start: "2026-12-11T10:00:00+01:00", recurrence_id: "2026-12-11T10:00:00+01:00" });
    const done = await call("nextcloud_delete_event", { uid: "series", occurrence: "2026-12-11T10:00:00+01:00", confirm: true });
    expect(done.json.scope).toBe("occurrence");
    expect(prop(putBodies(nc)[0], "EXDATE")).toBe("EXDATE;TZID=Europe/Warsaw:20261211T100000");
    expect(nc.objects.has(`${HOME}personal/series.ics`)).toBe(true);
  });

  it("says when the happening is not part of the series, or the event is gone", async () => {
    const nc = seed(nextcloud());
    const { call } = nc.tools();
    const stray = await call("nextcloud_delete_event", { uid: "series", occurrence: "2027-01-01T10:00:00+01:00", confirm: true });
    expect(stray.isError).toBe(true);
    expect(stray.json.error).toContain("not part of this event's series");
    const gone = await call("nextcloud_delete_event", { uid: "nobody", confirm: true });
    expect(gone.json).toMatchObject({ code: "not_found" });
    expect(nc.callsOf("DELETE")).toEqual([]);
  });
});

/**
 * The reminder bug of the previous server: a due date with an offset was flattened to
 * "DUE:20261010T090000+0200Z", which Sabre refuses with 415. The dates of a reminder are written
 * in UTC, and a relative VALARM is turned into an absolute one. (tests/unit/add-reminder.test.js there.)
 */
describe("reminder regressions of the previous server", () => {
  const due = "2026-10-10T09:00:00+02:00";

  it("a due date given with an offset is written as a UTC DATE-TIME, never '+0200Z'", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_reminder", { title: "Podlać kwiaty", due });
    const body = putBodies(nc)[0];
    expect(prop(body, "DUE")).toBe("DUE:20261010T070000Z");
    expect(body).not.toMatch(/\+\d{4}Z/);
    expect(r.json).toMatchObject({ due, due_group: "overdue", overdue: true });
  });

  it("a due date without an offset is read in the user's timezone, across the change to winter time", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    await call("nextcloud_create_reminder", { title: "a", due: "2026-10-24T09:00:00" });
    await call("nextcloud_create_reminder", { title: "b", due: "2026-10-26T09:00:00" });
    expect(putBodies(nc).map((b) => prop(b, "DUE"))).toEqual(["DUE:20261024T070000Z", "DUE:20261026T080000Z"]);
  });

  it("is stamped in UTC, sent as text/calendar, and only if the uid is new", async () => {
    const nc = nextcloud();
    await nc.tools().call("nextcloud_create_reminder", { title: "x" });
    const put = nc.callsOf("PUT")[0]!;
    expect(prop(put.body!, "DTSTAMP")).toMatch(/^DTSTAMP:\d{8}T\d{6}Z$/);
    expect(put.headers["content-type"]).toBe("text/calendar; charset=utf-8");
    expect(put.headers["if-none-match"]).toBe("*");
  });

  it("returns the uid and the due date; no alarm unless one is asked for", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_reminder", { title: "x", due });
    expect(r.json.uid).toMatch(/@nextcloud-mcp-apps$/);
    expect(r.json.due).toBe(due);
    expect(r.json.alarms).toBeUndefined();
    expect(r.json.created).toBe(true);
    expect(words(r)).toContain("nextcloud_update_reminder");
  });

  it("turns minutes_before into an alarm that rings before the due date", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_reminder", { title: "x", due, alarms: [{ minutes_before: 15 }] });
    const body = putBodies(nc)[0];
    expect(body).toContain("BEGIN:VALARM\r\nACTION:DISPLAY");
    expect(prop(body, "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261010T064500Z");
    expect(r.json.alarms).toEqual([{ minutes_before: 15 }]);
  });

  it("rings exactly at the due date for 0 minutes", async () => {
    const nc = nextcloud();
    await nc.tools().call("nextcloud_create_reminder", { title: "x", due: "2026-10-26T09:00:00+01:00", alarms: [{ minutes_before: 0 }] });
    expect(putBodies(nc)[0]).toContain("TRIGGER;VALUE=DATE-TIME:20261026T080000Z");
  });

  it("keeps a fixed alarm time as it is", async () => {
    const nc = nextcloud();
    await nc.tools().call("nextcloud_create_reminder", { title: "x", alarms: [{ at: "2026-10-10T08:30:00+02:00" }] });
    expect(putBodies(nc)[0]).toContain("TRIGGER;VALUE=DATE-TIME:20261010T063000Z");
  });

  it("is idempotent by key: a retry gets the reminder that exists, with its alarm", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    await call("nextcloud_create_reminder", { title: "Podlać kwiaty", due, key: "agent101-abc", alarms: [{ minutes_before: 0 }] });
    const again = await call("nextcloud_create_reminder", { title: "Podlać kwiaty", due, key: "agent101-abc" });
    expect(again.isError).toBe(false);
    expect(again.json).toMatchObject({ uid: "agent101-abc@nextcloud-mcp-apps", created: false, title: "Podlać kwiaty", due, alarms: [{ minutes_before: 0 }] });
    expect(nc.objects.size).toBe(1);
  });

  it("carries Nextcloud's reason when it refuses the reminder", async () => {
    const nc = nextcloud((call) => (call.method === "PUT" ? { status: 415, text: sabre("Sabre\\DAV\\Exception\\UnsupportedMediaType", "Validation error in iCalendar: bad DATE-TIME") } : undefined));
    const r = await nc.tools().call("nextcloud_create_reminder", { title: "x" });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ code: "invalid_ical", detail: "Validation error in iCalendar: bad DATE-TIME" });
    expect(words(r)).toContain("`detail` says why");
  });

  it("says that a reminder does not go into a calendar", async () => {
    const nc = nextcloud();
    const r = await nc.tools().call("nextcloud_create_reminder", { title: "x", list: "personal" });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ code: "unsupported_list" });
    expect(r.json.next.join(" ")).toContain("nextcloud_manage_calendar");
    expect(nc.callsOf("PUT")).toEqual([]);
  });

  it("writes a due date given with an offset as UTC on an update too", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}tasks/u1.ics`, { etag: "1", data: ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTODO", "UID:u1", "DTSTAMP:20260101T000000Z", "SUMMARY:x", "END:VTODO", "END:VCALENDAR"].join("\r\n") });
    const r = await nc.tools().call("nextcloud_update_reminder", { uid: "u1", due });
    expect(prop(putBodies(nc)[0], "DUE")).toBe("DUE:20261010T070000Z");
    expect(r.json.due).toBe(due);
  });
});

describe("nextcloud_list_reminders", () => {
  const seed = (nc: ReturnType<typeof nextcloud>) => {
    const put = (uid: string, input: Parameters<typeof buildTodo>[0]) => nc.objects.set(`${HOME}tasks/${uid}.ics`, { etag: uid, data: buildTodo(input, uid, TZ).toString() });
    put("late", { title: "Pay the invoice", due: { day: "2026-12-01" }, priority: 1 });
    put("today", { title: "Call the bank", due: { ms: ms("2026-12-05T14:00:00+01:00") } });
    put("week", { title: "Buy tickets", due: { day: "2026-12-08" }, categories: ["home"] });
    put("later", { title: "Renew the passport", due: { day: "2027-01-15" } });
    put("someday", { title: "Read the manual", priority: 9 });
    put("done", { title: "Send the letter", due: { day: "2026-12-03" }, completed: true });
    return nc;
  };

  it("lists the open ones by what is due first, and counts each group", async () => {
    const nc = seed(nextcloud());
    const r = await nc.tools().call("nextcloud_list_reminders");
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ count: 5, matched: 5, by_due: { overdue: 1, today: 1, week: 1, later: 1, none: 1 }, now: "2026-12-05T10:00:00+01:00" });
    expect(r.json.reminders.map((x: Record<string, unknown>) => [x.title, x.due, x.due_group])).toEqual([
      ["Pay the invoice", "2026-12-01", "overdue"],
      ["Call the bank", "2026-12-05T14:00:00+01:00", "today"],
      ["Buy tickets", "2026-12-08", "week"],
      ["Renew the passport", "2027-01-15", "later"],
      ["Read the manual", undefined, "none"],
    ]);
    expect(r.json.reminders[0]).toMatchObject({ uid: "late", list_id: "tasks", list: "Tasks", overdue: true, priority: "high", priority_value: 1, completed: false });
    expect(r.json.reminders[2].categories).toEqual(["home"]);
    expect(r.json.next.join(" ")).toContain("1 open reminder(s) are overdue");
  });

  it("filters: the overdue ones, the finished ones, a window on the due date, a text, a priority, a category, a list", async () => {
    const nc = seed(nextcloud());
    const { call } = nc.tools();
    expect(titles(await call("nextcloud_list_reminders", { overdue: true }), "reminders")).toEqual(["Pay the invoice"]);
    expect(titles(await call("nextcloud_list_reminders", { status: "completed" }), "reminders")).toEqual(["Send the letter"]);
    expect(titles(await call("nextcloud_list_reminders", { status: "all", from: "2026-12-03", to: "2026-12-05" }), "reminders")).toEqual(["Call the bank", "Send the letter"]);
    expect(titles(await call("nextcloud_list_reminders", { search: "ticket" }), "reminders")).toEqual(["Buy tickets"]);
    expect(titles(await call("nextcloud_list_reminders", { priority_at_least: "high" }), "reminders")).toEqual(["Pay the invoice"]);
    expect(titles(await call("nextcloud_list_reminders", { priority_at_least: "medium" }), "reminders")).toEqual(["Pay the invoice"]);
    expect(titles(await call("nextcloud_list_reminders", { categories: ["Home"] }), "reminders")).toEqual(["Buy tickets"]);
    expect(titles(await call("nextcloud_list_reminders", { list: "Tasks" }), "reminders")).toHaveLength(5);
    const none = await call("nextcloud_list_reminders", { search: "zzz" });
    expect(titles(none, "reminders")).toEqual([]);
    expect(words(none)).toContain("No reminder matched");
  });

  it("says when a list is empty", async () => {
    const r = await nextcloud().tools().call("nextcloud_list_reminders", { list: "tasks" });
    expect(r.json.count).toBe(0);
    expect(words(r)).toContain("This list is empty");
  });

  it("says so when asked for a calendar instead of a reminder list", async () => {
    const r = await seed(nextcloud()).tools().call("nextcloud_list_reminders", { list: "Personal" });
    expect(r.isError).toBe(true);
    expect(r.json.error).toContain('"Personal" is a calendar');
  });
});

describe("nextcloud_create_reminder and nextcloud_update_reminder", () => {
  it("keeps a day as a day, as Nextcloud Tasks shows it, and a time to the minute", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const day = await call("nextcloud_create_reminder", { title: "Renew the domain", due: "2026-12-24" });
    expect(prop(putBodies(nc)[0], "DUE")).toBe("DUE;VALUE=DATE:20261224");
    expect(day.json).toMatchObject({ due: "2026-12-24", due_group: "later" });
    const timed = await call("nextcloud_create_reminder", { title: "Call", due: "2026-12-08T09:00" });
    expect(prop(putBodies(nc)[1], "DUE")).toBe("DUE:20261208T080000Z");
    expect(timed.json).toMatchObject({ due: "2026-12-08T09:00:00+01:00", due_group: "week" });
    const undated = await call("nextcloud_create_reminder", { title: "Someday" });
    expect(undated.json).toMatchObject({ due_group: "none" });
    expect(words(undated)).toContain("no due date");
  });

  it("takes the priority as a name, on the scale Nextcloud Tasks shows", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    for (const [name, value] of [["high", 1], ["medium", 5], ["low", 9]] as const) {
      const r = await call("nextcloud_create_reminder", { title: name, priority: name });
      expect(r.json.priority, name).toBe(name);
      expect(prop(putBodies(nc).at(-1)!, "PRIORITY"), name).toBe(`PRIORITY:${value}`);
    }
    const number = await call("nextcloud_create_reminder", { title: "n", priority: 2 });
    expect(number.json).toMatchObject({ priority: "high", priority_value: 2 });
  });

  it("finishes a reminder and opens it again; progress follows the Tasks app", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}tasks/r1.ics`, { etag: "1", data: buildTodo({ title: "Pay", due: { day: "2026-12-01" } }, "r1", TZ).toString() });
    const { call } = nc.tools();
    const done = await call("nextcloud_update_reminder", { uid: "r1", completed: true });
    expect(prop(putBodies(nc)[0], "STATUS")).toBe("STATUS:COMPLETED");
    expect(done.json).toMatchObject({ completed: true, percent: 100, completed_at: "2026-12-05T10:00:00+01:00" });
    expect(done.json.overdue).toBeUndefined();
    expect(done.json.next[0]).toContain("completed=false");
    const again = await call("nextcloud_update_reminder", { uid: "r1", completed: false });
    expect(again.json).toMatchObject({ completed: false, due_group: "overdue", overdue: true });
    const half = await call("nextcloud_update_reminder", { uid: "r1", percent: 40 });
    expect(half.json).toMatchObject({ percent: 40, completed: false });
    expect(prop(putBodies(nc).at(-1)!, "STATUS")).toBe("STATUS:IN-PROCESS");
    const moved = await call("nextcloud_update_reminder", { uid: "r1", due: "2026-12-20", priority: "low", categories: ["bills", "home"] });
    expect(moved.json).toMatchObject({ due: "2026-12-20", due_group: "later", priority: "low", categories: ["bills", "home"] });
    expect(prop(putBodies(nc).at(-1)!, "DUE")).toBe("DUE;VALUE=DATE:20261220");
  });

  it("finds a reminder by its uid alone, in whichever list it is", async () => {
    const nc = nextcloud(undefined, [...DEFAULT_COLLECTIONS, { id: "inbox", title: "Inbox", components: "VTODO", color: "#0082c9", readOnly: false }]);
    nc.objects.set(`${HOME}inbox/loose.ics`, { etag: "1", data: buildTodo({ title: "Loose end", due: { day: "2026-12-05" } }, "loose", TZ).toString() });
    const r = await nc.tools().call("nextcloud_update_reminder", { uid: "loose", title: "Tie the loose end" });
    expect(r.json).toMatchObject({ uid: "loose", list_id: "inbox", list: "Inbox", title: "Tie the loose end", due_group: "today" });
    // The default list is still the first one this account may write to.
    expect((await nc.tools().call("nextcloud_create_reminder", { title: "x" })).json.list_id).toBe("tasks");
  });

  it("refuses what it will not send, before asking Nextcloud", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const backwards = await call("nextcloud_create_reminder", { title: "x", start: "2026-12-10T10:00", due: "2026-12-10T09:00" });
    expect(backwards.json.code).toBe("invalid_input");
    const noAnchor = await call("nextcloud_create_reminder", { title: "x", alarms: [{ minutes_before: 15 }] });
    expect(noAnchor.json).toMatchObject({ code: "alarm_requires_due" });
    expect(words(noAnchor)).toContain("fixed time (at)");
    const both = await call("nextcloud_create_reminder", { title: "x", due: "2026-12-10T09:00", alarms: [{ minutes_before: 15, at: "2026-12-10T08:00" }] });
    expect(both.json.error).toContain("not both");
    // An empty title never reaches the handler: the schema refuses it, as the SDK would.
    expect(() => nc.tools().tools.get("nextcloud_create_reminder")!.config.inputSchema.parse({ title: "" })).toThrow();
    const nothing = await call("nextcloud_update_reminder", { uid: "r1" });
    expect(nothing.json.error).toContain("Nothing to update");
    for (const r of [backwards, noAnchor, both, nothing]) expect(r.isError).toBe(true);
    expect(nc.callsOf("PUT")).toEqual([]);
  });
});

describe("nextcloud_delete_reminder", () => {
  const seed = (nc: ReturnType<typeof nextcloud>) => {
    nc.objects.set(`${HOME}tasks/r1.ics`, { etag: "1", data: buildTodo({ title: "Pay the invoice", due: { day: "2026-12-01" } }, "r1", TZ).toString() });
    return nc;
  };

  it("deletes only with confirm, after a look on request, and offers finishing instead", async () => {
    const nc = seed(nextcloud());
    const { call } = nc.tools();
    const unconfirmed = await call("nextcloud_delete_reminder", { uid: "r1" });
    expect(unconfirmed.isError).toBe(true);
    expect(unconfirmed.json.next.join(" ")).toContain("dry_run=true");
    expect(unconfirmed.json.next.join(" ")).toContain("completed=true");
    const dry = await call("nextcloud_delete_reminder", { uid: "r1", dry_run: true });
    expect(dry.json.would_delete).toMatchObject({ uid: "r1", title: "Pay the invoice", due: "2026-12-01", permanent: true });
    expect(nc.objects.size).toBe(1);
    const gone = await call("nextcloud_delete_reminder", { uid: "r1", confirm: true });
    expect(gone.json).toMatchObject({ uid: "r1", deleted: true });
    expect(nc.objects.size).toBe(0);
    const again = await call("nextcloud_delete_reminder", { uid: "r1", confirm: true });
    expect(again.json).toMatchObject({ code: "not_found" });
  });
});

describe("nextcloud_manage_calendar", () => {
  it("lists, creates a reminder list, renames and recolors it; the new list is found by its title", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const list = await call("nextcloud_manage_calendar", { action: "list" });
    expect(list.json.calendars.map((c: { id: string }) => c.id)).toEqual(["personal", "work", "contact_birthdays"]);
    expect(list.json.reminder_lists.map((c: { id: string }) => c.id)).toEqual(["tasks"]);
    const created = await call("nextcloud_manage_calendar", { action: "create", title: "Groceries", kind: "reminders", color: "#AA3300" });
    expect(created.json).toMatchObject({ id: "groceries", title: "Groceries", accepts: ["reminders"], writable: true, color: "#aa3300" });
    expect(words(created)).toContain('list="groceries"');
    const renamed = await call("nextcloud_manage_calendar", { action: "update", calendar: "groceries", title: "Shopping" });
    expect(renamed.json).toMatchObject({ id: "groceries", title: "Shopping" });
    const noColor = await call("nextcloud_manage_calendar", { action: "update", calendar: "Shopping", color: null });
    expect(noColor.json.color).toBeNull();
    expect(nc.callsOf("PROPPATCH").at(-1)!.body).toContain("<I:calendar-color/>");
    const reminder = await call("nextcloud_create_reminder", { title: "Milk", list: "shopping" });
    expect(reminder.json.list_id).toBe("groceries");
    const calendar = await call("nextcloud_manage_calendar", { action: "create", title: "Clients" });
    expect(calendar.json).toMatchObject({ id: "clients", accepts: ["events"] });
    expect(words(calendar)).toContain('calendar="clients"');
  });

  it("says when Nextcloud's limits on calendars are reached, and what to do", async () => {
    const nc = nextcloud();
    const answering = (status: number, body: string) => makeTools((call) => (call.method === "MKCALENDAR" ? { status, text: body } : nc.router(call)));
    const limited = answering(429, sabre("OCA\\DAV\\Connector\\Sabre\\Exception\\TooManyRequests", "Too many calendars created"));
    const hourly = await limited.call("nextcloud_manage_calendar", { action: "create", title: "One more" });
    expect(hourly.isError).toBe(true);
    expect(hourly.json).toMatchObject({ code: "rate_limited", detail: "Too many calendars created" });
    expect(words(hourly)).toContain("limits how many calendars an account can make in an hour");
    const full = answering(403, sabre("Sabre\\DAV\\Exception\\Forbidden", "Calendar limit reached"));
    const atLimit = await full.call("nextcloud_manage_calendar", { action: "create", title: "One more" });
    expect(atLimit.json).toMatchObject({ code: "calendar_limit" });
    expect(words(atLimit)).toContain("calendar trash");
    expect(words(atLimit)).toContain("raise the limit");
  });

  it("needs a title to create, and a calendar or list to update or delete", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const noTitle = await call("nextcloud_manage_calendar", { action: "create" });
    expect(noTitle.json.error).toContain("create needs a title");
    const noTarget = await call("nextcloud_manage_calendar", { action: "delete" });
    expect(noTarget.json.error).toContain("delete needs the calendar or list");
    const nothing = await call("nextcloud_manage_calendar", { action: "update", calendar: "work" });
    expect(nothing.json.error).toContain("Nothing to update");
    for (const r of [noTitle, noTarget, nothing]) expect(r.isError).toBe(true);
    expect([...nc.callsOf("MKCALENDAR"), ...nc.callsOf("DELETE"), ...nc.callsOf("PROPPATCH")]).toEqual([]);
  });

  it("shows with dry_run what a deletion takes with it, and deletes only with confirm", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}work/a.ics`, { etag: "1", data: buildEvent({ title: "A", start: { ms: ms("2026-12-10T10:00:00+01:00") } }, "a", TZ).toString() });
    nc.objects.set(`${HOME}work/b.ics`, { etag: "2", data: buildEvent({ title: "B", start: { ms: ms("2026-12-10T10:00:00+01:00") }, rrule: "FREQ=DAILY;COUNT=5" }, "b", TZ).toString() });
    const { call } = nc.tools();
    const dry = await call("nextcloud_manage_calendar", { action: "delete", calendar: "Work", dry_run: true });
    expect(dry.isError).toBe(false);
    expect(dry.json.would_delete).toMatchObject({ id: "work", title: "Work", events: 2, reminders: 0 });
    expect(dry.json.would_delete.trash).toContain("30 days");
    const unconfirmed = await call("nextcloud_manage_calendar", { action: "delete", calendar: "work" });
    expect(unconfirmed.isError).toBe(true);
    expect(nc.collections.some((c) => c.id === "work")).toBe(true);
    const gone = await call("nextcloud_manage_calendar", { action: "delete", calendar: "work", confirm: true });
    expect(gone.json).toMatchObject({ id: "work", deleted: true });
    expect(nc.collections.some((c) => c.id === "work")).toBe(false);
    expect(words(gone)).toContain("calendar trash");
  });

  it("only unsubscribes from a calendar someone else shared", async () => {
    const nc = nextcloud();
    const { call } = nc.tools();
    const dry = await call("nextcloud_manage_calendar", { action: "delete", calendar: "contact_birthdays", dry_run: true });
    expect(dry.json.would_delete).toMatchObject({ effect: "unsubscribe" });
    const gone = await call("nextcloud_manage_calendar", { action: "delete", calendar: "contact_birthdays", confirm: true });
    expect(words(gone)).toContain("its owner still has it");
  });
});
