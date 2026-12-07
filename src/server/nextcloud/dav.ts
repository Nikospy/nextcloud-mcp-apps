/**
 * WebDAV/CalDAV plumbing shared by the client: errors with stable codes, a small XML layer and the
 * parsing of multistatus responses (PROPFIND, REPORT, PROPPATCH).
 */
import { DOMParser, type Document, type Element, type Node } from "@xmldom/xmldom";

/**
 * Stable error codes. Clients and the model can branch on these; the HTTP status is kept apart.
 * The codes of the previous server are kept (`invalid_ical`, `unsupported_list`, ...).
 */
export type NextcloudErrorCode =
  | "auth_failed"
  | "forbidden"
  | "unsupported_list"
  | "list_not_found"
  | "list_read_only"
  | "ambiguous_uid"
  | "not_found"
  | "conflict"
  | "duplicate_uid"
  | "precondition_failed"
  | "invalid_ical"
  | "locked"
  | "insufficient_storage"
  | "server_error"
  | "bad_request"
  | "timeout"
  | "connection_refused"
  | "unreachable"
  | "blocked_address"
  | "invalid_response"
  | "invalid_input"
  | "alarm_requires_due"
  | "rate_limited"
  | "calendar_limit"
  | "unknown_error"
  | `http_${number}`;

export class NextcloudError extends Error {
  constructor(
    message: string,
    readonly code: NextcloudErrorCode,
    /** HTTP status of the DAV response, when there was one. */
    readonly status?: number,
    /** What Nextcloud said about the problem (Sabre's <s:message>). */
    readonly detail: string | null = null,
  ) {
    super(message);
    this.name = "NextcloudError";
  }
}

const decodeEntities = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** Sabre's <s:message>: the only place Nextcloud says what is really wrong (e.g. a bad DATE-TIME at 415). */
export function davMessage(body: string): string | null {
  if (typeof body !== "string") return null;
  const m = /<(?:[\w-]+:)?message(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?message>/.exec(body);
  return m ? decodeEntities(m[1]).trim() : null;
}

/** The error for an HTTP status Nextcloud answered with. */
export function davError(status: number, body: string): NextcloudError {
  const detail = davMessage(body);
  const haystack = `${detail ?? ""} ${body}`;
  const error = (message: string, code: NextcloudErrorCode) => new NextcloudError(message, code, status, detail);
  switch (status) {
    case 400:
      return /already exists/i.test(haystack)
        ? error("Nextcloud says an item with this UID already exists.", "duplicate_uid")
        : error("Nextcloud refused the request as invalid.", "bad_request");
    case 401:
      return error("Nextcloud rejected the app password.", "auth_failed");
    case 403:
      if (/calendar limit reached/i.test(haystack)) {
        return error(
          "This account has as many calendars as Nextcloud allows (30 by default, those in the calendar trash included). Empty the calendar trash in the Calendar app, delete a calendar, or ask the administrator to raise the limit.",
          "calendar_limit",
        );
      }
      return /supported-calendar-component|InvalidComponentType|component of type/i.test(haystack)
        ? error("This calendar or list does not accept this kind of item: a calendar takes events, a reminder list takes reminders.", "unsupported_list")
        : error("Nextcloud refused: this account may not change that calendar or list, or it is shared read-only.", "forbidden");
    case 404:
      return error("Not found in Nextcloud: the calendar, list or item does not exist, or is not visible to this account.", "not_found");
    case 405:
      return error("Nextcloud does not allow this here: a calendar or list with that name probably already exists.", "conflict");
    case 409:
      return error("Conflict in Nextcloud: it already exists.", "conflict");
    case 412:
      return error("Precondition failed: the item already exists, or someone else changed it in the meantime.", "precondition_failed");
    case 415:
      return error("Nextcloud rejected the iCalendar data.", "invalid_ical");
    case 423:
      return error("The item is locked in Nextcloud; try again in a moment.", "locked");
    case 429:
      return /calendar/i.test(haystack)
        ? error("Nextcloud allows an account only so many new calendars in an hour (10 by default), and this account has made them. Try again in an hour, or use a calendar that exists.", "rate_limited")
        : error("Nextcloud is limiting the requests of this account or address for a while. Wait a moment, then try again.", "rate_limited");
    case 507:
      return error("Nextcloud has no space left.", "insufficient_storage");
  }
  if (status >= 500) return error(`Nextcloud server error (HTTP ${status}).`, "server_error");
  return error(`Nextcloud answered HTTP ${status} to the request.`, `http_${status}`);
}

/** The error for a request that never got an answer. */
export function networkError(err: unknown): NextcloudError {
  if (err instanceof NextcloudError) return err;
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; errors?: { code?: string }[] } };
  // fetch wraps the socket error: "fetch failed" with the cause on `.cause` (sometimes a list of causes).
  const code = e.code ?? e.cause?.code ?? e.cause?.errors?.find((x) => x.code)?.code;
  if (e.name === "TimeoutError" || e.name === "AbortError") return new NextcloudError("Nextcloud did not answer in time.", "timeout");
  if (e.name === "BlockedAddressError") return new NextcloudError(e.message ?? "The address points to a private network.", "blocked_address");
  if (/^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_SOCKET)$/.test(code ?? "")) {
    return new NextcloudError("Could not connect to Nextcloud.", "connection_refused");
  }
  if (/^(ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT)$/.test(code ?? "")) return new NextcloudError("Nextcloud is not reachable at that address.", "unreachable");
  return new NextcloudError(`Could not reach Nextcloud: ${e.message ?? String(err)}`, "unknown_error");
}

