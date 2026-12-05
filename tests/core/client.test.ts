import { describe, expect, it, test } from "vitest";
import { toCalDavUtc } from "../../src/server/domain/dates.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import { davError, NextcloudError } from "../../src/server/nextcloud/dav.js";
import { buildEvent } from "../../src/server/nextcloud/events.js";
import type { EventInput, ReminderInput } from "../../src/server/nextcloud/types.js";
import { HOME, TZ, ms, nextcloud, prop, sabre } from "./fakenc.js";

const put = (calls: { method: string; body?: string }[]) => calls.find((c) => c.method === "PUT")!;

const dueInput: ReminderInput = { title: "Podlać kwiaty", due: { ms: ms("2026-10-10T09:00:00+02:00") } };

describe("reminders over CalDAV", () => {
  it("writes DUE in UTC with UTC stamps, as text/calendar, and only if the UID is new", async () => {
    const { client, calls } = nextcloud();
    const { reminder, created } = await client.createReminder("tasks", dueInput, "agent101-abc");
    expect(put(calls).path).toBe(`${HOME}tasks/agent101-abc.ics`);
    const body = put(calls).body!;
    expect(prop(body, "DUE")).toBe("DUE:20261010T070000Z");
    expect(body).not.toMatch(/\+\d{4}Z/);
    expect(prop(body, "DTSTAMP")).toMatch(/^DTSTAMP:\d{8}T\d{6}Z$/);
    expect(prop(body, "CREATED")).toMatch(/^CREATED:\d{8}T\d{6}Z$/);
    expect(prop(body, "UID")).toBe("UID:agent101-abc");
    expect(put(calls).headers["content-type"]).toBe("text/calendar; charset=utf-8");
    expect(put(calls).headers["if-none-match"]).toBe("*");
    expect(created).toBe(true);
    expect(reminder).toMatchObject({ uid: "agent101-abc", listId: "tasks", title: "Podlać kwiaty", due: "2026-10-10T09:00:00+02:00", start: null, status: "needs-action", priority: 0, percent: 0, alarms: [] });
  });

  it("turns a relative alarm into an absolute one before the due date", async () => {
    const { client, calls } = nextcloud();
    const { reminder } = await client.createReminder("tasks", { ...dueInput, alarms: [{ minutesBefore: 15 }] }, "agent101-abc");
    const body = put(calls).body!;
    expect(body).toContain("BEGIN:VALARM\r\nACTION:DISPLAY");
    expect(prop(body, "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261010T064500Z");
    expect(body).not.toContain("TRIGGER:-PT");
    expect(reminder.alarms).toEqual([{ action: "DISPLAY", related: "start", minutesBefore: 15, at: "2026-10-10T08:45:00+02:00" }]);
  });

  it("answers a retry with the same key with the reminder that exists, not a second one", async () => {
    const { client, calls, objects } = nextcloud();
    await client.createReminder("tasks", dueInput, "agent101-abc");
    // The first call went through; its answer was lost and the client asks again.
    const again = await client.createReminder("tasks", { ...dueInput, title: "changed in the meantime" }, "agent101-abc");
    expect(again.created).toBe(false);
    expect(again.reminder.title).toBe("Podlać kwiaty");
    expect(objects.size).toBe(1);
    const secondPut = calls.filter((c) => c.method === "PUT")[1];
    expect(secondPut.headers["if-none-match"]).toBe("*");
  });

  it("reports what Nextcloud refused, with the stable code and Nextcloud's own reason", async () => {
    const { client } = nextcloud((call) => (call.method === "PUT" ? { status: 415, text: sabre("Sabre\\DAV\\Exception\\UnsupportedMediaType", "Validation error in iCalendar: The supplied value (20261010T090000+0200Z) is not a correct DATE-TIME") } : undefined));
    await expect(client.createReminder("tasks", dueInput, "x")).rejects.toMatchObject({
      code: "invalid_ical",
      status: 415,
      detail: "Validation error in iCalendar: The supplied value (20261010T090000+0200Z) is not a correct DATE-TIME",
    });
  });

  it("does not send a due date that lies before the start", async () => {
    const { client, calls } = nextcloud();
    await expect(client.createReminder("tasks", { title: "x", start: { ms: ms("2026-12-10T10:00:00+01:00") }, due: { ms: ms("2026-12-10T09:00:00+01:00") } }, "x")).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("updates with the change it was told about, guarded by the version it read", async () => {
    const { client, calls } = nextcloud();
    await client.createReminder("tasks", { ...dueInput, alarms: [{ minutesBefore: 15 }] }, "agent101-abc");
    const readsBefore = calls.filter((c) => c.method === "GET").length;
    const updated = await client.updateReminder("tasks", "agent101-abc", { completed: true });
    // Reading it once to change it, and once to tell what it is now: no request twice.
    expect(calls.filter((c) => c.method === "GET").length - readsBefore).toBe(2);
    const body = calls.filter((c) => c.method === "PUT")[1];
    expect(body.headers["if-match"]).toBe('"e1"');
    expect(prop(body.body!, "STATUS")).toBe("STATUS:COMPLETED");
    expect(prop(body.body!, "COMPLETED")).toMatch(/^COMPLETED:\d{8}T\d{6}Z$/);
    expect(prop(body.body!, "SUMMARY")).toBe("SUMMARY:Podlać kwiaty");
    expect(prop(body.body!, "TRIGGER")).toBe("TRIGGER;VALUE=DATE-TIME:20261010T064500Z");
    expect(updated).toMatchObject({ status: "completed", percent: 100 });
  });

  it("reads the reminder lists only, whole", async () => {
    const { client, calls } = nextcloud();
    await client.createReminder("tasks", dueInput, "a");
    await client.createReminder("tasks", { title: "b", due: { day: "2026-12-05" } }, "b");
    const { reminders, notes } = await client.listReminders();
    expect(reminders.map((r) => `${r.title} ${r.due}`)).toEqual(["Podlać kwiaty 2026-10-10T09:00:00+02:00", "b 2026-12-05"]);
    expect(notes).toEqual([]);
    expect(calls.filter((c) => c.method === "REPORT").map((c) => c.path)).toEqual([`${HOME}tasks/`]);
    expect(calls.at(-1)!.body).toContain('<C:comp-filter name="VTODO"/>');
  });
});

describe("events over CalDAV", () => {
  const input: EventInput = { title: "Meeting", start: { ms: ms("2026-07-01T19:00:00+02:00") }, end: { ms: ms("2026-07-01T20:00:00+02:00") } };

  it("writes a start given with an offset at its local hour", async () => {
    const { client, calls } = nextcloud();
    const { event } = await client.createEvent("personal", input, "m@x");
    const body = put(calls).body!;
    expect(prop(body, "DTSTART")).toBe("DTSTART;TZID=Europe/Warsaw:20260701T190000");
    expect(body).not.toContain("20260701T170000");
    expect(prop(body, "DTEND")).toBe("DTEND;TZID=Europe/Warsaw:20260701T200000");
    expect(event).toMatchObject({ uid: "m@x", calendarId: "personal", start: "2026-07-01T19:00:00+02:00", end: "2026-07-01T20:00:00+02:00", allDay: false });
  });

  it("asks for a wider window than it needs and filters in the user's timezone", async () => {
    const { client, calls } = nextcloud();
    await client.createEvent("personal", { ...input, rrule: "FREQ=DAILY;COUNT=5" }, "s@x");
    const from = ms("2026-07-02T00:00:00+02:00");
    const to = ms("2026-07-04T00:00:00+02:00");
    const { occurrences } = await client.listEvents({ from, to }, ["personal"]);
    const report = calls.find((c) => c.method === "REPORT")!;
    // 26 hours more on both sides, because the server matches floating times in its own zone.
    expect(report.body).toContain(`<C:time-range start="${toCalDavUtc(from - 26 * 3_600_000)}" end="${toCalDavUtc(to + 26 * 3_600_000)}"/>`);
    expect(occurrences.map((o) => o.start)).toEqual(["2026-07-02T19:00:00+02:00", "2026-07-03T19:00:00+02:00"]);
    expect(occurrences[0]).toMatchObject({ uid: "s@x", calendarId: "personal", title: "Meeting", recurring: true, recurrenceId: "2026-07-02T19:00:00+02:00", exception: false });
  });

  it("finds an object that is not stored under its UID, and says so when there is none", async () => {
    const nc = nextcloud();
    nc.objects.set(`${HOME}personal/some-other-name.ics`, { etag: "1", data: buildEvent(input, "odd@uid", TZ).toString() });
    expect((await nc.client.getEvent("personal", "odd@uid")).uid).toBe("odd@uid");
    await expect(nc.client.getEvent("personal", "missing@x")).rejects.toMatchObject({ code: "not_found", message: expect.stringContaining("missing@x") });
  });

  it("finds the calendar of an object by its UID alone, and refuses one that is in several", async () => {
    const nc = nextcloud();
    const data = buildEvent(input, "find@me", TZ).toString();
    nc.objects.set(`${HOME}work/whatever.ics`, { etag: "1", data });
    expect(await nc.client.findCalendar("find@me", "VEVENT")).toBe("work");
    // Remembered: the second lookup does not search again.
    const before = nc.calls.length;
    expect(await nc.client.findCalendar("find@me", "VEVENT")).toBe("work");
    expect(nc.calls.length).toBe(before);
    // A client that remembers nothing searches every calendar that takes events.
    const other = nc.newClient();
    await expect(other.findCalendar("nobody@x", "VEVENT")).rejects.toMatchObject({ code: "not_found", message: expect.stringContaining("Personal (personal)") });
    nc.objects.set(`${HOME}personal/find@me.ics`, { etag: "2", data });
    await expect(other.findCalendar("find@me", "VEVENT")).rejects.toMatchObject({ code: "ambiguous_uid", message: expect.stringContaining("personal, work") });
  });

  it("gives one happening of a series by its recurrence_id, also when it was moved", async () => {
    const { client } = nextcloud();
    await client.createEvent("personal", { ...input, rrule: "FREQ=DAILY;COUNT=5" }, "s@x");
    const second = await client.getOccurrence("personal", "s@x", "2026-07-02T19:00:00+02:00");
    expect(second).toMatchObject({ title: "Meeting", start: "2026-07-02T19:00:00+02:00", recurring: true, exception: false });
    await client.updateEvent("personal", "s@x", { start: { ms: ms("2026-07-10T15:00:00+02:00") } }, "2026-07-02T19:00:00+02:00");
    const moved = await client.getOccurrence("personal", "s@x", "2026-07-02T19:00:00+02:00");
    expect(moved).toMatchObject({ start: "2026-07-10T15:00:00+02:00", end: "2026-07-10T16:00:00+02:00", exception: true, recurrenceId: "2026-07-02T19:00:00+02:00" });
    expect(await client.getOccurrence("personal", "s@x", "2026-07-20T19:00:00+02:00")).toBeNull();
  });

  it("moves one occurrence on its own, and deletes one by excluding it", async () => {
    const { client, calls } = nextcloud();
    await client.createEvent("personal", { ...input, rrule: "FREQ=DAILY;COUNT=5" }, "s@x");
    await client.updateEvent("personal", "s@x", { title: "Meeting (moved)" }, "2026-07-02T19:00:00+02:00");
    const body = calls.filter((c) => c.method === "PUT")[1].body!;
    expect(prop(body, "RECURRENCE-ID")).toBe("RECURRENCE-ID;TZID=Europe/Warsaw:20260702T190000");
    expect(calls.at(-1)!.method).toBe("GET");
    expect(await client.deleteEvent("personal", "s@x", "2026-07-03T19:00:00+02:00")).toBe("occurrence");
    const excluded = calls.filter((c) => c.method === "PUT")[2].body!;
    expect(prop(excluded, "EXDATE")).toBe("EXDATE;TZID=Europe/Warsaw:20260703T190000");
    expect(await client.deleteEvent("personal", "s@x")).toBe("series");
    expect(calls.find((c) => c.method === "DELETE")!.path).toBe(`${HOME}personal/${encodeURIComponent("s@x")}.ics`);
  });

  it("does not overwrite a change made in the meantime", async () => {
    // The event was read; someone else's save lands just before this account's PUT does.
    const nc = nextcloud();
    await nc.client.createEvent("personal", input, "m@x");
    const href = `${HOME}personal/${encodeURIComponent("m@x")}.ics`;
    const hook = nc.hook(
      (call) => call.method === "PUT",
      () => nc.objects.set(href, { etag: "theirs", data: buildEvent({ ...input, title: "Theirs" }, "m@x", TZ).toString() }),
    );
    await expect(nc.client.updateEvent("personal", "m@x", { title: "Ours" })).rejects.toMatchObject({ code: "precondition_failed" });
    expect(hook.consumed()).toBe(true);
    expect(nc.objects.get(href)!.etag).toBe("theirs");
    expect(nc.objects.get(href)!.data).toContain("SUMMARY:Theirs");
  });
});

describe("calendars and lists", () => {
  it("creates a list with the VTODO component set, named after its title", async () => {
    const { client, calls, collections } = nextcloud();
    const list = await client.createCalendar({ title: "Zdania do domu", kind: "reminders", color: "#FF5733" });
    const mk = calls.find((c) => c.method === "MKCALENDAR")!;
    expect(mk.path).toBe(`${HOME}zdania-do-domu/`);
    expect(mk.body).toContain('<C:comp name="VTODO"/>');
    expect(mk.body).toContain("<I:calendar-color>#ff5733</I:calendar-color>");
    expect(list).toMatchObject({ id: "zdania-do-domu", title: "Zdania do domu", components: ["VTODO"], writable: true });
    expect(collections.map((c) => c.id)).toContain("zdania-do-domu");
  });

  it("gives a new calendar another name than one that exists already", async () => {
    const { client } = nextcloud();
    const second = await client.createCalendar({ title: "Personal", kind: "events" });
    expect(second.id).toMatch(/^personal-[0-9a-f]{8}$/);
    expect(second.title).toBe("Personal");
  });

  it("gives it another name also when one in the trash holds it, which no listing shows", async () => {
    // Nextcloud answers 405 for a name a deleted calendar still has, and lists that calendar nowhere.
    const nc = nextcloud((call) => (call.method === "MKCALENDAR" && call.path === `${HOME}trips/` ? { status: 405, text: sabre("Sabre\\DAV\\Exception\\MethodNotAllowed", "The resource you tried to create already exists") } : undefined));
    const created = await nc.client.createCalendar({ title: "Trips", kind: "events" });
    expect(created.id).toMatch(/^trips-[0-9a-f]{8}$/);
    expect(nc.callsOf("MKCALENDAR").map((c) => c.path)).toEqual([`${HOME}trips/`, `${HOME}${created.id}/`]);
    // A name that is refused again and again is reported as what it is.
    const stubborn = nextcloud((call) => (call.method === "MKCALENDAR" ? { status: 405, text: sabre("Sabre\\DAV\\Exception\\MethodNotAllowed", "The resource you tried to create already exists") } : undefined));
    await expect(stubborn.client.createCalendar({ title: "Trips" })).rejects.toMatchObject({ code: "conflict", status: 405 });
    expect(stubborn.callsOf("MKCALENDAR")).toHaveLength(4);
  });

  it("renames and recolors, deletes by its collection, and names the calendars there are", async () => {
    const { client, calls, collections } = nextcloud();
    const renamed = await client.updateCalendar("personal", { title: "Home", color: "#AA3300" });
    expect(calls.find((c) => c.method === "PROPPATCH")!.path).toBe(`${HOME}personal/`);
    expect(renamed).toMatchObject({ title: "Home", color: "#aa3300" });
    expect(collections.find((c) => c.id === "personal")!.title).toBe("Home");
    await client.deleteCalendar("personal");
    expect(calls.find((c) => c.method === "DELETE")!.path).toBe(`${HOME}personal/`);
    expect(collections.some((c) => c.id === "personal")).toBe(false);
    await expect(client.deleteCalendar("personal")).rejects.toMatchObject({ code: "list_not_found", message: expect.stringContaining("Known:") });
  });

  it("refuses a calendar that cannot take the change before it asks Nextcloud", async () => {
    const { client, calls } = nextcloud();
    const writes = () => calls.filter((c) => ["PUT", "DELETE", "MKCALENDAR", "PROPPATCH"].includes(c.method));
    await expect(client.createEvent("contact_birthdays", { title: "x", start: { ms: ms("2026-07-01T19:00:00+02:00") } }, "x")).rejects.toMatchObject({ code: "list_read_only" });
    await expect(client.createReminder("personal", dueInput, "x")).rejects.toMatchObject({ code: "unsupported_list" });
    await expect(client.updateEvent("no-such-calendar", "x", { title: "y" })).rejects.toMatchObject({ code: "list_not_found", message: expect.stringContaining("Known:") });
    expect(writes()).toEqual([]);
  });
});

test("davError keeps Nextcloud's reason as its detail and tells the kinds of refusal apart", () => {
  expect(davError(415, sabre("X", "reason"))).toMatchObject({ code: "invalid_ical", status: 415, detail: "reason" });
  expect(davError(403, sabre("Sabre\\CalDAV\\Exception\\InvalidComponentType", "iCalendar objects must at least have a component of type VEVENT"))).toMatchObject({ code: "unsupported_list", status: 403 });
  expect(davError(403, sabre("X", "Calendar does not have write permission"))).toMatchObject({ code: "forbidden" });
  expect(new NextcloudError("m", "not_found", 404, "d")).toMatchObject({ code: "not_found", status: 404, detail: "d", name: "NextcloudError" });
});
