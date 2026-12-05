import { describe, expect, it, test } from "vitest";
import { toCalDavUtc } from "../../src/server/domain/dates.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import { davError, NextcloudError } from "../../src/server/nextcloud/dav.js";
import { buildEvent } from "../../src/server/nextcloud/events.js";
import type { EventInput, ReminderInput } from "../../src/server/nextcloud/types.js";
import { makeFetch, type FakeCall, type Router } from "./harness.js";
const TZ = "Europe/Warsaw";
const ms = (iso: string) => Date.parse(iso);
const HOME = "/remote.php/dav/calendars/alice/";
const prop = (body: string, name: string) => body.split(/\r?\n/).find((l) => l.startsWith(name)) ?? null;
const sabre = (exception: string, message: string, extra = "") =>
  `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:cal="urn:ietf:params:xml:ns:caldav">\n  <s:exception>${exception}</s:exception>\n  <s:message>${message}</s:message>${extra}\n</d:error>\n`;

interface FakeCollection {
  id: string;
  title: string;
  components: "VEVENT" | "VTODO";
  color: string;
  readOnly: boolean;
}

/**
 * A stateful fake Nextcloud: calendars and objects change as the client changes them, the way
 * Sabre behaves (201 on a new object, 412 on one that exists, etags on every read).
 */
