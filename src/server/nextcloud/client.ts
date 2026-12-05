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
import { VERSION } from "../version.js";
import {
  attribute,
  child,
  childElements,
  childText,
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
import type { CalendarComponent, NcCalendar } from "./types.js";

export interface NextcloudClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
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

  constructor(
    readonly baseUrl: string,
    private readonly user: string,
    private readonly appPassword: string,
    private readonly opts: NextcloudClientOptions = {},
  ) {}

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
        throw error;
      }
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
