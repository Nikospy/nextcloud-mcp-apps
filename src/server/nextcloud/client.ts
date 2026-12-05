/**
 * CalDAV client for Nextcloud (its `remote.php/dav` endpoint), speaking to any Nextcloud with an
 * app password. Events and reminders are iCalendar objects in calendars; a reminder list is a
 * calendar that accepts VTODO.
 *
 * Things about CalDAV on Nextcloud that shape this module:
 *  - a PROPFIND answer splits the requested properties over several propstats (200 and 404), so only
 *    the successful ones may be read;
 *  - the calendar home also lists the scheduling inbox, outbox and trashbin, and deleted calendars
 *    still in the trash: only resources of type `calendar` are calendars;
 *  - Sabre validates iCalendar strictly and says what is wrong in <s:message> (kept as `detail`);
 *  - PUT with `If-None-Match: *` answers 412 when the UID exists, which makes creating idempotent;
 *  - recurring events are expanded here: the server returns the series, not the occurrences.
 */
import { randomBytes } from "node:crypto";
import { toCalDavUtc } from "../domain/dates.js";
import { logger } from "../logger.js";
import { VERSION } from "../version.js";
import {
  attribute,
  childElements,
  type DavResponse,
  davError,
  descendants,
  encodeSegment,
  lastSegment,
  networkError,
  NextcloudError,
  normalizeHref,
  parseMultiStatus,
} from "./dav.js";
import { buildEvent, ensureException, excludeOccurrence, expandEvent, findOccurrence, isRecurring, patchEvent, readEvent, readEventResource, type EventResource } from "./events.js";
import { buildTodo, patchTodo, readTodo, readTodoResource, type TodoResource } from "./todos.js";
import type { CalendarInput, CalendarComponent, EventInput, EventPatch, NcCalendar, NcEvent, NcOccurrence, NcReminder, ReminderInput, ReminderPatch } from "./types.js";

export interface NextcloudClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  /** The user's timezone: what floating times and whole days mean. Default: this machine's zone. */
  timezone?: string;
}

export type DavMethod = "GET" | "PUT" | "DELETE" | "PROPFIND" | "PROPPATCH" | "REPORT" | "MKCALENDAR";

export interface DavReply {
  status: number;
  text: string;
  etag: string | null;
}

interface DavOptions {
  body?: string;
  headers?: Record<string, string>;
  /** Statuses returned instead of thrown, for the caller to read (e.g. 412 on an idempotent PUT). */
  allowStatus?: number[];
  timeoutMs?: number;
}

const READ_METHODS = new Set<DavMethod>(["GET", "PROPFIND", "REPORT"]);
const CALENDAR_TTL_MS = 60_000;
const XML = "application/xml; charset=utf-8";
const ICAL = "text/calendar; charset=utf-8";
/** The server matches floating times in its own timezone: ask for this much more on both sides. */
const WIDEN_MS = 26 * 3_600_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const unquote = (etag: string | null | undefined): string | null => (etag ? etag.replace(/^"|"$/g, "") || null : null);
const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** A UID for an object we create: unique, and safe as a file name. */
export const newUid = () => `${randomBytes(10).toString("base64url")}@nextcloud-mcp-apps`;

/** The key of an occurrence from the time a tool named it by (a day, or ISO 8601 with its offset). */
export function occurrenceKeyOf(occurrence: string): string {
  const value = occurrence.trim();
  if (DAY.test(value)) return `date:${value}`;
  const ms = Date.parse(value);
  if (!Number.isNaN(ms)) return String(ms);
  throw new NextcloudError(`"${occurrence}" is not a time an occurrence can be named by. Use the recurrence_id of the occurrence.`, "invalid_input");
}

const PROPFIND_PRINCIPAL = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`;

const PROPFIND_HOME_SET = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:prop><cal:calendar-home-set/></d:prop></d:propfind>`;

const PROPFIND_CALENDARS = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:x1="http://apple.com/ns/ical/">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <cal:calendar-description/>
    <cal:supported-calendar-component-set/>
    <d:current-user-privilege-set/>
    <d:owner/>
    <x1:calendar-color/>
  </d:prop>
