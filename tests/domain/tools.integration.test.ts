/**
 * The tools the model calls, against a live Nextcloud (written against 35): calendars and lists by
 * the names a model would use, the answers it reads and the `next` steps it is given. Needs a
 * disposable instance; see tests/core/live.ts. It makes one calendar, deletes it and makes it
 * again. Both stay in the calendar trash of the instance for 30 days, where Nextcloud counts them
 * towards its limit of 30 calendars an account may have; `occ dav:delete-calendar <user> <name>
 * --force` takes them out for good.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, dayIn, toZonedIso } from "../../src/server/domain/dates.js";
import type { NcCalendar } from "../../src/server/nextcloud/types.js";
import { captureTools, type ToolAnswer } from "../core/harness.js";
import { at, empty, live, LIVE, scratch } from "../core/live.js";

describe.skipIf(!LIVE)("the tools against a live Nextcloud", () => {
  const { client, config, timezone: tz } = live();
  const { call } = captureTools(client, config);
  const stamp = Date.now().toString(36);
  let cal: NcCalendar;
  let list: NcCalendar;
  let event = "";
  let series = "";
  let invoice = "";
  let late = "";
  /** The calendar the suite makes with the tool, between tests. */
  const made = { id: "", title: "" };

  /** The tool did its work; its answer says what was done. */
  const ok = (r: ToolAnswer) => expect(r.isError, r.text).toBe(false);
  const hints = (r: ToolAnswer) => [r.json.error, ...(r.json.next ?? [])].filter(Boolean).join(" ");
  const uidsOf = (r: ToolAnswer, key = "events") => r.json[key].map((x: { uid: string }) => x.uid);

  beforeAll(async () => {
    ({ events: cal, reminders: list } = await scratch(client, tz));
  }, 60_000);

  afterAll(async () => {
    if (cal && list) await empty(client, cal, list, tz);
  }, 60_000);

  it("describes the account: the calendars and lists by name, the defaults, what is open", async () => {
    const r = await call("nextcloud_workspace_metadata", { include: ["calendars", "statistics", "reference"] });
    ok(r);
    expect(r.json.quickLookup.calendarIdByName[cal.title]).toBe(cal.id);
    expect(r.json.quickLookup.reminderListIdByName[list.title]).toBe(list.id);
    expect(r.json.calendars.map((c: { id: string }) => c.id)).toContain(cal.id);
    expect(r.json.reminder_lists.map((c: { id: string }) => c.id)).toContain(list.id);
    expect(r.json.defaults.calendar).toMatchObject({ id: expect.any(String), title: expect.any(String) });
    expect(r.json.defaults.reminder_list).toMatchObject({ id: expect.any(String), title: expect.any(String) });
    expect(r.json.statistics).toMatchObject({ events_today: expect.any(Number), events_next_7_days: expect.any(Number) });
    expect(Object.keys(r.json.statistics.reminders_open).sort()).toEqual(["later", "none", "overdue", "today", "week"]);
    expect(r.json.reference.dates).toContain(tz);
  });

  it("creates an event by the calendar's title, and once per key", async () => {
    const args = { title: `Review ${stamp}`, start: "2027-06-10T14:00", end: "2027-06-10T15:00", calendar: cal.title, location: "Room 2", description: "Bring the numbers.", alarms: [{ minutes_before: 15 }], key: `it-${stamp}` };
    const created = await call("nextcloud_create_event", args);
    ok(created);
    event = created.json.uid;
    expect(created.json).toMatchObject({
      uid: expect.stringMatching(/@nextcloud-mcp-apps$/),
      calendar_id: cal.id,
      calendar: cal.title,
      title: `Review ${stamp}`,
      start: toZonedIso(at("2027-06-10T14:00", tz), tz),
      end: toZonedIso(at("2027-06-10T15:00", tz), tz),
      all_day: false,
      location: "Room 2",
      description: "Bring the numbers.",
      created: true,
    });
    expect(created.json.alarms).toEqual([{ minutes_before: 15 }]);
    expect(hints(created)).toContain("nextcloud_update_event");
    // The same key again: the event there is, not a second one.
    const again = await call("nextcloud_create_event", { ...args, description: "Another text" });
    ok(again);
    expect(again.json).toMatchObject({ uid: event, created: false, description: "Bring the numbers." });
  });

  it("gets it with the whole description, and lists it by day, by calendar and by search", async () => {
    const got = await call("nextcloud_get_event", { uid: event });
    ok(got);
    expect(got.json).toMatchObject({ uid: event, calendar_id: cal.id, title: `Review ${stamp}`, location: "Room 2", description: "Bring the numbers." });
    const day = await call("nextcloud_list_events", { from: "2027-06-10", to: "2027-06-10", calendar: cal.title });
    ok(day);
    expect(day.json).toMatchObject({ calendar: cal.title, count: 1, matched: 1, from: toZonedIso(at("2027-06-10T00:00", tz), tz), to: toZonedIso(at("2027-06-11T00:00", tz), tz) });
    expect(uidsOf(day)).toEqual([event]);
    const search = await call("nextcloud_list_events", { from: "2027-06-01", to: "2027-06-30", search: `review ${stamp}` });
    expect(uidsOf(search)).toEqual([event]);
    const nowhere = await call("nextcloud_list_events", { from: "2027-07-01", to: "2027-07-02", calendar: cal.title });
    expect(nowhere.json).toMatchObject({ count: 0, matched: 0 });
    expect(hints(nowhere)).toContain("Widen the window");
  });

  it("moves the event, changes its fields, and clears what was set", async () => {
    const moved = await call("nextcloud_update_event", { uid: event, start: "2027-06-11T16:00", end: "2027-06-11T16:30", location: "Room 3", description: "", alarms: [], title: `Review, moved ${stamp}` });
    ok(moved);
    expect(moved.json).toMatchObject({ uid: event, title: `Review, moved ${stamp}`, start: toZonedIso(at("2027-06-11T16:00", tz), tz), end: toZonedIso(at("2027-06-11T16:30", tz), tz), location: "Room 3" });
    expect(moved.json.description).toBeUndefined();
    expect(moved.json.alarms).toBeUndefined();
    expect((await call("nextcloud_get_event", { uid: event })).json).toMatchObject({ title: `Review, moved ${stamp}`, location: "Room 3" });
  });

  it("deletes with the confirmation only: a dry run shows it, a refusal keeps it", async () => {
    const refused = await call("nextcloud_delete_event", { uid: event });
    expect(refused.isError).toBe(true);
    expect(hints(refused)).toContain("Deletion not confirmed");
    const dry = await call("nextcloud_delete_event", { uid: event, dry_run: true });
    ok(dry);
    expect(dry.json).toMatchObject({ dry_run: true, would_delete: { uid: event, title: `Review, moved ${stamp}`, scope: "event", permanent: true } });
    ok(await call("nextcloud_get_event", { uid: event }));
    const gone = await call("nextcloud_delete_event", { uid: event, confirm: true });
    ok(gone);
    expect(gone.json).toMatchObject({ uid: event, deleted: true, scope: "event" });
    const after = await call("nextcloud_get_event", { uid: event });
    expect(after.isError).toBe(true);
    expect(after.json).toMatchObject({ code: "not_found" });
    expect(hints(after)).toContain("nextcloud_list_events");
  });

  it("repeats weekly, and one happening changes on its own", async () => {
    const made = await call("nextcloud_create_event", { title: `Planning ${stamp}`, start: "2027-05-04T10:00", end: "2027-05-04T10:30", calendar: cal.title, repeat: { frequency: "weekly", on: ["tu", "th"], count: 4 } });
    ok(made);
    series = made.json.uid;
    expect(made.json).toMatchObject({ repeat: "Every week on Tuesday and Thursday, 4 times.", rrule: "FREQ=WEEKLY;COUNT=4;BYDAY=TU,TH" });
    const listed = await call("nextcloud_list_events", { from: "2027-05-04", to: "2027-05-20", calendar: cal.title });
    expect(uidsOf(listed)).toEqual([series, series, series, series]);
    const happenings = listed.json.events as { start: string; recurrence_id: string }[];
    expect(happenings.map((h) => h.start.slice(0, 10))).toEqual(["2027-05-04", "2027-05-06", "2027-05-11", "2027-05-13"]);
    expect(hints(listed)).toContain("recurrence_id");

    const second = happenings[1]!.recurrence_id;
    const changed = await call("nextcloud_update_event", { uid: series, occurrence: second, start: "2027-05-06T15:00", end: "2027-05-06T15:30", title: `Planning, moved ${stamp}` });
    ok(changed);
    expect(changed.json).toMatchObject({ uid: series, recurrence_id: second, changed_occurrence: true, title: `Planning, moved ${stamp}`, start: toZonedIso(at("2027-05-06T15:00", tz), tz) });
    expect((await call("nextcloud_get_event", { uid: series })).json).toMatchObject({ title: `Planning ${stamp}`, changed_occurrences: 1 });

    // One happening, then the series: each needs the confirmation.
    const one = await call("nextcloud_delete_event", { uid: series, occurrence: happenings[0]!.recurrence_id });
    expect(hints(one)).toContain("Deletion not confirmed");
    ok(await call("nextcloud_delete_event", { uid: series, occurrence: happenings[0]!.recurrence_id, confirm: true }));
    const left = await call("nextcloud_list_events", { from: "2027-05-04", to: "2027-05-20", calendar: cal.title });
    expect((left.json.events as { start: string }[]).map((h) => h.start.slice(0, 10))).toEqual(["2027-05-06", "2027-05-11", "2027-05-13"]);
    const all = await call("nextcloud_delete_event", { uid: series, confirm: true });
    ok(all);
    expect(all.json).toMatchObject({ uid: series, deleted: true, scope: "series" });
  });

  it("creates a reminder by the list's title with its due date, priority, categories and an alarm", async () => {
    const made = await call("nextcloud_create_reminder", { title: `Pay the invoice ${stamp}`, list: list.title, due: "2027-04-01T09:00", priority: "high", categories: ["office"], alarms: [{ minutes_before: 60 }], description: "Invoice 2027-041" });
    ok(made);
    invoice = made.json.uid;
    expect(made.json).toMatchObject({
      uid: expect.stringMatching(/@nextcloud-mcp-apps$/),
      list_id: list.id,
      list: list.title,
      due: toZonedIso(at("2027-04-01T09:00", tz), tz),
      priority: "high",
      priority_value: 1,
      completed: false,
      created: true,
      categories: ["office"],
    });
    expect(made.json.alarms).toEqual([{ minutes_before: 60 }]);
    const open = await call("nextcloud_list_reminders", { list: list.title });
    ok(open);
    expect(open.json).toMatchObject({ list: list.title, count: 1, matched: 1, by_due: { overdue: 0, today: 0, week: 0, later: 1, none: 0 } });
    expect(uidsOf(open, "reminders")).toEqual([invoice]);
    const finished = await call("nextcloud_list_reminders", { list: list.title, status: "completed" });
    expect(uidsOf(finished, "reminders")).toEqual([]);
    const important = await call("nextcloud_list_reminders", { list: list.title, priority_at_least: "high" });
    expect(uidsOf(important, "reminders")).toEqual([invoice]);
    const low = await call("nextcloud_list_reminders", { list: list.title, priority: "low" });
    expect(uidsOf(low, "reminders")).toEqual([]);
    const found = await call("nextcloud_list_reminders", { list: list.title, search: "invoice 2027-041" });
    expect(uidsOf(found, "reminders")).toEqual([invoice]);
  });

  it("shows what is overdue as overdue, finishes a reminder and opens it again", async () => {
    const yesterday = addDays(dayIn(tz), -1);
    const made = await call("nextcloud_create_reminder", { list: list.title, title: `Water the plants ${stamp}`, due: yesterday });
    ok(made);
    late = made.json.uid;
    expect(made.json).toMatchObject({ due: yesterday, due_group: "overdue", overdue: true, completed: false });
    const only = await call("nextcloud_list_reminders", { list: list.title, overdue: true });
    expect(uidsOf(only, "reminders")).toEqual([late]);
    expect(hints(only)).toContain("1 open reminder(s) are overdue");

    const finished = await call("nextcloud_update_reminder", { uid: invoice, completed: true });
    ok(finished);
    expect(finished.json).toMatchObject({ uid: invoice, completed: true });
    expect(finished.json.completed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(finished.json.due_group).toBeUndefined();
    expect(uidsOf(await call("nextcloud_list_reminders", { list: list.title, status: "completed" }), "reminders")).toEqual([invoice]);
    const reopened = await call("nextcloud_update_reminder", { uid: invoice, completed: false, percent: 30 });
    ok(reopened);
    expect(reopened.json).toMatchObject({ completed: false, percent: 30 });
    expect(reopened.json.completed_at).toBeUndefined();
    expect(uidsOf(await call("nextcloud_list_reminders", { list: list.title, status: "all" }), "reminders").sort()).toEqual([invoice, late].sort());
    // The reminder's alarm moved with its due date.
    const moved = await call("nextcloud_update_reminder", { uid: invoice, due: "2027-04-05T09:00" });
    ok(moved);
    expect(moved.json).toMatchObject({ due: toZonedIso(at("2027-04-05T09:00", tz), tz), alarms: [{ minutes_before: 60 }] });
  });

  it("deletes a reminder with the confirmation only", async () => {
    for (const uid of [invoice, late]) {
      expect(hints(await call("nextcloud_delete_reminder", { uid }))).toContain("Deletion not confirmed");
      const dry = await call("nextcloud_delete_reminder", { uid, dry_run: true });
      expect(dry.json).toMatchObject({ dry_run: true, would_delete: { uid, permanent: true } });
      const gone = await call("nextcloud_delete_reminder", { uid, confirm: true });
      ok(gone);
      expect(gone.json).toMatchObject({ uid, deleted: true });
    }
    expect(uidsOf(await call("nextcloud_list_reminders", { list: list.title, status: "all" }), "reminders")).toEqual([]);
  });

  it("manages calendars: lists them, makes one, finds it by its title, renames and recolours it", async () => {
    const listed = await call("nextcloud_manage_calendar", { action: "list" });
    ok(listed);
    expect(listed.json.calendars.map((c: { id: string }) => c.id)).toContain(cal.id);
    expect(listed.json.reminder_lists.map((c: { id: string }) => c.id)).toContain(list.id);

    const title = `mcp-it-made-${stamp}`;
    const one = await call("nextcloud_manage_calendar", { action: "create", title, color: "#5B6BD6" });
    ok(one);
    made.id = one.json.id;
    made.title = title;
    expect(one.json).toMatchObject({ id: title, title, color: "#5b6bd6", accepts: ["events"], writable: true });
    expect(hints(one)).toContain(`calendar="${title}"`);
    const anEvent = await call("nextcloud_create_event", { title: "In the new calendar", start: "2027-06-10T10:00", calendar: title });
    expect(anEvent.json).toMatchObject({ calendar_id: title, calendar: title });

    const renamed = await call("nextcloud_manage_calendar", { action: "update", calendar: title, title: `${title} renamed`, color: "#AA3300" });
    ok(renamed);
    expect(renamed.json).toMatchObject({ id: title, title: `${title} renamed`, color: "#aa3300" });
    // Its id stayed: what was put into it is still found by it.
    expect((await call("nextcloud_get_event", { uid: anEvent.json.uid })).json).toMatchObject({ calendar_id: title, calendar: `${title} renamed` });
  });

  it("deletes a calendar with the confirmation only, and makes it again under the name the trash still holds", async () => {
    const id = made.id;
    const refused = await call("nextcloud_manage_calendar", { action: "delete", calendar: id });
    expect(hints(refused)).toContain("Deletion not confirmed");
    const dry = await call("nextcloud_manage_calendar", { action: "delete", calendar: id, dry_run: true });
    ok(dry);
    expect(dry.json).toMatchObject({ dry_run: true, would_delete: { id, events: 1, reminders: 0, trash: expect.stringContaining("30 days") } });
    expect((await call("nextcloud_manage_calendar", { action: "list" })).json.calendars.map((c: { id: string }) => c.id)).toContain(id);

    const gone = await call("nextcloud_manage_calendar", { action: "delete", calendar: id, confirm: true });
    ok(gone);
    expect(gone.json).toMatchObject({ id, deleted: true });
    expect((await call("nextcloud_manage_calendar", { action: "list" })).json.calendars.map((c: { id: string }) => c.id)).not.toContain(id);

    // Nextcloud keeps the address of a deleted calendar for its trash (30 days): the new one gets another name.
    const again = await call("nextcloud_manage_calendar", { action: "create", title: made.title });
    ok(again);
    expect(again.json).toMatchObject({ title: made.title, accepts: ["events"] });
    expect(again.json.id).not.toBe(id);
    expect(again.json.id).toMatch(new RegExp(`^${id}-[0-9a-f]{8}$`));
    ok(await call("nextcloud_manage_calendar", { action: "delete", calendar: again.json.id, confirm: true }));
  });

  it("answers a wrong name, a wrong list or a wrong date with the way out", async () => {
    const noCalendar = await call("nextcloud_list_events", { calendar: `no such ${stamp}` });
    expect(noCalendar.isError).toBe(true);
    expect(noCalendar.json).toMatchObject({ code: "invalid_input" });
    expect(hints(noCalendar)).toContain("nextcloud_workspace_metadata");
    // Events go into a calendar, reminders into a list.
    const wrongKind = await call("nextcloud_create_event", { title: "x", start: "2027-06-10T10:00", calendar: list.title });
    expect(wrongKind.json.code).toBe("unsupported_list");
    expect(hints(wrongKind)).toContain("takes reminders, not events");
    const badDate = await call("nextcloud_create_event", { title: "x", start: "tomorrow-ish", calendar: cal.title });
    expect(badDate.isError).toBe(true);
    expect(badDate.json.code).toBe("invalid_input");
    const backwards = await call("nextcloud_create_reminder", { title: "x", list: list.title, start: "2027-04-02T09:00", due: "2027-04-01T09:00" });
    expect(backwards.isError).toBe(true);
    expect((await call("nextcloud_list_reminders", { list: list.title, status: "all" })).json.count).toBe(0);
  });
});
