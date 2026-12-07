import { describe, expect, it } from "vitest";
import { toZonedIso, zonedToUtcMs } from "../../src/server/domain/dates.js";
import { zoneFromTzid } from "../../src/server/nextcloud/ical.js";
import { buildEvent, ensureException, excludeOccurrence, expandEvent, occurrenceKey, patchEvent, readEvent, readEventResource, type EventResource } from "../../src/server/nextcloud/events.js";
import { buildTodo, patchTodo, readTodo, readTodoResource, type TodoResource } from "../../src/server/nextcloud/todos.js";
import { NextcloudError } from "../../src/server/nextcloud/dav.js";
import type { EventInput, EventPatch, ReminderInput, ReminderPatch } from "../../src/server/nextcloud/types.js";

const TZ = "Europe/Warsaw";
const ms = (iso: string) => Date.parse(iso);
const line = (ical: string, name: string) => ical.split(/\r?\n/).find((l) => l.startsWith(name)) ?? null;
const ref = { calendarId: "personal", href: "/remote.php/dav/calendars/alice/personal/x.ics", etag: "e1" };
const ics = (lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...lines, "END:VCALENDAR", ""].join("\r\n");

/** A weekly series with one occurrence excluded, one moved and one cancelled. */
const WEEKLY = ics([
  "BEGIN:VEVENT",
  "UID:weekly@x",
  "DTSTAMP:20261201T000000Z",
  "SUMMARY:Weekly sync",
  "DTSTART;TZID=Europe/Warsaw:20261207T090000",
  "DTEND;TZID=Europe/Warsaw:20261207T093000",
  "RRULE:FREQ=WEEKLY;COUNT=6",
  "EXDATE;TZID=Europe/Warsaw:20261214T090000",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:weekly@x",
  "RECURRENCE-ID;TZID=Europe/Warsaw:20261221T090000",
  "DTSTAMP:20261201T000000Z",
  "SUMMARY:Weekly sync (moved)",
  "DTSTART;TZID=Europe/Warsaw:20261221T150000",
  "DTEND;TZID=Europe/Warsaw:20261221T153000",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:weekly@x",
  "RECURRENCE-ID;TZID=Europe/Warsaw:20261228T090000",
  "DTSTAMP:20261201T000000Z",
  "SUMMARY:Weekly sync",
  "STATUS:CANCELLED",
  "DTSTART;TZID=Europe/Warsaw:20261228T090000",
  "DTEND;TZID=Europe/Warsaw:20261228T093000",
  "END:VEVENT",
]);
const winter = { from: ms("2026-12-01T00:00:00+01:00"), to: ms("2027-01-16T00:00:00+01:00") };

function resource(lines: string[]): EventResource {
  return readEventResource(ref, ics(lines));
}

