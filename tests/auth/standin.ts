/**
 * A stand-in for Nextcloud as the sign-in and the tools see it, for tests that run without the
 * real thing: the login flow, the OCS calls for the user and the app password, and in front of
 * them the CalDAV fake of the core tests. It can be called as a router or served over HTTP.
 */
import express, { type Request, type Response } from "express";
import { type Server } from "node:http";
import { nextcloud } from "../core/fakenc.js";
import { type FakeCall, type Reply, type Router } from "../core/harness.js";

export const NC_USER = "alice";
/** An app password the account made itself in Nextcloud's settings. */
export const PASTED = "pasted-secret-000";

export interface StandIn {
  router: Router;
  /** Every request the stand-in got. */
  calls: FakeCall[];
  /** App passwords that work, and who they belong to. */
  passwords: Map<string, string>;
  /** Lets the user finish a login flow on Nextcloud's page. */
  grant: (flow: number) => void;
  /** Whether Nextcloud is up. */
  up: boolean;
  /** What status.php says. */
  installed: boolean;
  /** Answers every address with a redirect, as a wrong address would. */
  redirect: boolean;
  /** The address it is known under: the sign-in points there, as a real instance points to its own address. */
  base: string;
  /** The CalDAV part, with its calendars and objects. */
  dav: ReturnType<typeof nextcloud>;
}

/** What the DAV fake of the core tests takes for this account. */
const DAV_PASSWORD = "app-pass";

export function standInNextcloud(): StandIn {
  const dav = nextcloud();
  const calls: FakeCall[] = [];
  const passwords = new Map<string, string>([[PASTED, NC_USER], [DAV_PASSWORD, NC_USER]]);
  const flows = new Map<string, { token: string; granted: boolean }>();
  let seq = 0;
  const standIn: StandIn = {
    calls,
    passwords,
    dav,
    up: true,
    installed: true,
    redirect: false,
    base: "https://cloud.example.com",
    grant: (flow: number) => {
      const f = flows.get(`flow-${flow}`);
      if (f) f.granted = true;
    },
    router: async (call) => {
      calls.push(call);
      const url = new URL(call.path, "http://standin.test");
      const path = url.pathname;
      const json = (status: number, body: unknown) => ({ status, text: JSON.stringify(body), headers: { "content-type": "application/json" } });
      if (!standIn.up) return { error: new TypeError("fetch failed") };
      const basic = (call.headers.authorization ?? "").replace(/^Basic /, "");
      const [user, password] = Buffer.from(basic, "base64").toString().split(":");
      const known = passwords.get(password ?? "") === user;

      if (standIn.redirect) return { status: 302, text: "", headers: { location: "https://elsewhere.example/" } };
      if (path === "/status.php") return json(standIn.installed ? 200 : 404, standIn.installed ? { installed: true, versionstring: "35.0.3" } : { installed: false });
      if (path === "/index.php/login/v2" && call.method === "POST") {
        const token = `flow-${++seq}`;
        flows.set(token, { token, granted: false });
        return json(200, { poll: { token, endpoint: `${standIn.base}/login/v2/poll` }, login: `${standIn.base}/login/v2/flow/${token}` });
      }
      if (path === "/login/v2/poll" && call.method === "POST") {
        const flow = flows.get(new URLSearchParams(call.body ?? "").get("token") ?? "");
        // 404 with nothing, as long as the user has not signed in.
        if (!flow?.granted) return { status: 404, text: "" };
        passwords.set(`issued-for-${flow.token}`, NC_USER);
        return json(200, { server: standIn.base, loginName: NC_USER, appPassword: `issued-for-${flow.token}` });
      }
      if (path === "/ocs/v2.php/cloud/user") return known ? json(200, { ocs: { meta: { status: "ok" }, data: { id: "u-alice", displayname: "Alice Example" } } }) : { status: 401, text: "" };
      if (path === "/ocs/v2.php/core/apppassword" && call.method === "DELETE") {
        if (call.headers["ocs-apirequest"] !== "true") return { status: 412, text: JSON.stringify({ message: "CSRF check failed" }) };
        if (!known) return { status: 401, text: "" };
        passwords.delete(password!);
        return { status: 200, text: "" };
      }
      if (path === "/remote.php/dav" || path === "/remote.php/dav/") {
        if (call.method !== "PROPFIND") return { status: 405, text: "" };
        return known ? { status: 207, text: '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/remote.php/dav/</d:href></d:response></d:multistatus>' } : { status: 401, text: "" };
      }
      if (path.startsWith("/remote.php/dav/")) {
        // The tools, with the grant's app password.
        if (!known) return { status: 401, text: '<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns"><s:message>No public access to this resource., No "Authorization: Basic" header found. Please add it to your request or use a "user" and "password" argument if you are using a library., Username or password was incorrect, please try again</s:message></d:error>' };
        return dav.router({ ...call, path: call.path });
      }
      return { status: 404, text: "not found" };
    },
  };
  return standIn;
}

/** Serves a router over HTTP on loopback, the way a real server would answer. */
export async function serveRouter(router: Router): Promise<{ url: string; calls: () => number; close: () => Promise<void> }> {
  let count = 0;
  const app = express();
  app.use((req: Request, res: Response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const call: FakeCall = {
        method: req.method,
        path: req.originalUrl,
        headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : (v ?? "")])),
        body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined,
      };
      count++;
      const reply: Reply = await router(call);
      if (reply?.error) throw reply.error;
      res.status(reply?.status ?? 404);
      for (const [k, v] of Object.entries(reply?.headers ?? {})) res.set(k, v);
      res.type(reply?.headers?.["content-type"] ?? "text/plain").send(reply?.text ?? "");
    })().catch((err: Error) => {
      if (!res.headersSent) res.status(502);
      res.send(String(err.message));
    });
  });
  const server = await new Promise<Server>((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls: () => count,
    close: () => new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
}