function nextcloud(extra: Router = () => undefined) {
  const collections: FakeCollection[] = [
    { id: "personal", title: "Personal", components: "VEVENT", color: "#00679e", readOnly: false },
    { id: "contact_birthdays", title: "Contact birthdays", components: "VEVENT", color: "#e9d859", readOnly: true },
    { id: "tasks", title: "Tasks", components: "VTODO", color: "#0082c9", readOnly: false },
  ];
  const objects = new Map<string, { etag: string; data: string }>();
  let etags = 0;
  /** A one-shot interception of the next request that matches: a change made behind the client's back. */
  let armed: { when: (call: FakeCall) => boolean; run: () => void; used: boolean } | null = null;
  const hook = (when: (call: FakeCall) => boolean, run: () => void) => {
    armed = { when, run, used: false };
    return { consumed: () => armed === null };
  };
  const ok = (body: string) => `<d:propstat><d:prop>${body}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
  const multistatus = (responses: string[]) => `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">${responses.join("")}</d:multistatus>`;

  const router: Router = (call) => {
    const custom = extra(call);
    if (custom) return custom;
    const hit = armed?.when(call) ? armed : null;
    if (hit) {
      armed = null;
      hit.run();
    }
    const path = call.path.split("?")[0];
    if (call.method === "PROPFIND" && path === "/remote.php/dav/") return { status: 207, text: multistatus([`<d:response><d:href>/remote.php/dav/</d:href>${ok("<d:current-user-principal><d:href>/remote.php/dav/principals/users/alice/</d:href></d:current-user-principal>")}</d:response>`]) };
    if (call.method === "PROPFIND" && path === "/remote.php/dav/principals/users/alice/") return { status: 207, text: multistatus([`<d:response><d:href>${path}</d:href>${ok("<cal:calendar-home-set><d:href>" + HOME + "</d:href></cal:calendar-home-set>")}</d:response>`]) };
    if (call.method === "PROPFIND" && path === HOME) {
      return {
        status: 207,
        text: multistatus(
          collections.map((c) => {
            const body =
              `<d:displayname>${c.title}</d:displayname><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>` +
              `<cal:supported-calendar-component-set><cal:comp name="${c.components}"/></cal:supported-calendar-component-set>` +
              `<d:current-user-privilege-set><d:privilege><d:${c.readOnly ? "read" : "write"}/></d:privilege></d:current-user-privilege-set>` +
              `<d:owner><d:href>/remote.php/dav/principals/users/alice/</d:href></d:owner><x1:calendar-color xmlns:x1="http://apple.com/ns/ical/">${c.color}</x1:calendar-color>`;
            return `<d:response><d:href>${HOME}${c.id}/</d:href>${ok(body)}</d:response>`;
          }),
        ),
      };
    }
    const match = /^\/remote\.php\/dav\/calendars\/alice\/([^/]+)(?:\/([^/]+))?\/?$/.exec(path);
    if (!match) return { status: 404, text: sabre("Sabre\\DAV\\Exception\\NotFound", "Not found") };
    const [, collectionId, name] = match;
    const collection = collections.find((c) => c.id === collectionId);

    if (call.method === "MKCALENDAR") {
      // Sabre keeps a collection that exists, however the request body looks.
      if (collection) return { status: 405, text: sabre("Sabre\\DAV\\Exception\\MethodNotAllowed", "The resource you tried to create already exists") };
      const title = /<D:displayname>([^<]*)<\/D:displayname>/.exec(call.body ?? "")?.[1] ?? collectionId;
      const components = /<C:comp name="(V\w+)"/.exec(call.body ?? "")?.[1] === "VTODO" ? "VTODO" : "VEVENT";
      collections.push({ id: collectionId, title, components, color: "#0082c9", readOnly: false });
      return { status: 201, text: "" };
    }
    if (!collection) return { status: 404, text: sabre("Sabre\\DAV\\Exception\\NotFound", `Calendar with id "${collectionId}" not found`) };
    if (call.method === "PROPPATCH") {
      const title = /<D:displayname>([^<]*)<\/D:displayname>/.exec(call.body ?? "")?.[1];
      const color = /<I:calendar-color>([^<]*)<\/I:calendar-color>/.exec(call.body ?? "")?.[1];
      if (title) collection.title = title;
      if (color) collection.color = color;
      const props = [title ? "<d:displayname/>" : "", color ? "<x1:calendar-color xmlns:x1=\"http://apple.com/ns/ical/\"/>" : ""].join("");
      return { status: 207, text: multistatus([`<d:response><d:href>${path}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`]) };
    }
    if (call.method === "DELETE" && !name) {
      collections.splice(collections.indexOf(collection), 1);
      return { status: 204, text: "" };
    }
    if (call.method === "REPORT") {
      const component = /<C:comp-filter name="(V(?:EVENT|TODO))"/.exec(call.body ?? "")?.[1];
      // Only an event calendar answers for VEVENT; a reminder list for VTODO. (Sabre checks the component set.)
      if (component && component !== collection.components) return { status: 207, text: multistatus([]) };
      return {
        status: 207,
        text: multistatus(
          [...objects]
            .filter(([href]) => href.startsWith(`${HOME}${collectionId}/`))
            .map(([href, o]) => `<d:response><d:href>${href}</d:href>${ok(`<d:getetag>"${o.etag}"</d:getetag><cal:calendar-data>${o.data.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</cal:calendar-data>`)}</d:response>`),
        ),
      };
    }
    const href = `${HOME}${collectionId}/${name ?? ""}`;
    const object = objects.get(href);
    if (call.method === "GET") {
      // An object that is not under its UID is not found at that address.
      if (!object) return { status: 404, text: sabre("Sabre\\DAV\\Exception\\NotFound", `File with name ${name} could not be located`) };
      return { status: 200, text: object.data, headers: { etag: `"${object.etag}"` } };
    }
    if (call.method === "PUT") {
      // A reminder cannot go into an event calendar.
      if (/^BEGIN:VTODO/m.test(call.body ?? "") && collection.components !== "VTODO") {
        return { status: 403, text: sabre("Sabre\\CalDAV\\Exception\\InvalidComponentType", "iCalendar objects must at least have a component of type VEVENT", "\n  <cal:supported-calendar-component/>") };
      }
      if (object && call.headers["if-none-match"] === "*") return { status: 412, text: sabre("Sabre\\DAV\\Exception\\PreconditionFailed", "An If-None-Match header was specified, but the ETag matched (or * was specified).") };
      if (object && call.headers["if-match"] && call.headers["if-match"] !== `"${object.etag}"`) return { status: 412, text: sabre("Sabre\\DAV\\Exception\\PreconditionFailed", "An If-Match header was specified, but none of the specified ETags matched.") };
      const etag = `e${++etags}`;
      objects.set(href, { etag, data: call.body! });
      return { status: object ? 204 : 201, text: "", headers: { etag: `"${etag}"` } };
    }
    if (call.method === "DELETE") {
      if (!object) return { status: 404, text: sabre("Sabre\\DAV\\Exception\\NotFound", "Object not found") };
      objects.delete(href);
      return { status: 204, text: "" };
    }
  };
  const { fetchImpl, calls } = makeFetch(router);
  const client = new NextcloudClient("http://cloud.test", "alice", "app-pass", { fetchImpl, retries: 0, timezone: TZ });
  return { client, calls, collections, objects, hook };
}

const dueInput: ReminderInput = { title: "Podlać kwiaty", due: { ms: ms("2026-10-10T09:00:00+02:00") } };
const put = (calls: { method: string; body?: string }[]) => calls.find((c) => c.method === "PUT")!;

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
    const updated = await client.updateReminder("tasks", "agent101-abc", { completed: true });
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
    nc.objects.set(`${HOME}personal/some-other-name.ics`, { etag: "1", data: buildEvent(input, "odd/uid", TZ).toString() });
    expect((await nc.client.getEvent("personal", "odd/uid")).uid).toBe("odd/uid");
    await expect(nc.client.getEvent("personal", "missing@x")).rejects.toMatchObject({ code: "not_found", message: expect.stringContaining("missing@x") });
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

  it("renames and recolors, deletes by its collection, and names the calendars there are", async () => {
    const { client, calls, collections } = nextcloud();
    const renamed = await client.updateCalendar("personal", { title: "Work", color: "#AA3300" });
    expect(calls.find((c) => c.method === "PROPPATCH")!.path).toBe(`${HOME}personal/`);
    expect(renamed).toMatchObject({ title: "Work", color: "#aa3300" });
    expect(collections.find((c) => c.id === "personal")!.title).toBe("Work");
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
