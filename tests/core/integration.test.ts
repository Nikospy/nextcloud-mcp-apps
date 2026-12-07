/**
 * The Nextcloud client against a live Nextcloud (written against 35). Needs a disposable
 * instance; see tests/core/live.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, dayIn, toZonedIso } from "../../src/server/domain/dates.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import type { NcCalendar } from "../../src/server/nextcloud/types.js";
import { at, empty, live, LIVE, scratch } from "./live.js";

describe.skipIf(!LIVE)("the Nextcloud client against a live Nextcloud", () => {
  const { url, user, appPassword, client, timezone: tz } = live();
  const stamp = Date.now().toString(36);
  let cal: NcCalendar;
  let list: NcCalendar;
  let timed = "";
  let series = "";
  let invoice = "";

  /** The wall clock of an ISO time, "2027-03-27T09:00". */
  const clock = (iso: string) => toZonedIso(Date.parse(iso), tz).slice(0, 16);
  const happenings = async (uid: string, from: string, to: string) =>
    (await client.listEvents({ from: at(from, tz), to: at(to, tz) }, [cal.id])).occurrences.filter((o) => o.uid === uid);

  beforeAll(async () => {
    ({ events: cal, reminders: list } = await scratch(client, tz));
    await client.updateCalendar(cal.id, { color: "#1d8f8a" });
    cal = await client.calendar(cal.id);
  }, 60_000);

  afterAll(async () => {
    if (cal && list) await empty(client, cal, list, tz);
  }, 60_000);

  // ---------------------------------------------------------------- calendars

  it("lists the calendars and what each takes, with where it lives", async () => {
    const all = await client.listCalendars(true);
    expect(all.find((c) => c.id === cal.id)).toMatchObject({ title: cal.title, color: "#1d8f8a", writable: true, owned: true });
    expect(all.find((c) => c.id === cal.id)!.components).toContain("VEVENT");
    expect(all.find((c) => c.id === list.id)).toMatchObject({ title: list.title, writable: true, owned: true });
    expect(all.find((c) => c.id === list.id)!.components).toContain("VTODO");
    // The id is the last part of where the calendar lives.
    expect(cal.href).toMatch(new RegExp(`/${cal.id}/$`));
  });

  it("renames and recolours a calendar, and the list follows", async () => {
    const renamed = await client.updateCalendar(cal.id, { title: `${cal.title} renamed`, color: null });
    expect(renamed).toMatchObject({ id: cal.id, title: `${cal.title} renamed`, color: null });
    expect((await client.listCalendars()).find((c) => c.id === cal.id)).toMatchObject({ title: `${cal.title} renamed`, color: null });
    await client.updateCalendar(cal.id, { title: cal.title, color: "#1d8f8a" });
    expect(await client.calendar(cal.id)).toMatchObject({ title: cal.title, color: "#1d8f8a" });
  });

  // ---------------------------------------------------------------- events

  it("creates a timed event and reads it back as it was written, alarms included", async () => {
    const { event, created } = await client.createEvent(cal.id, {
      title: "Review the offer",
      description: "Bring the numbers.",
      location: "Room 2",
      url: "https://example.com/call",
      status: "TENTATIVE",
      start: { ms: at("2027-07-14T09:30", tz) },
      end: { ms: at("2027-07-14T10:15", tz) },
      alarms: [{ minutesBefore: 30 }, { action: "EMAIL", at: at("2027-07-13T17:00", tz) }],
    });
    timed = event.uid;
    expect(created).toBe(true);
    const written = {
      uid: event.uid,
      calendarId: cal.id,
      title: "Review the offer",
      description: "Bring the numbers.",
      location: "Room 2",
      url: "https://example.com/call",
      status: "TENTATIVE",
      allDay: false,
      start: toZonedIso(at("2027-07-14T09:30", tz), tz),
      end: toZonedIso(at("2027-07-14T10:15", tz), tz),
    };
    expect(event).toMatchObject(written);
    expect(event.alarms).toEqual([
      { action: "DISPLAY", related: "start", minutesBefore: 30, at: null },
      { action: "EMAIL", related: "start", minutesBefore: null, at: toZonedIso(at("2027-07-13T17:00", tz), tz) },
    ]);
    // Read from the server, not from what was sent.
    expect(await client.getEvent(cal.id, event.uid)).toMatchObject({ ...written, rrule: null, exceptions: 0 });
  });

  it("makes an all-day event of three days; its end is the day after the last", async () => {
    const { event } = await client.createEvent(cal.id, { title: "Off-site", start: { day: "2027-03-10" }, end: { day: "2027-03-13" } });
    expect(event).toMatchObject({ allDay: true, start: "2027-03-10", end: "2027-03-13", alarms: [] });
    expect(await client.getEvent(cal.id, event.uid)).toMatchObject({ allDay: true, start: "2027-03-10", end: "2027-03-13" });
    // A whole day, and every day it takes.
    const days = (await client.listEvents({ from: at("2027-03-09T00:00", tz), to: at("2027-03-14T00:00", tz) }, [cal.id])).occurrences.filter((o) => o.uid === event.uid);
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({ start: "2027-03-10", end: "2027-03-13" });
  });

  it("expands a repeating event into its happenings, at the same time on the user's clock across the change to summer time", async () => {
    const start = at("2027-03-26T09:00", tz);
    const { event } = await client.createEvent(cal.id, { title: "Stand-up", start: { ms: start }, end: { ms: start + 30 * 60_000 }, rrule: "FREQ=DAILY;COUNT=4" });
    series = event.uid;
    expect(event.rrule).toBe("FREQ=DAILY;COUNT=4");
    const four = await happenings(series, "2027-03-26T00:00", "2027-03-30T00:00");
    // 28 March 2027 the clock goes forward in Europe: the happening stays at nine.
    expect(four.map((o) => clock(o.start))).toEqual(["2027-03-26T09:00", "2027-03-27T09:00", "2027-03-28T09:00", "2027-03-29T09:00"]);
    expect(four.map((o) => clock(o.end))).toEqual(["2027-03-26T09:30", "2027-03-27T09:30", "2027-03-28T09:30", "2027-03-29T09:30"]);
    for (const o of four) expect(o).toMatchObject({ recurring: true, title: "Stand-up" });
    expect(new Set(four.map((o) => o.recurrenceId)).size).toBe(4);
    // Nothing after the last one.
    expect(await happenings(series, "2027-03-30T00:00", "2027-04-30T00:00")).toEqual([]);
  });

  it("changes one happening on its own: the series stays, that one differs", async () => {
    const second = (await happenings(series, "2027-03-27T00:00", "2027-03-28T00:00"))[0]!;
    const occurrence = second.recurrenceId!;
    await client.updateEvent(cal.id, series, { title: "Stand-up moved", start: { ms: at("2027-03-27T15:00", tz) }, end: { ms: at("2027-03-27T15:30", tz) } }, occurrence);
    expect(await client.getEvent(cal.id, series)).toMatchObject({ title: "Stand-up", rrule: "FREQ=DAILY;COUNT=4", exceptions: 1 });
    const changed = await client.getOccurrence(cal.id, series, occurrence);
    expect(changed).toMatchObject({ title: "Stand-up moved", exception: true });
    expect(clock(changed!.start)).toBe("2027-03-27T15:00");
    const week = await happenings(series, "2027-03-26T00:00", "2027-03-30T00:00");
    expect(week.map((o) => o.title)).toEqual(["Stand-up", "Stand-up moved", "Stand-up", "Stand-up"]);
    expect(week.map((o) => clock(o.start).slice(11))).toEqual(["09:00", "15:00", "09:00", "09:00"]);
    // The series itself still says nine.
    expect(clock((await client.getEvent(cal.id, series)).start)).toBe("2027-03-26T09:00");
  });

  it("deletes one happening, then what is left of the series", async () => {
    const first = (await happenings(series, "2027-03-26T00:00", "2027-03-27T00:00"))[0]!;
    expect(await client.deleteEvent(cal.id, series, first.recurrenceId!)).toBe("occurrence");
    expect(await happenings(series, "2027-03-26T00:00", "2027-03-30T00:00")).toHaveLength(3);
    expect(await client.deleteEvent(cal.id, series)).toBe("series");
    await expect(client.getEvent(cal.id, series)).rejects.toMatchObject({ name: "NextcloudError", code: "not_found" });
    expect(await happenings(series, "2027-03-26T00:00", "2027-03-30T00:00")).toEqual([]);
  });

  it("makes an event once per uid: a second call returns the first", async () => {
    const uid = `mcp-it-${stamp}-once@nextcloud-mcp-apps`;
    const input = { title: "Once", start: { ms: at("2027-08-02T10:00", tz) } };
    const first = await client.createEvent(cal.id, input, uid);
    const second = await client.createEvent(cal.id, { ...input, title: "Twice?" }, uid);
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, event: { uid, title: "Once" } });
  });

  it("changes an event: fields, the day, the time; and clears what was set", async () => {
    const { event } = await client.createEvent(cal.id, { title: "Dentist", location: "High street", start: { ms: at("2027-09-01T08:00", tz) }, end: { ms: at("2027-09-01T09:00", tz) }, alarms: [{ minutesBefore: 60 }] });
    const moved = await client.updateEvent(cal.id, event.uid, { title: "Dentist (moved)", location: null, description: "Take the card.", start: { ms: at("2027-09-03T13:00", tz) }, end: { ms: at("2027-09-03T13:30", tz) }, alarms: [] });
    expect(moved).toMatchObject({ title: "Dentist (moved)", location: null, description: "Take the card.", start: toZonedIso(at("2027-09-03T13:00", tz), tz), end: toZonedIso(at("2027-09-03T13:30", tz), tz), alarms: [] });
    expect(await client.getEvent(cal.id, event.uid)).toMatchObject({ title: "Dentist (moved)", location: null, description: "Take the card." });
  });

  // ---------------------------------------------------------------- reminders

  it("creates a reminder with its dates, priority, progress, categories and alarms, and reads it back", async () => {
    const { reminder, created } = await client.createReminder(list.id, {
      title: "Pay the invoice",
      description: "Invoice 2027-041",
      location: "Desk",
      priority: 1,
      percent: 40,
      categories: ["office", "money"],
      start: { ms: at("2027-03-30T09:00", tz) },
      due: { ms: at("2027-04-01T09:00", tz) },
      alarms: [{ minutesBefore: 1440 }, { action: "EMAIL", minutesBefore: 0 }],
    });
    invoice = reminder.uid;
    expect(created).toBe(true);
    const written = {
      uid: reminder.uid,
      listId: list.id,
      title: "Pay the invoice",
      description: "Invoice 2027-041",
      location: "Desk",
      // Under way, as iCalendar has it: something between 0 and 100 percent.
      status: "in-process",
      completedAt: null,
      priority: 1,
      percent: 40,
      start: toZonedIso(at("2027-03-30T09:00", tz), tz),
      due: toZonedIso(at("2027-04-01T09:00", tz), tz),
      categories: ["office", "money"],
    };
    expect(reminder).toMatchObject(written);
    // A reminder keeps its alarms as fixed times (as Apple Reminders does): where each one is,
    // and how far that is from the due date.
    expect(reminder.alarms).toEqual([
      { action: "DISPLAY", related: "start", minutesBefore: 1440, at: toZonedIso(at("2027-03-31T09:00", tz), tz) },
      { action: "EMAIL", related: "start", minutesBefore: 0, at: toZonedIso(at("2027-04-01T09:00", tz), tz) },
    ]);
    expect(await client.getReminder(list.id, reminder.uid)).toMatchObject({ ...written, percent: 40 });
  });

  it("finishes a reminder and opens it again", async () => {
    const done = await client.updateReminder(list.id, invoice, { completed: true });
    expect(done).toMatchObject({ status: "completed" });
    expect(done.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect((await client.listReminders([list.id])).reminders.find((r) => r.uid === invoice)).toMatchObject({ status: "completed" });
    const again = await client.updateReminder(list.id, invoice, { completed: false, percent: 0 });
    expect(again).toMatchObject({ status: "needs-action", completedAt: null, percent: 0 });
    expect(await client.updateReminder(list.id, invoice, { percent: 20 })).toMatchObject({ status: "in-process", percent: 20 });
    expect(await client.updateReminder(list.id, invoice, { percent: 60, priority: 5 })).toMatchObject({ status: "in-process", percent: 60, priority: 5 });
    // All the progress there is finishes it.
    expect(await client.updateReminder(list.id, invoice, { percent: 100 })).toMatchObject({ status: "completed", percent: 100 });
    expect(await client.updateReminder(list.id, invoice, { completed: false, percent: 0, priority: 1 })).toMatchObject({ status: "needs-action", percent: 0, priority: 1 });
  });

  it("moves a reminder's alarms with its due date", async () => {
    const moved = await client.updateReminder(list.id, invoice, { due: { ms: at("2027-04-08T09:00", tz) } });
    expect(moved.alarms).toEqual([
      { action: "DISPLAY", related: "start", minutesBefore: 1440, at: toZonedIso(at("2027-04-07T09:00", tz), tz) },
      { action: "EMAIL", related: "start", minutesBefore: 0, at: toZonedIso(at("2027-04-08T09:00", tz), tz) },
    ]);
    expect(await client.getReminder(list.id, invoice)).toMatchObject({ alarms: moved.alarms });
    // Alarms given with the change are the ones from then on.
    const replaced = await client.updateReminder(list.id, invoice, { due: { ms: at("2027-04-09T09:00", tz) }, alarms: [{ minutesBefore: 30 }] });
    expect(replaced.alarms).toEqual([{ action: "DISPLAY", related: "start", minutesBefore: 30, at: toZonedIso(at("2027-04-09T08:30", tz), tz) }]);
  });

  it("takes a due date that is a whole day, and none", async () => {
    const day = await client.createReminder(list.id, { title: "Whole day", due: { day: "2027-02-03" } });
    expect(day.reminder).toMatchObject({ due: "2027-02-03", start: null, status: "needs-action" });
    const none = await client.createReminder(list.id, { title: "No date" });
    expect(none.reminder).toMatchObject({ due: null, start: null, priority: 0, percent: 0 });
    // Only the list asked for; the tools and views put them in order.
    const { reminders } = await client.listReminders([list.id]);
    expect(reminders.map((r) => r.title).sort()).toEqual(["No date", "Pay the invoice", "Whole day"]);
  });

  // ---------------------------------------------------------------- errors and lookups

  it("says what is wrong: an unknown event, a list that takes no events, an unknown calendar", async () => {
    await expect(client.getEvent(cal.id, "no-such@nextcloud-mcp-apps")).rejects.toMatchObject({ name: "NextcloudError", code: "not_found" });
    await expect(client.createEvent(list.id, { title: "No events here", start: { ms: at("2027-08-02T10:00", tz) } })).rejects.toMatchObject({ name: "NextcloudError" });
    await expect(client.createReminder(cal.id, { title: "No reminders here" })).rejects.toMatchObject({ name: "NextcloudError" });
    await expect(client.getEvent("no-such-calendar", timed)).rejects.toMatchObject({ name: "NextcloudError" });
  });

  it("finds where an event and a reminder live by their uid, from a client that has seen nothing", async () => {
    const fresh = new NextcloudClient(url, user, appPassword, { timezone: tz });
    expect(await fresh.findCalendar(timed, "VEVENT")).toBe(cal.id);
    expect(await fresh.findCalendar(invoice, "VTODO")).toBe(list.id);
    await expect(fresh.findCalendar("no-such@nextcloud-mcp-apps", "VEVENT")).rejects.toMatchObject({ code: "not_found" });
  });

  it("finds events and reminders that were made today, where today is in the user's zone", async () => {
    // The server time is not the user's time: between midnight and the change of the day elsewhere.
    const today = dayIn(tz);
    const { event } = await client.createEvent(cal.id, { title: "Today", start: { day: today }, end: { day: addDays(today, 1) } });
    const { reminder } = await client.createReminder(list.id, { title: "Today too", due: { day: today } });
    const events = await client.listEvents({ from: at(`${today}T00:00`, tz), to: at(`${addDays(today, 1)}T00:00`, tz) }, [cal.id]);
    expect(events.occurrences.some((o) => o.uid === event.uid)).toBe(true);
    expect((await client.listReminders([list.id])).reminders.some((r) => r.uid === reminder.uid)).toBe(true);
  });
});
