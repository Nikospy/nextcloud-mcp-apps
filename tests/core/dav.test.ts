import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import { davError, davMessage, lastSegment, networkError, NextcloudError, parseMultiStatus, parseXml } from "../../src/server/nextcloud/dav.js";
import { makeFetch } from "./harness.js";

/** Responses recorded from Nextcloud 35 (a fresh instance with user "demo"). */
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const sabre = (exception: string, message: string, extra = "") =>
  `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:cal="urn:ietf:params:xml:ns:caldav">\n  <s:exception>${exception}</s:exception>\n  <s:message>${message}</s:message>${extra}\n</d:error>\n`;

describe("davError", () => {
  it("maps the answers Nextcloud gives to stable codes, keeping what Sabre said", () => {
    const cases: [number, string, string, string | null][] = [
      [415, sabre("Sabre\\DAV\\Exception\\UnsupportedMediaType", "Validation error in iCalendar: The supplied value (20261010T090000+0200Z) is not a correct DATE-TIME"), "invalid_ical", "Validation error in iCalendar: The supplied value (20261010T090000+0200Z) is not a correct DATE-TIME"],
      [
        403,
        sabre("Sabre\\CalDAV\\Exception\\InvalidComponentType", "iCalendar objects must at least have a component of type VEVENT", "\n  <cal:supported-calendar-component/>"),
        "unsupported_list",
        "iCalendar objects must at least have a component of type VEVENT",
      ],
      [403, sabre("Sabre\\DAV\\Exception\\Forbidden", "Permission denied"), "forbidden", "Permission denied"],
      [412, sabre("Sabre\\DAV\\Exception\\PreconditionFailed", "An If-None-Match header was specified, but the ETag matched (or * was specified).", "\n  <s:header>If-None-Match</s:header>"), "precondition_failed", "An If-None-Match header was specified, but the ETag matched (or * was specified)."],
      [401, "", "auth_failed", null],
      [404, sabre("Sabre\\DAV\\Exception\\NotFound", "File with name x.ics could not be located"), "not_found", "File with name x.ics could not be located"],
      [400, sabre("Sabre\\DAV\\Exception\\BadRequest", "CalDAV object with UID already exists in this calendar collection"), "duplicate_uid", "CalDAV object with UID already exists in this calendar collection"],
      [400, sabre("Sabre\\DAV\\Exception\\BadRequest", "Something else"), "bad_request", "Something else"],
      [405, "", "conflict", null],
      [409, "", "conflict", null],
      [423, "", "locked", null],
      [415, sabre("Sabre\\DAV\\Exception\\UnsupportedMediaType", "Validation error in iCalendar: DUE must occur after DTSTART"), "invalid_ical", "Validation error in iCalendar: DUE must occur after DTSTART"],
      [507, "", "insufficient_storage", null],
      [503, "<html>maintenance</html>", "server_error", null],
      // Nextcloud 35 limits calendar making: 10 new calendars an hour for an account, 30 in all.
      [429, sabre("OCA\\DAV\\Connector\\Sabre\\Exception\\TooManyRequests", "Too many calendars created"), "rate_limited", "Too many calendars created"],
      [403, sabre("Sabre\\DAV\\Exception\\Forbidden", "Calendar limit reached"), "calendar_limit", "Calendar limit reached"],
      [418, "", "http_418", null],
    ];
    for (const [status, body, code, detail] of cases) {
      const err = davError(status, body);
      expect(err, `${status} ${code}`).toBeInstanceOf(NextcloudError);
      expect(err.code, `${status}`).toBe(code);
      expect(err.status).toBe(status);
      expect(err.detail, `${status} detail`).toBe(detail);
    }
  });

  it("decodes entities in Sabre's message and ignores an empty one", () => {
    expect(davMessage(sabre("X", "A &amp; B &lt;tag&gt;"))).toBe("A & B <tag>");
    expect(davMessage(sabre("X", "x").replace(/<s:message>x<\/s:message>/, "<s:message/>"))).toBeNull();
    expect(davMessage("not xml")).toBeNull();
    expect(davMessage(undefined as unknown as string)).toBeNull();
  });

  it("writes messages a model can act on", () => {
    expect(davError(401, "").message).toBe("Nextcloud rejected the app password.");
    expect(davError(415, "").message).toMatch(/rejected the iCalendar data/);
    expect(davError(429, sabre("OCA\\DAV\\Connector\\Sabre\\Exception\\TooManyRequests", "Too many calendars created")).message).toBe(
      "Nextcloud allows an account only so many new calendars in an hour (10 by default), and this account has made them. Try again in an hour, or use a calendar that exists.",
    );
    expect(davError(403, sabre("Sabre\\DAV\\Exception\\Forbidden", "Calendar limit reached")).message).toBe(
      "This account has as many calendars as Nextcloud allows (30 by default, those in the calendar trash included). Empty the calendar trash in the Calendar app, delete a calendar, or ask the administrator to raise the limit.",
    );
    expect(davError(429, "").code).toBe("rate_limited");
  });
});