describe("reading times", () => {
  const startOf = (dtstart: string, userTz = TZ) => readEvent(resource(["BEGIN:VEVENT", "UID:t@x", "DTSTAMP:20261201T000000Z", "SUMMARY:t", dtstart, "END:VEVENT"]), userTz).start;

  it("reads a floating time as the wall-clock in the user's zone, whatever zone the server runs in", () => {
    expect(startOf("DTSTART:20260701T190000")).toBe("2026-07-01T19:00:00+02:00");
    expect(startOf("DTSTART:20260115T190000", TZ)).toBe("2026-01-15T19:00:00+01:00");
    // The same floating value means something else for a user elsewhere.
    expect(startOf("DTSTART:20260701T190000", "America/New_York")).toBe("2026-07-01T19:00:00-04:00");
    expect(startOf("DTSTART:20260701T190000", "Asia/Kolkata")).toBe("2026-07-01T19:00:00+05:30");
  });

  it("follows the TZID parameter, also when there is no VTIMEZONE next to it", () => {
    expect(startOf("DTSTART;TZID=Europe/Warsaw:20261207T090000")).toBe("2026-12-07T09:00:00+01:00");
    expect(startOf("DTSTART;TZID=Europe/Warsaw:20260707T090000")).toBe("2026-07-07T09:00:00+02:00");
    expect(startOf("DTSTART;TZID=America/New_York:20260707T090000")).toBe("2026-07-07T15:00:00+02:00");
    // With a VTIMEZONE in the data the instants agree.
    const withZone = readEvent(
      resource(["BEGIN:VTIMEZONE", "TZID:Custom/Zone", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0530", "TZOFFSETTO:+0530", "END:STANDARD", "END:VTIMEZONE", "BEGIN:VEVENT", "UID:t@x", "DTSTAMP:20261201T000000Z", "SUMMARY:t", "DTSTART;TZID=Custom/Zone:20260707T090000", "END:VEVENT"]),
      TZ,
    );
    // Shown in the user's zone: nine in a zone five and a half hours ahead of UTC is half past five in Warsaw.
    expect(withZone.start).toBe("2026-07-07T05:30:00+02:00");
    expect(zoneFromTzid("/mozilla.org/20070129_1/Europe/Berlin")).toBe("Europe/Berlin");
    expect(zoneFromTzid('"Europe/Warsaw"')).toBe("Europe/Warsaw");
    expect(zoneFromTzid("W. Europe Standard Time")).toBeNull();
  });

  it("reads UTC, whole days and durations", () => {
    expect(startOf("DTSTART:20260105T080000Z")).toBe("2026-01-05T09:00:00+01:00");
    const allDay = readEvent(resource(["BEGIN:VEVENT", "UID:a@x", "DTSTAMP:20261201T000000Z", "SUMMARY:a", "DTSTART;VALUE=DATE:20261208", "DTEND;VALUE=DATE:20261210", "END:VEVENT"]), TZ);
    expect(allDay).toMatchObject({ allDay: true, start: "2026-12-08", end: "2026-12-10" });
    const duration = readEvent(resource(["BEGIN:VEVENT", "UID:d@x", "DTSTAMP:20261201T000000Z", "SUMMARY:d", "DTSTART:20261207T090000Z", "DURATION:PT2H", "END:VEVENT"]), TZ);
    expect(duration.end).toBe("2026-12-07T12:00:00+01:00");
  });

  it("resolves text escapes, and tells what an event repeats", () => {
    const event = readEvent(resource(["BEGIN:VEVENT", "UID:t@x", "DTSTAMP:20261201T000000Z", "SUMMARY:A\\; b\\, c", "DESCRIPTION:first\\nsecond line", "LOCATION:Room 1", "DTSTART:20261207T090000Z", "DTEND:20261207T093000Z", "RRULE:FREQ=DAILY;INTERVAL=2", "END:VEVENT"]), TZ);
    expect(event).toMatchObject({ title: "A; b, c", description: "first\nsecond line", location: "Room 1", rrule: "FREQ=DAILY;INTERVAL=2", exceptions: 0 });
  });
});

describe("expanding a series", () => {
  it("expands the rule, honours EXDATE, and lets changed and cancelled occurrences replace theirs", () => {
    const out = expandEvent(readEventResource(ref, WEEKLY), winter, TZ);
    expect(out.map((o) => `${o.start} ${o.title}${o.exception ? " [exception]" : ""}`)).toEqual([
      "2026-12-07T09:00:00+01:00 Weekly sync",
      "2026-12-21T15:00:00+01:00 Weekly sync (moved) [exception]",
      "2027-01-04T09:00:00+01:00 Weekly sync",
      "2027-01-11T09:00:00+01:00 Weekly sync",
    ]);
    // The moved one is still addressed by the place it has in the series.
    expect(out[1].recurrenceId).toBe("2026-12-21T09:00:00+01:00");
    expect(out[1]).toMatchObject({ recurring: true, rrule: "FREQ=WEEKLY;COUNT=6", end: "2026-12-21T15:30:00+01:00", allDay: false });
  });

  it("keeps the window: what starts before it and runs into it counts, what starts at its end does not", () => {
    const day = { from: ms("2026-12-09T00:00:00+01:00"), to: ms("2026-12-10T00:00:00+01:00") };
    const allDay = readEventResource(ref, ics(["BEGIN:VEVENT", "UID:c@x", "DTSTAMP:20261201T000000Z", "SUMMARY:Conference", "DTSTART;VALUE=DATE:20261208", "DTEND;VALUE=DATE:20261210", "END:VEVENT"]));
    expect(expandEvent(allDay, day, TZ).map((o) => o.start)).toEqual(["2026-12-08"]);
    const edge = { from: ms("2026-12-07T09:00:00+01:00"), to: ms("2026-12-08T00:00:00+01:00") };
    expect(expandEvent(readEventResource(ref, WEEKLY), edge, TZ).map((o) => o.start)).toEqual(["2026-12-07T09:00:00+01:00"]);
  });

  it("expands all-day, UTC and floating series across a DST change", () => {
    const daily = (dtstart: string, rrule: string) => expandEvent(readEventResource(ref, ics(["BEGIN:VEVENT", "UID:r@x", "DTSTAMP:20261201T000000Z", "SUMMARY:r", dtstart, "RRULE:" + rrule, "END:VEVENT"])), winter, TZ).map((o) => `${o.start}→${o.end}`);
    expect(daily("DTSTART;VALUE=DATE:20261207", "FREQ=WEEKLY;COUNT=3")).toEqual(["2026-12-07→2026-12-08", "2026-12-14→2026-12-15", "2026-12-21→2026-12-22"]);
    // Ten UTC is eleven before the change of time and thirteen after it: the instant stays, the local hour follows the zone.
    const acrossDst = { from: ms("2026-03-28T00:00:00+01:00"), to: ms("2026-03-30T00:00:00+02:00") };
    const tenUtc = readEventResource(ref, ics(["BEGIN:VEVENT", "UID:r@x", "DTSTAMP:20261201T000000Z", "SUMMARY:r", "DTSTART:20260320T100000Z", "DTEND:20260320T110000Z", "RRULE:FREQ=DAILY;UNTIL=20260402T000000Z", "END:VEVENT"]));
    expect(expandEvent(tenUtc, acrossDst, TZ).map((o) => `${o.start}→${o.end}`)).toEqual([
      "2026-03-28T11:00:00+01:00→2026-03-28T12:00:00+01:00",
      "2026-03-29T12:00:00+02:00→2026-03-29T13:00:00+02:00",
    ]);
    // A local time in a zone stays at its hour instead: nine stays nine on both sides of the change.
    const local = readEventResource(ref, ics(["BEGIN:VEVENT", "UID:l@x", "DTSTAMP:20261201T000000Z", "SUMMARY:l", "DTSTART;TZID=Europe/Warsaw:20260328T090000", "DTEND;TZID=Europe/Warsaw:20260328T100000", "RRULE:FREQ=DAILY;COUNT=2", "END:VEVENT"]));
    expect(expandEvent(local, acrossDst, TZ).map((o) => o.start)).toEqual(["2026-03-28T09:00:00+01:00", "2026-03-29T09:00:00+02:00"]);
    const monthly = expandEvent(
      readEventResource(ref, ics(["BEGIN:VEVENT", "UID:m@x", "DTSTAMP:20261201T000000Z", "SUMMARY:m", "DTSTART:20260105T080000Z", "DTEND:20260105T083000Z", "RRULE:FREQ=MONTHLY;BYMONTHDAY=5;UNTIL=20270601T000000Z", "END:VEVENT"])),
      { from: ms("2026-11-01T00:00:00+01:00"), to: ms("2027-04-01T00:00:00+02:00") },
      TZ,
    ).map((o) => o.start);
    expect(monthly).toEqual(["2026-11-05T09:00:00+01:00", "2026-12-05T09:00:00+01:00", "2027-01-05T09:00:00+01:00", "2027-02-05T09:00:00+01:00", "2027-03-05T09:00:00+01:00"]);
  });

  it("gives an event that does not repeat one occurrence without a recurrence id", () => {
    const single = readEventResource(ref, ics(["BEGIN:VEVENT", "UID:s@x", "DTSTAMP:20261201T000000Z", "SUMMARY:s", "DTSTART:20261207T090000Z", "DTEND:20261207T093000Z", "END:VEVENT"]));
    const [only] = expandEvent(single, winter, TZ);
    expect(only).toMatchObject({ recurring: false, recurrenceId: null, exception: false, rrule: null });
  });
});

describe("writing events", () => {
  const base: EventInput = { title: "Lunch", start: { ms: ms("2026-07-01T19:00:00+02:00") }, end: { ms: ms("2026-07-01T20:00:00+02:00") } };

  it("writes a timed event in the user's zone: a time given with an offset keeps its local hour", () => {
    const ical = buildEvent(base, "lunch@x", TZ).toString();
    expect(line(ical, "DTSTART")).toBe("DTSTART;TZID=Europe/Warsaw:20260701T190000");
    expect(line(ical, "DTEND")).toBe("DTEND;TZID=Europe/Warsaw:20260701T200000");
    expect(line(ical, "DTSTAMP")).toMatch(/^DTSTAMP:\d{8}T\d{6}Z$/);
    expect(line(ical, "UID")).toBe("UID:lunch@x");
    // The same instant given for winter keeps 19:00 as well.
    expect(line(buildEvent({ ...base, start: { ms: ms("2026-01-15T19:00:00+01:00") } }, "w@x", TZ).toString(), "DTSTART")).toBe("DTSTART;TZID=Europe/Warsaw:20260115T190000");
  });

  it("writes an all-day event as dates and defaults to one day", () => {
    const ical = buildEvent({ title: "Off", start: { day: "2026-12-08" } }, "off@x", TZ).toString();
    expect(line(ical, "DTSTART")).toBe("DTSTART;VALUE=DATE:20261208");
    expect(line(ical, "DTEND")).toBe("DTEND;VALUE=DATE:20261209");
  });

  it("writes alarms, a recurrence rule and escapes text, and reads them back the same", () => {
    const input: EventInput = { ...base, title: "A; b, c", description: "one\ntwo", rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10", alarms: [{ minutesBefore: 10 }, { minutesBefore: 1440 }, { action: "EMAIL", at: ms("2026-06-30T08:00:00+02:00") }] };
    const ical = buildEvent(input, "full@x", TZ).toString();
    expect(line(ical, "SUMMARY")).toBe("SUMMARY:A\\; b\\, c");
    // ical.js writes the parts of a rule in its own order.
    expect(line(ical, "RRULE")).toBe("RRULE:FREQ=WEEKLY;COUNT=10;BYDAY=MO,WE");
    expect(line(ical, "TRIGGER;RELATED=START")).toBe("TRIGGER;RELATED=START:-PT10M");
    expect(ical).toContain("TRIGGER;VALUE=DATE-TIME:20260630T060000Z");
    const back = readEvent(readEventResource(ref, ical), TZ);
    expect(back).toMatchObject({ title: "A; b, c", description: "one\ntwo", rrule: "FREQ=WEEKLY;COUNT=10;BYDAY=MO,WE" });
    expect(back.alarms).toEqual([
      { action: "DISPLAY", related: "start", minutesBefore: 10, at: null },
      { action: "DISPLAY", related: "start", minutesBefore: 1440, at: null },
      // A fixed alarm stays a fixed time: it does not move when the event does.
      { action: "EMAIL", related: "start", minutesBefore: null, at: "2026-06-30T08:00:00+02:00" },
    ]);
  });

  it("refuses what Nextcloud would refuse, before anything is sent", () => {
    const endBeforeStart = () => buildEvent({ ...base, end: { ms: ms("2026-07-01T18:00:00+02:00") } }, "x@x", TZ);
    expect(endBeforeStart).toThrow(/end before it starts/);
    expect(() => buildEvent({ ...base, rrule: "FREQ=NEVER" }, "x@x", TZ)).toThrow(NextcloudError);
    expect(() => buildEvent({ ...base, rrule: "FREQ=NEVER" }, "x@x", TZ)).toThrow(/not a valid recurrence rule/);
  });

  it("patches only what is given and keeps the form the times were written in", () => {
    const utc = readEventResource(ref, ics(["BEGIN:VEVENT", "UID:u@x", "DTSTAMP:20261201T000000Z", "SUMMARY:U", "DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "LOCATION:Room 1", "END:VEVENT"]));
    patchEvent(utc.master, { title: "Renamed", location: null }, TZ);
    let ical = utc.calendar.toString();
    expect(line(ical, "SUMMARY")).toBe("SUMMARY:Renamed");
    expect(line(ical, "LOCATION")).toBeNull();
    expect(line(ical, "DTSTART")).toBe("DTSTART:20261207T090000Z");
    // Only the start moves: the length stays (one hour), the form stays UTC.
    patchEvent(utc.master, { start: { ms: ms("2026-12-08T14:00:00+01:00") } }, TZ);
    ical = utc.calendar.toString();
    expect(line(ical, "DTSTART")).toBe("DTSTART:20261208T130000Z");
    expect(line(ical, "DTEND")).toBe("DTEND:20261208T140000Z");
    expect(Number(line(ical, "SEQUENCE")!.split(":")[1])).toBe(2);
  });

  it("changes one occurrence on its own and deletes another", () => {
    const res = readEventResource(ref, WEEKLY);
    const key = occurrenceKey({ form: { kind: "tzid", tzid: "Europe/Warsaw", zone: TZ }, day: null, ms: ms("2027-01-04T09:00:00+01:00") });
    patchEvent(ensureException(res, key, TZ), { title: "First sync of the year" }, TZ);
    patchEvent(ensureException(res, key, TZ), { start: { ms: ms("2027-01-04T10:00:00+01:00") } }, TZ);
    const created = res.exceptions.find((ex) => line(ex.toString(), "RECURRENCE-ID")?.endsWith("20270104T090000"))!;
    expect(line(created.toString(), "RECURRENCE-ID")).toBe("RECURRENCE-ID;TZID=Europe/Warsaw:20270104T090000");
    // A changed occurrence stands alone: it carries neither the rule nor the exclusions.
    expect(created.hasProperty("rrule")).toBe(false);
    expect(expandEvent(res, winter, TZ).find((o) => o.recurrenceId === "2027-01-04T09:00:00+01:00")).toMatchObject({ title: "First sync of the year", start: "2027-01-04T10:00:00+01:00", exception: true });

    excludeOccurrence(res, occurrenceKey({ form: { kind: "tzid", tzid: TZ, zone: TZ }, day: null, ms: ms("2026-12-07T09:00:00+01:00") }), TZ);
    expect(line(res.master.toString(), "EXDATE")).toBe("EXDATE;TZID=Europe/Warsaw:20261214T090000,20261207T090000");
    expect(expandEvent(res, winter, TZ).map((o) => o.start.slice(0, 10))).toEqual(["2026-12-21", "2027-01-04", "2027-01-11"]);
    expect(toZonedIso(zonedToUtcMs(2027, 1, 4, 9, 0, 0, TZ), TZ)).toBe("2027-01-04T09:00:00+01:00");
  });

  it("gives a changed occurrence the times of that occurrence, also when only its title changes", () => {
    // The copy is made from the series, whose times are those of the first occurrence: without care
    // a change of the title alone would move the occurrence onto the first one's day.
    const res = readEventResource(ref, WEEKLY);
    const key = occurrenceKey({ form: { kind: "tzid", tzid: "Europe/Warsaw", zone: TZ }, day: null, ms: ms("2027-01-11T09:00:00+01:00") });
    const created = ensureException(res, key, TZ);
    patchEvent(created, { title: "Only the title" }, TZ);
    expect(line(created.toString(), "RECURRENCE-ID")).toBe("RECURRENCE-ID;TZID=Europe/Warsaw:20270111T090000");
    expect(line(created.toString(), "DTSTART")).toBe("DTSTART;TZID=Europe/Warsaw:20270111T090000");
    expect(line(created.toString(), "DTEND")).toBe("DTEND;TZID=Europe/Warsaw:20270111T093000");
    const day = { from: ms("2027-01-11T00:00:00+01:00"), to: ms("2027-01-12T00:00:00+01:00") };
    expect(expandEvent(res, day, TZ)).toMatchObject([{ title: "Only the title", start: "2027-01-11T09:00:00+01:00", end: "2027-01-11T09:30:00+01:00", exception: true }]);
    // The day it would have jumped to is not taken twice.
    const first = { from: ms("2026-12-07T00:00:00+01:00"), to: ms("2026-12-08T00:00:00+01:00") };
    expect(expandEvent(res, first, TZ).map((o) => o.title)).toEqual(["Weekly sync"]);
  });
});

describe("reminders", () => {
  const listRef = { calendarId: "tasks", href: "/remote.php/dav/calendars/alice/tasks/t.ics", etag: "t1" };
  const base: ReminderInput = { title: "Podlać kwiaty", due: { ms: ms("2026-10-10T09:00:00+02:00") } };

  it("writes dates in UTC: an offset is never glued to the time", () => {
    const ical = buildTodo(base, "t@x", TZ).toString();
    expect(line(ical, "DUE")).toBe("DUE:20261010T070000Z");
    expect(ical).not.toMatch(/\+\d{4}Z/);
    expect(line(ical, "DTSTAMP")).toMatch(/^DTSTAMP:\d{8}T\d{6}Z$/);
    expect(line(ical, "STATUS")).toBe("STATUS:NEEDS-ACTION");
    expect(line(ical, "PERCENT-COMPLETE")).toBe("PERCENT-COMPLETE:0");
    // Across the change of time: central European summer time before, winter time after.
    expect(line(buildTodo({ title: "a", due: { ms: ms("2026-10-24T09:00:00+02:00") } }, "a@x", TZ).toString(), "DUE")).toBe("DUE:20261024T070000Z");
    expect(line(buildTodo({ title: "b", due: { ms: ms("2026-10-26T09:00:00+01:00") } }, "b@x", TZ).toString(), "DUE")).toBe("DUE:20261026T080000Z");
  });

  it("stores alarms with an absolute time, as Apple Reminders does", () => {
    const relative = buildTodo({ ...base, alarms: [{ minutesBefore: 15 }] }, "t@x", TZ).toString();
    expect(relative).toContain("BEGIN:VALARM\r\nACTION:DISPLAY");
    expect(line(relative, "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261010T064500Z");
    expect(line(buildTodo({ ...base, alarms: [{ minutesBefore: 0 }] }, "t@x", TZ).toString(), "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261010T070000Z");
    expect(line(buildTodo({ ...base, due: { ms: ms("2026-10-26T09:00:00+01:00") }, alarms: [{ minutesBefore: 0 }] }, "t@x", TZ).toString(), "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261026T080000Z");
    expect(line(buildTodo({ title: "x", alarms: [{ at: ms("2026-10-10T08:30:00+02:00") }] }, "t@x", TZ).toString(), "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261010T063000Z");
    expect(() => buildTodo({ title: "x", alarms: [{ minutesBefore: 15 }] }, "t@x", TZ)).toThrow(/needs a due date/);
    // A day without a time stands for nine in the morning (seven UTC in summer time).
    expect(line(buildTodo({ title: "x", due: { day: "2026-10-10" }, alarms: [{ minutesBefore: 0 }] }, "t@x", TZ).toString(), "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261010T070000Z");
  });

  it("moves a reminder's alarms with the day they count from", () => {
    const res = readTodoResource(listRef, buildTodo({ ...base, alarms: [{ minutesBefore: 1440 }, { minutesBefore: 0 }] }, "t@x", TZ).toString());
    const alarms = () => readTodo(res, TZ).alarms.map((a) => [a.minutesBefore, a.at]);
    // A week later: a day before is still a day before.
    patchTodo(res, { due: { ms: ms("2026-10-17T09:00:00+02:00") } }, TZ);
    expect(alarms()).toEqual([
      [1440, "2026-10-16T09:00:00+02:00"],
      [0, "2026-10-17T09:00:00+02:00"],
    ]);
    // Only the start moves, and the due date is what the alarms count from: they stay.
    patchTodo(res, { start: { ms: ms("2026-10-11T09:00:00+02:00") } }, TZ);
    expect(alarms()).toEqual([
      [1440, "2026-10-16T09:00:00+02:00"],
      [0, "2026-10-17T09:00:00+02:00"],
    ]);
    // No due date any more: the start is what they count from.
    patchTodo(res, { due: null }, TZ);
    expect(alarms()).toEqual([
      [1440, "2026-10-10T09:00:00+02:00"],
      [0, "2026-10-11T09:00:00+02:00"],
    ]);
    // Alarms given with the change replace the old ones, where the due date is then.
    patchTodo(res, { due: { ms: ms("2026-10-20T09:00:00+02:00") }, alarms: [{ minutesBefore: 60 }] }, TZ);
    expect(alarms()).toEqual([[60, "2026-10-20T08:00:00+02:00"]]);
    // A day without a time stands for nine in the morning.
    patchTodo(res, { due: { day: "2026-10-21" } }, TZ);
    expect(alarms()).toEqual([[60, "2026-10-21T08:00:00+02:00"]]);

    // An alarm another app stored relative to the due date follows it by itself, and stays relative.
    const foreign = readTodoResource(
      listRef,
      ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Nextcloud Tasks//EN", "BEGIN:VTODO", "UID:f@x", "SUMMARY:Water", "DTSTART;VALUE=DATE:20261010", "DUE;VALUE=DATE:20261010", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Water", "END:VALARM", "END:VTODO", "END:VCALENDAR"].join("\r\n"),
    );
    patchTodo(foreign, { due: { ms: ms("2026-10-17T09:00:00+02:00") } }, TZ);
    expect(line(foreign.calendar.toString(), "TRIGGER")).toBe("TRIGGER:-PT15M");
    expect(readTodo(foreign, TZ).alarms).toEqual([{ action: "DISPLAY", related: "start", minutesBefore: 15, at: null }]);
  });

  it("keeps a day without a time a DATE, and refuses a due date that is not after the start", () => {
    const ical = buildTodo({ title: "x", start: { day: "2026-12-01" }, due: { day: "2026-12-05" }, categories: ["home", "work, urgent"] }, "t@x", TZ).toString();
    expect(line(ical, "DTSTART")).toBe("DTSTART;VALUE=DATE:20261201");
    expect(line(ical, "DUE")).toBe("DUE;VALUE=DATE:20261205");
    expect(line(ical, "CATEGORIES")).toBe("CATEGORIES:home,work\\, urgent");
    expect(() => buildTodo({ title: "x", start: { ms: ms("2026-12-10T10:00:00+01:00") }, due: { ms: ms("2026-12-10T09:00:00+01:00") } }, "t@x", TZ)).toThrow(/due date must be after the start/);
    expect(() => buildTodo({ title: "x", start: { day: "2026-12-10" }, due: { day: "2026-12-10" } }, "t@x", TZ)).toThrow(/due date must be after the start/);
  });

  it("reads a reminder back, and updates it without losing what it does not mention", () => {
    const stored = buildTodo({ ...base, priority: 7, description: "Note", location: "Home", url: "https://example.com", categories: ["home"], alarms: [{ minutesBefore: 15 }] }, "t@x", TZ).toString();
    const res = readTodoResource(listRef, stored);
    expect(readTodo(res, TZ)).toMatchObject({
      uid: "t@x",
      listId: "tasks",
      title: "Podlać kwiaty",
      due: "2026-10-10T09:00:00+02:00",
      start: null,
      status: "needs-action",
      priority: 7,
      percent: 0,
      categories: ["home"],
      location: "Home",
      url: "https://example.com",
    });
    expect(readTodo(res, TZ).alarms).toEqual([{ action: "DISPLAY", related: "start", minutesBefore: 15, at: "2026-10-10T08:45:00+02:00" }]);

    const patch: ReminderPatch = { due: { ms: ms("2026-10-10T09:00:00+02:00") }, completed: true };
    patchTodo(res, patch, TZ);
    const updated = res.calendar.toString();
    expect(line(updated, "DUE")).toBe("DUE:20261010T070000Z");
    expect(line(updated, "STATUS")).toBe("STATUS:COMPLETED");
    expect(line(updated, "COMPLETED")).toMatch(/^COMPLETED:\d{8}T\d{6}Z$/);
    expect(readTodo(readTodoResource(listRef, updated), TZ)).toMatchObject({ status: "completed", percent: 100, description: "Note", priority: 7 });

    // Reopening keeps the progress unless another one is given; progress drives the status.
    patchTodo(res, { completed: false }, TZ);
    expect(readTodo(readTodoResource(listRef, res.calendar.toString()), TZ)).toMatchObject({ status: "needs-action", percent: 0, completedAt: null });
    patchTodo(res, { percent: 40 }, TZ);
    expect(readTodo(readTodoResource(listRef, res.calendar.toString()), TZ)).toMatchObject({ status: "in-process", percent: 40 });
    patchTodo(res, { percent: 100 }, TZ);
    expect(readTodo(readTodoResource(listRef, res.calendar.toString()), TZ)).toMatchObject({ status: "completed", percent: 100 });
  });
});
