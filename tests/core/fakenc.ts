/**
 * A stateful fake Nextcloud behind the client's injectable fetch: calendars and objects change as
 * the client changes them, the way Sabre behaves (201 on a new object, 412 on one that exists,
 * an etag on every read). Shared by the client tests and the tool tests.
 */
import type { Config } from "../../src/server/config.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import { captureTools, makeFetch, testConfig, type FakeCall, type Reply, type Router, type ToolAnswer } from "./harness.js";

export const TZ = "Europe/Warsaw";
export const HOME = "/remote.php/dav/calendars/alice/";
export const ms = (iso: string) => Date.parse(iso);

/** The first line of an iCalendar body that starts with this property name. */
export const prop = (body: string, name: string) => body.split(/\r?\n/).find((l) => l.startsWith(name)) ?? null;

/** A Sabre error body: the exception, and the message Nextcloud really fails on. */
export const sabre = (exception: string, message: string, extra = "") =>
  `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:cal="urn:ietf:params:xml:ns:caldav">\n  <s:exception>${exception}</s:exception>\n  <s:message>${message}</s:message>${extra}\n</d:error>\n`;

export interface FakeCollection {
  id: string;
  title: string;
  components: "VEVENT" | "VTODO";
  color: string;
  readOnly: boolean;
}

export const DEFAULT_COLLECTIONS: FakeCollection[] = [
  { id: "personal", title: "Personal", components: "VEVENT", color: "#00679e", readOnly: false },
  { id: "work", title: "Work", components: "VEVENT", color: "#aa3300", readOnly: false },
  { id: "contact_birthdays", title: "Contact birthdays", components: "VEVENT", color: "#e9d859", readOnly: true },
  { id: "tasks", title: "Tasks", components: "VTODO", color: "#0082c9", readOnly: false },
];

export interface FakeNextcloud {
  client: NextcloudClient;
  config: Config;
  calls: FakeCall[];
  collections: FakeCollection[];
  /** Calendar objects by href: `{ etag, data }`. */
  objects: Map<string, { etag: string; data: string }>;
  /** Intercepts the next request that matches, runs `run`, and then handles the request as usual. */
  hook: (when: (call: FakeCall) => boolean, run: () => void) => { consumed: () => boolean };
  callsOf: (method: string) => FakeCall[];
  /** Answers one request of the fake, for serving it over HTTP or composing it into a larger stand-in. */
  router: Router;
  /** The core tools against this fake: `call(name, args)` the way the SDK would. */
  tools: () => { call: (name: string, args?: Record<string, unknown>) => Promise<ToolAnswer> };
  /** Another client over the same server, with nothing remembered: a fresh process, or another user of it. */
  newClient: () => NextcloudClient;
}

export function nextcloud(extra: Router = () => undefined, collections: FakeCollection[] = structuredClone(DEFAULT_COLLECTIONS)): FakeNextcloud {
  const objects = new Map<string, { etag: string; data: string }>();
  let etags = 0;
  let armed: { when: (call: FakeCall) => boolean; run: () => void } | null = null;
  const hook: FakeNextcloud["hook"] = (when, run) => {
    armed = { when, run };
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
              `<d:owner><d:href>${c.readOnly ? "/remote.php/dav/principals/system/calendar-system/" : "/remote.php/dav/principals/users/alice/"}</d:href></d:owner><x1:calendar-color xmlns:x1="http://apple.com/ns/ical/">${c.color}</x1:calendar-color>`;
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
      if (collection) return { status: 405, text: sabre("Sabre\\DAV\\Exception\\MethodNotAllowed", "The resource you tried to create already exists") };
      const body = call.body ?? "";
      const title = /<D:displayname>([^<]*)<\/D:displayname>/.exec(body)?.[1] ?? collectionId;
      const components = /<C:comp name="(V\w+)"/.exec(body)?.[1] === "VTODO" ? "VTODO" : "VEVENT";
      collections.push({ id: collectionId!, title, components, color: /<I:calendar-color>([^<]*)<\/I:calendar-color>/.exec(body)?.[1] ?? "", readOnly: false });
      return { status: 201, text: "" };
    }
    if (!collection) return { status: 404, text: sabre("Sabre\\DAV\\Exception\\NotFound", `Calendar with id "${collectionId}" not found`) };
    if (call.method === "PROPPATCH") {
      const body = call.body ?? "";
      const title = /<D:displayname>([^<]*)<\/D:displayname>/.exec(body)?.[1];
      const color = /<I:calendar-color>([^<]*)<\/I:calendar-color>/.exec(body)?.[1];
      if (title) collection.title = title;
      if (color) collection.color = color;
      if (/<D:remove>[\s\S]*?<I:calendar-color\/>/.test(body)) collection.color = "";
      const props = [title ? "<d:displayname/>" : "", color ? "<x1:calendar-color xmlns:x1=\"http://apple.com/ns/ical/\"/>" : ""].join("");
      return { status: 207, text: multistatus([`<d:response><d:href>${path}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`]) };
    }
    if (call.method === "DELETE" && !name) {
      collections.splice(collections.indexOf(collection), 1);
      return { status: 204, text: "" };
    }
    if (call.method === "REPORT") {
      const component = /<C:comp-filter name="(V(?:EVENT|TODO))"/.exec(call.body ?? "")?.[1];
      // Only an event calendar answers for VEVENT; a reminder list for VTODO.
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
      if (!object) return { status: 404, text: sabre("Sabre\\DAV\\Exception\\NotFound", `File with name ${name} could not be located`) };
      return { status: 200, text: object.data, headers: { etag: `"${object.etag}"` } };
    }
    if (call.method === "PUT") {
      // Sabre checks that the calendar takes this kind of item.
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
    const reply: Reply = undefined;
    return reply;
  };
  const { fetchImpl, calls } = makeFetch(router);
  const config = testConfig();
  const newClient = () => new NextcloudClient(config.nextcloudUrl, config.nextcloudUser, config.nextcloudAppPassword, { fetchImpl, retries: 0, timezone: config.timezone });
  const client = newClient();
  return { client, config, calls, collections, objects, hook, router, callsOf: (method) => calls.filter((c) => c.method === method), tools: () => captureTools(client, config), newClient };
}