// ---------------------------------------------------------------- XML

const isElement = (n: Node): n is Element => n.nodeType === 1;

/** Root element of an XML document. A body that is not XML is reported as `invalid_response`. */
export function parseXml(text: string, what: string): Element {
  try {
    const doc = new DOMParser({
      onError: (level, message) => {
        if (level !== "warning") throw new Error(message);
      },
    }).parseFromString(text, "application/xml") as unknown as Document;
    const root = doc.documentElement;
    if (!root) throw new Error("no root element");
    return root;
  } catch (err) {
    throw new NextcloudError(`Nextcloud sent ${what} that could not be read as XML.`, "invalid_response", undefined, (err as Error).message);
  }
}

/** Direct child elements of `el`, optionally only those with this local name (namespace-agnostic). */
export function childElements(el: Element | undefined, localName?: string): Element[] {
  if (!el) return [];
  const out: Element[] = [];
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (isElement(n) && (!localName || n.localName === localName)) out.push(n);
  }
  return out;
}

/** First direct child element with this local name. */
export function child(el: Element | undefined, localName: string): Element | undefined {
  return childElements(el, localName)[0];
}

/** All descendants with this local name, at any depth. */
export function descendants(el: Element | undefined, localName: string): Element[] {
  if (!el) return [];
  const out: Element[] = [];
  for (const n of Array.from(el.getElementsByTagNameNS("*", localName) as unknown as Node[])) if (isElement(n)) out.push(n);
  return out;
}

/** Trimmed text of the first child element with this name, or undefined. */
export function childText(el: Element | undefined, localName: string): string | undefined {
  const t = child(el, localName)?.textContent;
  return t === undefined || t === null ? undefined : t.trim() || undefined;
}

export function attribute(el: Element, name: string): string | undefined {
  return el.getAttribute(name) || undefined;
}

// ---------------------------------------------------------------- multistatus

export interface DavPropStat {
  status: number;
  prop: Element;
}

/** One <d:response> of a multistatus: a resource with the properties the server could return for it. */
export interface DavResponse {
  href: string;
  /** Status of the response itself (set when the whole resource failed, e.g. 403). */
  status: number | null;
  propstats: DavPropStat[];
  /** Statuses of the propstats that failed (4xx, 5xx): what the server refused to return or change. */
  failedStatuses: number[];
  /** The first returned property element with this name, from a successful propstat only. */
  prop(localName: string): Element | undefined;
  text(localName: string): string | undefined;
}

function statusOf(text: string | null | undefined): number | null {
  const m = text && /(\d{3})/.exec(text);
  return m ? Number(m[1]) : null;
}

export function parseMultiStatus(xml: string): DavResponse[] {
  const root = parseXml(xml, "a multistatus response");
  if (root.localName !== "multistatus") {
    throw new NextcloudError("Nextcloud sent a response that is not a multistatus.", "invalid_response", undefined, `root element: ${root.localName}`);
  }
  const out: DavResponse[] = [];
  for (const response of childElements(root, "response")) {
    const propstats: DavPropStat[] = [];
    const failedStatuses: number[] = [];
    for (const ps of childElements(response, "propstat")) {
      const status = statusOf(childText(ps, "status"));
      const prop = child(ps, "prop");
      if (status === null) continue;
      if (status >= 200 && status < 300) {
        if (prop) propstats.push({ status, prop });
      } else if (status !== 404) failedStatuses.push(status);
    }
    const href = childText(response, "href") ?? "";
    // A resource-wide status inside <d:status> (not inside a propstat).
    let status: number | null = null;
    for (const s of childElements(response, "status")) status = statusOf(s.textContent) ?? status;
    // Properties are split over several propstats (200 OK and 404 Not Found); only successful ones count.
    const withProp = (name: string) => propstats.find((p) => Boolean(child(p.prop, name)))?.prop;
    out.push({
      href,
      status,
      propstats,
      failedStatuses,
      prop: (name) => child(withProp(name), name),
      text: (name) => childText(withProp(name), name),
    });
  }
  return out;
}

/** Last non-empty path segment of an href, decoded: the DAV name of a calendar or object. */
export function lastSegment(href: string): string {
  const path = (() => {
    try {
      return new URL(href, "http://x").pathname;
    } catch {
      return href;
    }
  })();
  const parts = path.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

/** Path of an href without a trailing slash. */
export function normalizeHref(href: string): string {
  let path = href;
  try {
    path = new URL(href, "http://x").pathname;
  } catch {
    // keep as is
  }
  return path.replace(/\/+$/, "");
}