describe("networkError", () => {
  it("tells a timeout, a refused connection, an unknown host and a blocked address apart", () => {
    expect(networkError(Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" })).code).toBe("timeout");
    expect(networkError(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }))).toMatchObject({ code: "connection_refused" });
    expect(networkError(new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) }))).toMatchObject({ code: "unreachable" });
    // Happy Eyeballs: one refused attempt per address family.
    const refused = new TypeError("fetch failed", { cause: Object.assign(new AggregateError([Object.assign(new Error("x"), { code: "ECONNREFUSED" })]), { code: "ECONNREFUSED" }) });
    expect(networkError(refused).code).toBe("connection_refused");
    const blocked = Object.assign(new Error("private"), { name: "BlockedAddressError" });
    expect(networkError(blocked).code).toBe("blocked_address");
    expect(networkError(new Error("boom")).code).toBe("unknown_error");
    const already = davError(404, "");
    expect(networkError(already)).toBe(already);
  });
});

describe("parseMultiStatus", () => {
  const responses = parseMultiStatus(fixture("calendars.propfind.xml"));

  it("reads every response and only the properties the server could return", () => {
    expect(responses.map((r) => lastSegment(r.href))).toEqual(["demo", "personal", "contact_birthdays", "reminders-check", "inbox", "outbox", "trashbin"]);
    const personal = responses[1];
    expect(personal.text("displayname")).toBe("Personal");
    expect(personal.text("calendar-color")).toBe("#00679e");
    // Asked for, but answered with 404 in a second propstat: must not show up.
    expect(personal.prop("calendar-description")).toBeUndefined();
    expect(personal.text("calendar-description")).toBeUndefined();
    expect(personal.propstats.map((p) => p.status)).toEqual([200]);
  });

  it("refuses a body that is not XML or not a multistatus", () => {
    expect(() => parseMultiStatus("<html>502 Bad Gateway</html>")).toThrow(NextcloudError);
    expect(() => parseMultiStatus("<d:error xmlns:d=\"DAV:\"><x/></d:error>")).toThrow(/not a multistatus/);
    expect(() => parseMultiStatus("<a><b></a>")).toThrow(/could not be read as XML/);
    expect(parseXml("<a><b/></a>", "x").localName).toBe("a");
  });
});