</d:propfind>`;

const delay = (attempt: number) => new Promise((r) => setTimeout(r, 300 * 2 ** attempt));

export class NextcloudClient {
  private cache = new Map<string, { value: unknown; expires: number }>();
  private principalHref: string | null = null;
  private homeHref: string | null = null;
  /** "calendarId/uid" → href, remembered from the listings that showed the object. */
  private hrefs = new Map<string, string>();
  /** "VEVENT/uid" → calendarId: where an object was seen, so that tools can name it by its UID alone. */
  private owners = new Map<string, string>();
  /** The user's timezone: what floating times and whole days mean. */
  readonly timezone: string;

  constructor(
    readonly baseUrl: string,
    private readonly user: string,
    private readonly appPassword: string,
    private readonly opts: NextcloudClientOptions = {},
  ) {
    this.timezone = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  }

  // ---------------------------------------------------------------- HTTP

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, "")}${path}`;
  }

  /** One DAV request. Network errors and 5xx on reads are retried; other error statuses throw NextcloudError. */
  async dav(method: DavMethod, path: string, options: DavOptions = {}): Promise<DavReply> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const url = this.url(path);
    const retries = READ_METHODS.has(method) ? (this.opts.retries ?? 2) : 0;
    const timeoutMs = options.timeoutMs ?? this.opts.timeoutMs ?? 30_000;
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      let text = "";
      let etag: string | null = null;
      const started = Date.now();
      try {
        const response = await fetchImpl(url, {
          method,
          headers: {
            Authorization: `Basic ${Buffer.from(`${this.user}:${this.appPassword}`).toString("base64")}`,
            "User-Agent": `nextcloud-mcp-apps/${VERSION}`,
            ...(options.body !== undefined && !options.headers?.["Content-Type"] ? { "Content-Type": XML } : {}),
            ...options.headers,
          },
          body: options.body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = response.status;
        etag = response.headers.get("etag");
        text = await response.text();
      } catch (err) {
        const error = networkError(err);
        if (attempt < retries && error.code !== "blocked_address") {
          await delay(attempt);
          continue;
        }
        // A request that took long is the first sign of a connection gone bad: say so.
        logger.debug("Nextcloud request failed", { method, path, ms: Date.now() - started, code: error.code, attempt });
        throw error;
      }
      const ms = Date.now() - started;
      logger.debug("Nextcloud request", { method, path, status, ms });
      if (ms > 2000) logger.warn("Nextcloud answered slowly", { method, path, status, ms });
      if (status >= 400 && !(options.allowStatus ?? []).includes(status)) {
        if (attempt < retries && status >= 502) {
          await delay(attempt);
          continue;
        }
        throw davError(status, text);
      }
      return { status, text, etag };
    }
  }

  /** PROPFIND on one resource. */
  private async propfind(path: string, depth: "0" | "1", body: string): Promise<DavResponse[]> {
    const reply = await this.dav("PROPFIND", path, { body, headers: { Depth: depth, "Content-Type": XML } });
    if (reply.status !== 207) throw new NextcloudError("Nextcloud did not answer the PROPFIND with a multistatus.", "invalid_response", reply.status);
    return parseMultiStatus(reply.text);
  }

  // ---------------------------------------------------------------- calendars

  /** The user's calendar home, found through the principal (RFC 5397), with Nextcloud's usual path as fallback. */
  private async calendarHome(): Promise<string> {
    if (this.homeHref) return this.homeHref;
    const fallback = `/remote.php/dav/calendars/${encodeSegment(this.user)}/`;
    try {
      const principal = (await this.propfind("/remote.php/dav/", "0", PROPFIND_PRINCIPAL))[0]?.text("current-user-principal");
      if (principal) {
        this.principalHref = normalizeHref(principal);
        const home = (await this.propfind(`${this.principalHref}/`, "0", PROPFIND_HOME_SET))[0]?.text("calendar-home-set");
        if (home) return (this.homeHref = `${normalizeHref(home)}/`);
      }
    } catch (err) {
      // A server without principal discovery still keeps its calendars under the usual path.
      if (!(err instanceof NextcloudError) || !["not_found", "forbidden", "invalid_response"].includes(err.code)) throw err;
    }
    return (this.homeHref = fallback);
  }

  /** The user's calendars and reminder lists. Cached for a minute; `force` reads them again. */
  async listCalendars(force = false): Promise<NcCalendar[]> {
    const hit = this.cache.get("calendars");
    if (hit && !force && hit.expires > Date.now()) return hit.value as NcCalendar[];
    const home = await this.calendarHome();
    const responses = await this.propfind(home, "1", PROPFIND_CALENDARS);
    const calendars = responses.filter(isCalendar).map((r) => toCalendar(r, this.principalHref));
    this.cache.set("calendars", { value: calendars, expires: Date.now() + CALENDAR_TTL_MS });
    return calendars;
  }

  /** Forgets the cached calendars, e.g. after creating or deleting one. */
  invalidateCalendars(): void {
    this.cache.delete("calendars");
  }

  private async collectionPath(calendarId: string): Promise<string> {
    return `${await this.calendarHome()}${encodeSegment(calendarId)}/`;
  }

  /** A calendar by id, or an error that names the ones there are. */
  async calendar(calendarId: string): Promise<NcCalendar> {
    const calendar = (await this.listCalendars()).find((c) => c.id === calendarId);
    if (!calendar) {
      const known = (await this.listCalendars()).map((c) => `${c.title} (${c.id})`).join(", ");
      throw new NextcloudError(`There is no calendar or list with the id "${calendarId}". Known: ${known || "none"}.`, "list_not_found");
    }
    return calendar;
  }

  /**
   * The calendar or list a change goes to. It is checked here, before anything is sent: a calendar
   * that takes the other kind of item, or one this account may only read, is refused at once.
   */
  private async writableCalendar(calendarId: string, component: "VEVENT" | "VTODO"): Promise<NcCalendar> {
    const calendar = await this.calendar(calendarId);
    if (!calendar.components.includes(component)) {
      throw new NextcloudError(
        component === "VTODO"
          ? `"${calendar.title}" is a calendar: it takes events, not reminders. Put reminders in a reminder list, or create one.`
          : `"${calendar.title}" is a reminder list: it takes reminders, not events. Put events in a calendar.`,
        "unsupported_list",
      );
    }
    if (!calendar.writable) throw new NextcloudError(`"${calendar.title}" is read-only for this account. Ask its owner for permission to change it, or use another calendar or list.`, "list_read_only");
    return calendar;
  }

  /** A calendar (for events) or a reminder list. Its id is a name made of its title that no other calendar holds. */
  async createCalendar(input: CalendarInput): Promise<NcCalendar> {
    const home = await this.calendarHome();
    const taken = new Set((await this.listCalendars()).map((c) => c.id));
    let base = input.id ?? slugify(input.title);
    if (!base) base = "calendar";
    let id = base;
    // A name that is taken gets a short suffix instead of a clash.
    if (taken.has(id)) id = `${base}-${randomBytes(4).toString("hex")}`;
    const component = input.kind === "reminders" ? "VTODO" : "VEVENT";
    const body = `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:I="http://apple.com/ns/ical/">
  <D:set><D:prop>
    <D:displayname>${escapeXml(input.title)}</D:displayname>
    <C:supported-calendar-component-set><C:comp name="${component}"/></C:supported-calendar-component-set>
    ${input.color ? `<I:calendar-color>${input.color.toLowerCase()}</I:calendar-color>` : ""}
  </D:prop></D:set>
</C:mkcalendar>`;
    // A calendar in the trash still holds its name although no listing shows it (Sabre answers 405):
    // the name gets a suffix, as often as it takes.
    let path = `${home}${encodeSegment(id)}/`;
    for (let attempt = 0; ; attempt++) {
      const reply = await this.dav("MKCALENDAR", path, { body, headers: { "Content-Type": XML }, allowStatus: [405] });
      if (reply.status !== 405) break;
      if (attempt >= 3) throw davError(405, reply.text);
      id = `${base}-${randomBytes(4).toString("hex")}`;
      path = `${home}${encodeSegment(id)}/`;
    }
    // Nextcloud answers 201 at once, but the collection can take a moment to show up in listings.
    for (let attempt = 0; ; attempt++) {
      const found = (await this.listCalendars(true)).find((c) => c.id === id);
      if (found) return found;
      if (attempt >= 4) throw new NextcloudError(`Nextcloud did not confirm the new ${input.kind === "reminders" ? "list" : "calendar"} "${input.title}".`, "invalid_response");
      await new Promise((r) => setTimeout(r, 300 * 1.5 ** attempt));
    }
  }

  /** Renames a calendar or list, or changes its color. */
  async updateCalendar(calendarId: string, patch: { title?: string; color?: string | null }): Promise<NcCalendar> {
    const path = await this.collectionPath(calendarId);
    const set = [
      patch.title !== undefined ? `<D:displayname>${escapeXml(patch.title)}</D:displayname>` : "",
      patch.color ? `<I:calendar-color>${patch.color.toLowerCase()}</I:calendar-color>` : "",
    ].join("");
    const remove = patch.color === null ? "<I:calendar-color/>" : "";
    const body = `<?xml version="1.0" encoding="utf-8"?>
<D:propertyupdate xmlns:D="DAV:" xmlns:I="http://apple.com/ns/ical/">
  ${set ? `<D:set><D:prop>${set}</D:prop></D:set>` : ""}${remove ? `<D:remove><D:prop>${remove}</D:prop></D:remove>` : ""}
</D:propertyupdate>`;
    const reply = await this.dav("PROPPATCH", path, { body, headers: { "Content-Type": XML } });
    if (reply.status !== 207) throw new NextcloudError("Nextcloud did not answer the PROPPATCH with a multistatus.", "invalid_response", reply.status);
    // Sabre answers each property with its own status; a refused one comes in a propstat with 4xx.
    const failed = parseMultiStatus(reply.text).flatMap((r) => r.failedStatuses)[0];
    if (failed) throw davError(failed, reply.text);
    this.invalidateCalendars();
    return this.calendar(calendarId);
  }

  /** Deletes a calendar or list with everything in it. Nextcloud keeps it in its trash for 30 days. */
  async deleteCalendar(calendarId: string): Promise<void> {
    const calendar = await this.calendar(calendarId);
    await this.dav("DELETE", calendar.href);
    this.invalidateCalendars();
    for (const key of [...this.hrefs.keys()]) if (key.startsWith(`${calendarId}/`)) this.hrefs.delete(key);
  }

  // ---------------------------------------------------------------- events

  /**
   * What happens in the window [from, to), repeating events expanded into single occurrences.
   * Every calendar that takes events, unless `calendarIds` names some. A calendar that cannot be
   * read is reported in `notes` instead of hiding the others.
   */
  async listEvents(window: { from: number; to: number }, calendarIds?: string[]): Promise<{ occurrences: NcOccurrence[]; notes: string[] }> {
    const calendars = (await this.listCalendars()).filter((c) => c.components.includes("VEVENT") && (!calendarIds?.length || calendarIds.includes(c.id)));
    const results = await Promise.allSettled(
      calendars.map(async (calendar) => ({ calendar, responses: await this.report(calendar.id, "VEVENT", { from: window.from - WIDEN_MS, to: window.to + WIDEN_MS }) })),
    );
    const notes: string[] = [];
    const occurrences: NcOccurrence[] = [];
    for (const result of results) {
      if (result.status === "rejected") {
        // A refused password or an unreachable server concerns every calendar: that is not one calendar's problem.
        const err = result.reason as NextcloudError;
        if (calendars.length === 1 || ["auth_failed", "unreachable", "timeout", "connection_refused", "forbidden"].includes(err.code)) throw err;
        notes.push(`A calendar could not be read: ${err.message}`);
        continue;
      }
      const { calendar, responses } = result.value;
      for (const r of responses) {
        const res = readEventResource({ calendarId: calendar.id, href: normalizeHref(r.href), etag: unquote(r.text("getetag")) }, r.text("calendar-data") ?? "");
        this.hrefs.set(`${calendar.id}/${res.uid}`, res.href);
        this.owners.set(`VEVENT/${res.uid}`, calendar.id);
        occurrences.push(...expandEvent(res, window, this.timezone));
      }
    }
    return { occurrences: occurrences.sort((a, b) => a.start.localeCompare(b.start)), notes };
  }

  /** The event (the series, for a repeating one). */
  async getEvent(calendarId: string, uid: string): Promise<NcEvent> {
    return readEvent(await this.loadEvent(calendarId, uid), this.timezone);
  }

  /** One happening of a repeating event, named by the recurrence_id a tool gives (null when the series has no such happening). */
  async getOccurrence(calendarId: string, uid: string, occurrence: string): Promise<NcOccurrence | null> {
    return findOccurrence(await this.loadEvent(calendarId, uid), occurrenceKeyOf(occurrence), this.timezone);
  }

  private async loadEvent(calendarId: string, uid: string): Promise<EventResource> {
    const { href, fetched } = await this.locate(calendarId, uid, "VEVENT");
    const reply = fetched ?? (await this.dav("GET", href));
    return readEventResource({ calendarId, href, etag: unquote(reply.etag) }, reply.text);
  }

  /**
   * Creates an event. `uid` makes it idempotent: creating the same UID again returns the event
   * that exists instead of a second one (`created` is then false).
   */
  async createEvent(calendarId: string, input: EventInput, uid = newUid()): Promise<{ event: NcEvent; created: boolean }> {
    await this.writableCalendar(calendarId, "VEVENT");
    const href = `${await this.collectionPath(calendarId)}${encodeSegment(uid)}.ics`;
    const reply = await this.dav("PUT", href, { body: buildEvent(input, uid, this.timezone).toString(), headers: { "Content-Type": ICAL, "If-None-Match": "*" }, allowStatus: [412] });
    if (reply.status !== 412) {
      this.hrefs.set(`${calendarId}/${uid}`, href);
      this.owners.set(`VEVENT/${uid}`, calendarId);
    }
    return { event: await this.getEvent(calendarId, uid), created: reply.status !== 412 };
  }

  /**
   * Changes an event. With `occurrence` (the recurrence_id of one happening of a repeating event)
   * only that occurrence changes; a time it does not have yet is made from the series for it.
   * Otherwise the whole series changes, and so do the occurrences changed on their own, as far
   * as text and alarms go.
   */
  async updateEvent(calendarId: string, uid: string, patch: EventPatch, occurrence?: string): Promise<NcEvent> {
    await this.writableCalendar(calendarId, "VEVENT");
    const res = await this.loadEvent(calendarId, uid);
    if (occurrence && isRecurring(res.master)) {
      patchEvent(ensureException(res, occurrenceKeyOf(occurrence), this.timezone), patch, this.timezone);
    } else {
      // A series that no longer repeats has no occurrences left to change on their own.
      const stops = patch.rrule !== undefined && !patch.rrule;
      const kept = stops ? [] : res.exceptions;
      if (stops) for (const ex of res.exceptions) res.calendar.removeSubcomponent(ex);
      patchEvent(res.master, patch, this.timezone);
      const shared: EventPatch = { title: patch.title, description: patch.description, location: patch.location, status: patch.status, alarms: patch.alarms };
      for (const ex of kept) patchEvent(ex, shared, this.timezone);
    }
    await this.put(res);
    return this.getEvent(calendarId, uid);
  }

  /** Deletes an event, a whole series, or (with `occurrence`) one happening of a series. */
  async deleteEvent(calendarId: string, uid: string, occurrence?: string): Promise<"event" | "series" | "occurrence"> {
    await this.writableCalendar(calendarId, "VEVENT");
    const res = await this.loadEvent(calendarId, uid);
    if (occurrence && isRecurring(res.master)) {
      excludeOccurrence(res, occurrenceKeyOf(occurrence), this.timezone);
      await this.put(res);
      return "occurrence";
    }
    await this.dav("DELETE", res.href);
    this.hrefs.delete(`${calendarId}/${uid}`);
    return isRecurring(res.master) ? "series" : "event";
  }

  /** Writes a changed calendar object back, refusing to overwrite a change made in the meantime. */
  private async put(res: EventResource | TodoResource): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": ICAL };
    if (res.etag) headers["If-Match"] = `"${res.etag}"`;
    await this.dav("PUT", res.href, { body: res.calendar.toString(), headers });
  }

  // ---------------------------------------------------------------- reminders

  /**
   * The reminders of every reminder list, unless `listIds` names some. Lists are small, so they
   * are read whole; filtering is done by the caller.
   */
  async listReminders(listIds?: string[]): Promise<{ reminders: NcReminder[]; notes: string[] }> {
    const lists = (await this.listCalendars()).filter((c) => c.components.includes("VTODO") && (!listIds?.length || listIds.includes(c.id)));
    const results = await Promise.allSettled(lists.map(async (list) => ({ list, responses: await this.report(list.id, "VTODO") })));
    const notes: string[] = [];
    const reminders: NcReminder[] = [];
    for (const result of results) {
      if (result.status === "rejected") {
        const err = result.reason as NextcloudError;
        if (lists.length === 1 || ["auth_failed", "unreachable", "timeout", "connection_refused", "forbidden"].includes(err.code)) throw err;
        notes.push(`A reminder list could not be read: ${err.message}`);
        continue;
      }
      const { list, responses } = result.value;
      for (const r of responses) {
        const res = readTodoResource({ calendarId: list.id, href: normalizeHref(r.href), etag: unquote(r.text("getetag")) }, r.text("calendar-data") ?? "");
        this.hrefs.set(`${list.id}/${res.uid}`, res.href);
        this.owners.set(`VTODO/${res.uid}`, list.id);
        reminders.push(readTodo(res, this.timezone));
      }
    }
    return { reminders, notes };
  }

  /** One reminder. */
  async getReminder(listId: string, uid: string): Promise<NcReminder> {
    return readTodo(await this.loadTodo(listId, uid), this.timezone);
  }

  private async loadTodo(listId: string, uid: string): Promise<TodoResource> {
    const { href, fetched } = await this.locate(listId, uid, "VTODO");
    const reply = fetched ?? (await this.dav("GET", href));
    return readTodoResource({ calendarId: listId, href, etag: unquote(reply.etag) }, reply.text);
  }

  /**
   * Adds a reminder to a list. `uid` makes it idempotent: adding the same UID again returns the
   * reminder that exists instead of a second one (`created` is then false).
   */
  async createReminder(listId: string, input: ReminderInput, uid = newUid()): Promise<{ reminder: NcReminder; created: boolean }> {
    await this.writableCalendar(listId, "VTODO");
    const href = `${await this.collectionPath(listId)}${encodeSegment(uid)}.ics`;
    const reply = await this.dav("PUT", href, { body: buildTodo(input, uid, this.timezone).toString(), headers: { "Content-Type": ICAL, "If-None-Match": "*" }, allowStatus: [412] });
    if (reply.status !== 412) {
      this.hrefs.set(`${listId}/${uid}`, href);
      this.owners.set(`VTODO/${uid}`, listId);
    }
    return { reminder: await this.getReminder(listId, uid), created: reply.status !== 412 };
  }

  /** Changes a reminder. Fields not in the patch stay as they are. */
  async updateReminder(listId: string, uid: string, patch: ReminderPatch): Promise<NcReminder> {
    await this.writableCalendar(listId, "VTODO");
    const res = await this.loadTodo(listId, uid);
    patchTodo(res, patch, this.timezone);
    await this.put(res);
    return this.getReminder(listId, uid);
  }

  /** Deletes a reminder for good. To finish one, change it to completed instead. */
  async deleteReminder(listId: string, uid: string): Promise<void> {
    await this.writableCalendar(listId, "VTODO");
    const res = await this.loadTodo(listId, uid);
    await this.dav("DELETE", res.href);
    this.hrefs.delete(`${listId}/${uid}`);
  }

  // ---------------------------------------------------------------- finding objects

  /**
   * The calendar or list an object with this UID is in. `hint` is a calendar the caller names;
   * without one, the calendar the object was seen in is used, and failing that every calendar that
   * takes this kind of item is searched. An object that lies in several is an error naming them.
   */
  async findCalendar(uid: string, component: "VEVENT" | "VTODO", hint?: string | null): Promise<string> {
    if (hint) return hint;
    const key = `${component}/${uid}`;
    const remembered = this.owners.get(key);
    if (remembered) return remembered;
    const kind = component === "VEVENT" ? "event" : "reminder";
    const home = component === "VEVENT" ? "calendar" : "list";
    const candidates = (await this.listCalendars()).filter((c) => c.components.includes(component));
    const found: string[] = [];
    await Promise.all(
      candidates.map(async (calendar) => {
        try {
          if ((await this.report(calendar.id, component)).some((r) => this.uidOf(r.text("calendar-data") ?? "") === uid)) found.push(calendar.id);
        } catch (err) {
          // One calendar that cannot be read must not hide the object; an account that is not let in concerns all of them.
          if (!(err instanceof NextcloudError) || ["auth_failed", "unreachable", "timeout", "connection_refused"].includes(err.code)) throw err;
        }
      }),
    );
    if (found.length === 1) {
      this.owners.set(key, found[0]);
      return found[0];
    }
    if (found.length > 1) {
      throw new NextcloudError(`The UID "${uid}" is in more than one ${home}: ${found.join(", ")}. Say which one with the calendar parameter.`, "ambiguous_uid");
    }
    const known = candidates.map((c) => `${c.title} (${c.id})`).join(", ");
    throw new NextcloudError(`There is no ${kind} with the UID "${uid}" in any ${home} this account can read. Known: ${known || "none"}.`, "not_found");
  }

  /** REPORT calendar-data of one calendar: all objects, or those of one component type in a time window. */
  private async report(calendarId: string, component: "VEVENT" | "VTODO", range?: { from: number; to: number }): Promise<DavResponse[]> {
    const filter = component === "VEVENT" && range ? `<C:comp-filter name="VEVENT"><C:time-range start="${toCalDavUtc(range.from)}" end="${toCalDavUtc(range.to)}"/></C:comp-filter>` : `<C:comp-filter name="${component}"/>`;
    const body = `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR">${filter}</C:comp-filter></C:filter>
</C:calendar-query>`;
    const reply = await this.dav("REPORT", await this.collectionPath(calendarId), { body, headers: { Depth: "1", "Content-Type": XML } });
    if (reply.status !== 207) throw new NextcloudError("Nextcloud did not answer the REPORT with a multistatus.", "invalid_response", reply.status);
    return parseMultiStatus(reply.text);
  }

  /**
   * Where an object lives: as remembered, else under its UID, else wherever another client put it.
   * `fetched` is the object itself when finding it meant reading it (the usual case).
   */
  private async locate(calendarId: string, uid: string, component: "VEVENT" | "VTODO"): Promise<{ href: string; fetched: DavReply | null }> {
    const key = `${calendarId}/${uid}`;
    const guess = `${await this.collectionPath(calendarId)}${encodeSegment(uid)}.ics`;
    const href = this.hrefs.get(key) ?? guess;
    const probe = await this.dav("GET", href, { allowStatus: [404] });
    if (probe.status === 200 && this.uidOf(probe.text) === uid) {
      this.hrefs.set(key, href);
      this.owners.set(`${component}/${uid}`, calendarId);
      return { href, fetched: probe };
    }
    const listed = (await this.report(calendarId, component)).find((r) => this.uidOf(r.text("calendar-data") ?? "") === uid);
    if (!listed) throw new NextcloudError(`There is no ${component === "VEVENT" ? "event" : "reminder"} with the UID "${uid}" in this ${component === "VEVENT" ? "calendar" : "list"}.`, "not_found");
    const found = normalizeHref(listed.href);
    this.hrefs.set(key, found);
    this.owners.set(`${component}/${uid}`, calendarId);
    return { href: found, fetched: null };
  }

  private uidOf(data: string): string | null {
    const m = /(?:^|\r?\n)UID:[ \t]*(\S+)/i.exec(data);
    return m ? m[1] : null;
  }
}