describe("NextcloudClient", () => {
  function nextcloud() {
    return makeFetch((call) => {
      if (call.method !== "PROPFIND") return;
      if (call.path === "/remote.php/dav/") return { status: 207, text: fixture("principal.xml") };
      if (call.path === "/remote.php/dav/principals/users/demo/") return { status: 207, text: fixture("principal-home-set.xml") };
      if (call.path === "/remote.php/dav/calendars/demo/") return { status: 207, text: fixture("calendars.propfind.xml") };
    });
  }
  const clientOf = (fetchImpl: typeof fetch) => new NextcloudClient("http://cloud.test", "alice", "app-pass", { fetchImpl, retries: 0 });

  it("finds the calendar home through the principal and lists only real calendars", async () => {
    const { fetchImpl, calls } = nextcloud();
    const calendars = await clientOf(fetchImpl).listCalendars();
    expect(calls.map((c) => `${c.method} ${c.path} Depth=${c.headers.depth}`)).toEqual([
      "PROPFIND /remote.php/dav/ Depth=0",
      "PROPFIND /remote.php/dav/principals/users/demo/ Depth=0",
      "PROPFIND /remote.php/dav/calendars/demo/ Depth=1",
    ]);
    expect(calls[0].headers.authorization).toBe(`Basic ${Buffer.from("alice:app-pass").toString("base64")}`);
    expect(calls[2].body).toContain("calendar-color");
    // No inbox, outbox or trashbin; the list that is in the trash stays hidden.
    expect(calendars.map((c) => c.id)).toEqual(["personal", "contact_birthdays"]);
    expect(calendars[0]).toEqual({
      id: "personal",
      title: "Personal",
      description: null,
      color: "#00679e",
      components: ["VEVENT"],
      writable: true,
      owned: true,
      href: "/remote.php/dav/calendars/demo/personal/",
    });
    // A calendar shared only for reading (here: the system's birthday calendar).
    expect(calendars[1]).toMatchObject({ id: "contact_birthdays", writable: false, components: ["VEVENT"] });
  });

  it("caches the calendars for a minute and the calendar home for good", async () => {
    const { fetchImpl, calls } = nextcloud();
    const client = clientOf(fetchImpl);
    await client.listCalendars();
    await client.listCalendars();
    expect(calls).toHaveLength(3);
    // Forced: the home is already known, so only the calendars are read again.
    await client.listCalendars(true);
    expect(calls).toHaveLength(4);
    expect(calls[3].path).toBe("/remote.php/dav/calendars/demo/");
    client.invalidateCalendars();
    await client.listCalendars();
    expect(calls).toHaveLength(5);
  });

  it("falls back to the usual calendar path when the server has no principal discovery", async () => {
    const { fetchImpl, calls } = makeFetch((call) => {
      if (call.path === "/remote.php/dav/") return { status: 404, text: sabre("Sabre\\DAV\\Exception\\NotFound", "Principal with name alice not found") };
      if (call.path === "/remote.php/dav/calendars/alice/") return { status: 207, text: fixture("calendars.propfind.xml").replace(/\/calendars\/demo\//g, "/calendars/alice/") };
    });
    const calendars = await clientOf(fetchImpl).listCalendars();
    expect(calls.map((c) => c.path)).toEqual(["/remote.php/dav/", "/remote.php/dav/calendars/alice/"]);
    expect(calendars[0].href).toBe("/remote.php/dav/calendars/alice/personal/");
  });

  it("does not hide a rejected app password behind the fallback", async () => {
    const { fetchImpl } = makeFetch(() => ({ status: 401, text: sabre("Sabre\\DAV\\Exception\\NotAuthenticated", "No public access to this resource., No 'Authorization: Basic' header found. Otherwise the login credentials were invalid.") }));
    await expect(clientOf(fetchImpl).listCalendars()).rejects.toMatchObject({ code: "auth_failed", status: 401 });
  });

  it("retries reads on a server error, but never a write", async () => {
    const { fetchImpl, calls } = makeFetch((call) => (call.method === "GET" ? { status: 503, text: "busy" } : { status: 503, text: "busy" }));
    const client = new NextcloudClient("http://cloud.test", "alice", "app-pass", { fetchImpl, retries: 2, timeoutMs: 2000 });
    await expect(client.dav("GET", "/remote.php/dav/x/")).rejects.toMatchObject({ code: "server_error", status: 503 });
    expect(calls).toHaveLength(3);
    await expect(client.dav("PUT", "/remote.php/dav/x/a.ics", { body: "BEGIN:VCALENDAR" })).rejects.toMatchObject({ code: "server_error" });
    expect(calls).toHaveLength(4);
    expect(calls[3].headers["content-type"]).toBe("application/xml; charset=utf-8");
  });

  it("returns statuses the caller wants to read and reports network trouble", async () => {
    const { fetchImpl } = makeFetch(() => ({ status: 412, text: sabre("Sabre\\DAV\\Exception\\PreconditionFailed", "Precondition failed") }));
    const client = clientOf(fetchImpl);
    expect((await client.dav("PUT", "/remote.php/dav/calendars/alice/personal/a.ics", { body: "x", allowStatus: [412] })).status).toBe(412);
    await expect(client.dav("PUT", "/remote.php/dav/calendars/alice/personal/a.ics", { body: "x" })).rejects.toMatchObject({ code: "precondition_failed", status: 412 });

    const { fetchImpl: dead } = makeFetch(() => ({ error: new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }) }));
    await expect(clientOf(dead).listCalendars()).rejects.toMatchObject({ code: "connection_refused" });
  });
});

describe("lastSegment", () => {
  it("decodes the DAV name of a resource", () => {
    expect(lastSegment("/remote.php/dav/calendars/alice/Work%20stuff/")).toBe("Work stuff");
    expect(lastSegment("https://cloud.example.com/remote.php/dav/calendars/alice/abc.ics")).toBe("abc.ics");
    expect(lastSegment("/bad/%zz/")).toBe("%zz");
  });
});