/** A DAV name for a new calendar or list made of its title: small letters, digits and dashes. */
function slugify(title: string): string {
  const ascii = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return /^[a-z0-9]/.test(ascii) ? ascii : "";
}

function isCalendar(r: DavResponse): boolean {
  const types = childElements(r.prop("resourcetype")).map((e) => e.localName);
  return types.includes("calendar") && !types.includes("deleted-calendar");
}

function ownedByPrincipal(owner: string, principal: string | null): boolean {
  return !principal || normalizeHref(owner) === normalizeHref(principal);
}

function colorOf(value: string | undefined): string | null {
  const hex = (value ?? "").replace(/^#/, "").toLowerCase();
  return /^[0-9a-f]{6}([0-9a-f]{2})?$/.test(hex) ? `#${hex.slice(0, 6)}` : null;
}

function toCalendar(r: DavResponse, principal: string | null): NcCalendar {
  const declared = childElements(r.prop("supported-calendar-component-set"), "comp")
    .map((c) => attribute(c, "name")?.toUpperCase())
    .filter((c): c is string => Boolean(c));
  // Without a declared set a calendar accepts every component type (RFC 4791 §5.2.3).
  const components = (declared.length ? declared : ["VEVENT", "VTODO"]) as CalendarComponent[];
  const privileges = new Set(
      descendants(r.prop("current-user-privilege-set"), "privilege").flatMap((p) => childElements(p).map((e) => e.localName ?? "")),
    );
  const owner = r.text("owner");
  const id = lastSegment(r.href);
  return {
    id,
    title: r.text("displayname") ?? id,
    description: r.text("calendar-description") ?? null,
    color: colorOf(r.text("calendar-color")),
    components,
    writable: !privileges.size || [...privileges].some((p) => ["all", "write", "write-content", "bind"].includes(p)),
    owned: owner ? ownedByPrincipal(owner, principal) : true,
    href: normalizeHref(r.href) + "/",
  };
}
