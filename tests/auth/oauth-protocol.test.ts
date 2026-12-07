/**
 * The OAuth authorization server end to end, in process and without a browser: the official MCP
 * client does discovery, registration, the sign-in (on a stand-in for Nextcloud), the code
 * exchange and a tool call; then the rules that keep it safe.
 *
 * The sign-in on Nextcloud's real page, in a real browser, is in oauth.test.ts (RUN_OAUTH=1).
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOAuth, isAllowedRedirect, redirectMatches } from "../../src/server/auth/oauth.js";
import { LOGIN_FLOW_TTL_MS, normalizeInstanceUrl } from "../../src/server/auth/nextcloud-login.js";
import { AuthStore } from "../../src/server/auth/store.js";
import { startHttp } from "../../src/server/http.js";
import { testConfig } from "../core/harness.js";
import { serveRouter, standInNextcloud, type StandIn } from "./standin.js";

const REDIRECT = "http://127.0.0.1:47131/callback";
const SCOPE = "nextcloud";
/** The address the stand-in answers for when the user names it. */
const NC = "https://cloud.example.com";

const dirs: string[] = [];
const servers: Server[] = [];
const closeables: (() => Promise<void>)[] = [];
afterAll(async () => {
  await Promise.all(
    servers.map((s) => {
      s.closeAllConnections();
      return new Promise<void>((r) => s.close(() => r()));
    }),
  );
  await Promise.all(closeables.map((c) => c()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const probe = express();
  const s = await new Promise<Server>((r) => {
    const x = probe.listen(0, "127.0.0.1", () => r(x));
  });
  const address = s.address();
  const port = address && typeof address === "object" ? address.port : 0;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ncmcp-oauth-"));
  dirs.push(dir);
  return dir;
}

interface Harness {
  base: string;
  /** Public URL of /mcp, which is also the resource. */
  resource: string;
  oauth: ReturnType<typeof createOAuth>;
  store: AuthStore;
  nc: StandIn;
}

/** The stand-in called as fetch: what the server uses when the user may name any address. */
function reachRouter(nc: StandIn): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call = { method: init?.method ?? "GET", path: url.pathname + url.search, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: init?.body ? String(init.body) : undefined };
    const reply = await nc.router(call as never);
    if (reply?.error) throw reply.error;
    return new Response(reply?.text ?? "", { status: reply?.status ?? 404, headers: reply?.headers });
  }) as typeof fetch;
}

/**
 * The authorization server on its own, over HTTP, with the stand-in for Nextcloud behind it.
 * `multi`: the user names the address. `guarded`: the real network guard decides what may be
 * reached (nothing here, as the stand-in is not a public address).
 */
async function startOauth(opts: { multi?: boolean; flowTtlMs?: number; guarded?: boolean } = {}): Promise<Harness> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const nc = standInNextcloud();
  const store = new AuthStore(tempDir());
  const oauth = createOAuth({
    config: testConfig(),
    store,
    publicUrl: `${base}/mcp`,
    fixedInstance: opts.multi ? null : NC,
    allowPrivateInstances: false,
    insecure: false,
    flowTtlMs: opts.flowTtlMs,
    ...(opts.guarded ? {} : { reachNextcloud: reachRouter(nc) }),
  });
  const app = express();
  app.use(oauth.router);
  const server = await new Promise<Server>((r) => {
    const s = app.listen(port, "127.0.0.1", () => r(s));
  });
  servers.push(server);
  return { base, resource: `${base}/mcp`, oauth, store, nc };
}

// ---------------------------------------------------------------- helpers

const b64url = (b: Buffer) => b.toString("base64url");
function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

async function register(h: Harness, body: Record<string, unknown> = {}) {
  const r = await fetch(`${h.base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test assistant", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...body }) });
  return { status: r.status, body: (await r.json()) as Record<string, string> };
}

function authorizeUrl(h: Harness, clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const u = new URL(`${h.base}/oauth/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: h.resource, ...extra })) u.searchParams.set(k, v);
  return u;
}

/** What a sign-in page carries. Addresses are read the way a browser reads an attribute: entities decoded. */
function readPage(html: string) {
  const attribute = (re: RegExp) => (html.match(re)?.[1] ?? null)?.replace(/&amp;/g, "&") ?? null;
  const primary = attribute(/class="button primary" href="([^"]*)"/);
  return {
    pending: attribute(/name="pending" value="([^"]+)"/),
    /** The sign-in page on Nextcloud, for a flow in progress. */
    login: primary?.includes("/login/v2/flow/") ? primary : null,
    refresh: html.match(/http-equiv="refresh" content="([^"]+)"/)?.[1] ?? null,
    restart: primary?.startsWith("/oauth/authorize?") ? primary : null,
  };
}

/** A form of a page: how it is named, and the fields it sends when it is submitted. */
interface Form {
  id: string;
  fields: string[];
}

/**
 * The forms of a page, in order. HTML has no form inside a form: a browser drops the inner tag,
 * and its buttons submit the outer one with the outer fields mixed in.
 */
function forms(html: string): Form[] {
  return [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)].map(([, open, body]) => ({
    id: open.match(/ id="([^"]+)"/)?.[1] ?? "",
    fields: [...body.matchAll(/<input\b[^>]*\bname="([^"]+)"[^>]*>/g)].map((m) => m[1]!),
  }));
}

async function get(url: URL | string) {
  const r = await fetch(url, { redirect: "manual" });
  const html = await r.text();
  return { status: r.status, html, headers: r.headers, location: r.headers.get("location"), page: readPage(html) };
}

async function postForm(url: string, fields: Record<string, string>) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields), redirect: "manual" });
  const html = r.status === 302 || r.status === 303 ? "" : await r.text();
  return { status: r.status, html, location: r.headers.get("location") };
}

async function token(h: Harness, params: Record<string, string>) {
  const r = await fetch(`${h.base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  return { status: r.status, body: (await r.json()) as Record<string, string | number> };
}

const pollUrl = (h: Harness, pending: string) => `${h.base}/oauth/poll?pending=${encodeURIComponent(pending)}`;
const flowNumber = (login: string) => Number(login.match(/flow-(\d+)/)?.[1]);

/** Signs in through Login Flow v2 on the pages, as a browser would: open, wait, the user finishes on Nextcloud. */
async function signInByFlow(h: Harness, clientId: string, extra: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const first = await get(authorizeUrl(h, clientId, challenge, extra));
  if (!first.page.pending || !first.page.login) throw new Error(`no sign-in page: ${first.html.slice(0, 200)}`);
  const waiting = await get(pollUrl(h, first.page.pending));
  h.nc.grant(flowNumber(first.page.login));
  const done = await get(pollUrl(h, first.page.pending));
  const code = done.location ? new URL(done.location).searchParams.get("code") : null;
  const t = code ? await token(h, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) : { status: 0, body: {} as Record<string, string | number> };
  return { first, waiting, done, code, verifier, t };
}

const loginCalls = (nc: StandIn) => nc.calls.filter((c) => c.path === "/index.php/login/v2");

describe("rules", () => {
  it("accepts https and loopback redirects, and app schemes; nothing else", () => {
    for (const u of ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:52341/callback", "http://localhost:1234/cb", "cursor://oauth/callback", "http://[::1]:99/x"]) expect(isAllowedRedirect(u), u).toBe(true);
    for (const u of ["http://evil.example/cb", "javascript:alert(1)", "data:text/html,x", "https://x.example/cb#frag", "file:///tmp/x", "not a url"]) expect(isAllowedRedirect(u), u).toBe(false);
    // Loopback redirects may change their port (RFC 8252), nothing else about them.
    expect(redirectMatches("http://127.0.0.1:52341/callback", "http://127.0.0.1:61000/callback")).toBe(true);
    expect(redirectMatches("http://127.0.0.1:52341/callback", "http://127.0.0.1:61000/other")).toBe(false);
    expect(redirectMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.ai/evil")).toBe(false);
  });

  it("reads a Nextcloud address whatever the user pasted", () => {
    expect(normalizeInstanceUrl("cloud.example.com")).toBe("https://cloud.example.com");
    expect(normalizeInstanceUrl("https://cloud.example.com/index.php/apps/calendar/")).toBe("https://cloud.example.com");
    expect(normalizeInstanceUrl("example.com/nextcloud/index.php/login")).toBe("https://example.com/nextcloud");
    expect(normalizeInstanceUrl("cloud.example.com/remote.php/dav/calendars/alice/")).toBe("https://cloud.example.com");
    expect(() => normalizeInstanceUrl("bob:secret@cloud.example.com")).toThrow(/Leave the user name out/);
    expect(() => normalizeInstanceUrl("https://")).toThrow(/not a web address/);
    // Nextcloud forgets a login flow after 20 minutes.
    expect(LOGIN_FLOW_TTL_MS).toBeLessThan(20 * 60_000);
  });
});

describe("the official MCP client signs in and works", () => {
  it("does discovery, registration, sign-in, the code exchange and a tool call, through /mcp itself", async () => {
    let authUrl: URL | undefined;
    let verifier = "";
    let info: Record<string, unknown> | undefined;
    let tokens: Record<string, unknown> | undefined;
    const provider: OAuthClientProvider = {
      get redirectUrl() {
        return REDIRECT;
      },
      get clientMetadata() {
        return { client_name: "SDK test client", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
      },
      clientInformation: () => info as never,
      saveClientInformation: (i) => void (info = i as never),
      tokens: () => tokens as never,
      saveTokens: (t) => void (tokens = t as never),
      redirectToAuthorization: (url) => void (authUrl = url),
      saveCodeVerifier: (v) => void (verifier = v),
      codeVerifier: () => verifier,
    };
    // One Nextcloud: it is reached over HTTP, as a real one is.
    const nc = standInNextcloud();
    const ncServer = await serveRouter(nc.router);
    // It points its sign-in at its own address, as a real instance does.
    nc.base = ncServer.url;
    closeables.push(ncServer.close);
    const mcpPort = await freePort();
    const config = testConfig({
      publicUrl: `http://127.0.0.1:${mcpPort}/mcp`,
      port: mcpPort,
      nextcloudUrl: ncServer.url,
      authToken: "",
      oauth: { enabled: true, dataDir: tempDir(), secret: "", allowPrivateInstances: false, insecure: false },
    });
    const mcp = await startHttp(config, undefined);
    servers.push(mcp);
    const url = new URL(config.publicUrl);

    const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
    await expect(new Client({ name: "t", version: "1" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(authUrl?.searchParams.get("code_challenge_method")).toBe("S256");

    // The user opens the sign-in page and signs in on Nextcloud (the stand-in says yes).
    const page = await get(authUrl!);
    expect(page.page.login).toContain("/login/v2/flow/");
    nc.grant(flowNumber(page.page.login!));
    const back = await get(`${url.origin}/oauth/poll?pending=${encodeURIComponent(page.page.pending!)}`);
    expect(back.status).toBe(302);
    const returned = new URL(back.location!);
    expect(returned.href.startsWith(REDIRECT)).toBe(true);
    expect(returned.searchParams.get("iss")).toBe(url.origin);
    expect(returned.searchParams.get("state")).toBe(authUrl!.searchParams.get("state"));
    await first.finishAuth(returned.searchParams);
    expect(tokens?.access_token).toBeTruthy();

    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["nextcloud_list_events", "nextcloud_show_calendar"]));
    const calendars = await client.callTool({ name: "nextcloud_manage_calendar", arguments: { action: "list" } });
    expect(calendars.isError).toBeFalsy();
    // The tools ran on the user's Nextcloud, with the app password the flow issued.
    expect(JSON.stringify(calendars.content)).toContain("Personal");
    await client.close();

    // Nextcloud was asked to start the sign-in under the client's name, which is what its consent
    // page shows and what stands next to the app password in its settings.
    expect(loginCalls(nc)[0]?.headers["user-agent"]).toBe("SDK test client (nextcloud-mcp-apps)");
    // The alias of the old server answers with the same account.
    const alias = await fetch(`${url.origin}/mcp/streamable`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokens!.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(alias.status).toBe(200);
    expect(await alias.text()).toContain("nextcloud_list_events");
  }, 30000);
});

describe("metadata and registration", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startOauth();
  });

  it("publishes where and how to sign in, also under the alias path", async () => {
    const prm = await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm).toMatchObject({ resource: h.resource, authorization_servers: [h.base], scopes_supported: [SCOPE], resource_name: "Nextcloud" });
    const alias = await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp/streamable`)).json();
    expect(alias).toMatchObject({ resource: `${h.base}/mcp/streamable`, authorization_servers: [h.base] });
    const as = await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json();
    expect(as).toMatchObject({ issuer: h.base, authorization_endpoint: `${h.base}/oauth/authorize`, token_endpoint: `${h.base}/oauth/token`, code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true });
    expect((await (await fetch(`${h.base}/.well-known/oauth-authorization-server/mcp`)).json()).issuer).toBe(h.base);
    // A client from a browser may read them from anywhere.
    expect((await fetch(`${h.base}/.well-known/oauth-authorization-server`)).headers.get("access-control-allow-origin")).toBe("*");
  });

  it("registers public clients, and refuses what it cannot redirect to", async () => {
    const { status, body } = await register(h);
    expect(status).toBe(201);
    expect(body).toMatchObject({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", scope: SCOPE, grant_types: ["authorization_code", "refresh_token"] });
    expect(body.client_secret).toBeUndefined();
    expect((await register(h, { redirect_uris: ["http://evil.example/cb"] })).status).toBe(400);
    expect((await register(h, { token_endpoint_auth_method: "implicit" })).status).toBe(400);
    expect((await register(h, { grant_types: ["refresh_token"] })).status).toBe(400);
  });
});

describe("signing in", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startOauth();
  });

  it("starts Login Flow v2 at once for one instance, on a page without scripts that goes on by itself", async () => {
    const { body: client } = await register(h);
    const page = await get(authorizeUrl(h, client.client_id, pkce().challenge));
    expect(page.status).toBe(200);
    expect(page.page.login).toContain("/login/v2/flow/");
    expect(page.html).toContain('<a class="button primary" href="https://cloud.example.com/login/v2/flow/');
    expect(page.html).toContain('target="_blank" rel="noopener noreferrer">Sign in with Nextcloud</a>');
    // No script may run; the form may only post here, then redirect to the client.
    expect(page.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:47131; frame-ancestors 'none'; base-uri 'none'");
    expect(page.html).not.toMatch(/<script/i);
    // same-origin, not no-referrer: with no-referrer the form post comes with "Origin: null".
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(page.page.refresh).toBe(`2;url=/oauth/poll?pending=${page.page.pending}`);
    expect(loginCalls(h.nc).at(-1)?.headers["user-agent"]).toBe("Test assistant (nextcloud-mcp-apps)");
  });

  it("waits until the user is done, then returns to the client with a code", async () => {
    const { body: client } = await register(h);
    const { verifier, challenge } = pkce();
    const first = await get(authorizeUrl(h, client.client_id, challenge));
    const waiting = await get(pollUrl(h, first.page.pending!));
    expect(waiting.status).toBe(200);
    expect(waiting.page.refresh).toBe("2");
    expect(waiting.html).toContain("Waiting for the sign-in");
    expect(waiting.headers.get("cache-control")).toBe("no-store");
    h.nc.grant(flowNumber(first.page.login!));
    const done = await get(pollUrl(h, first.page.pending!));
    expect(done.status).toBe(302);
    const back = new URL(done.location!);
    expect(back.href.startsWith(REDIRECT)).toBe(true);
    expect(back.searchParams.get("state")).toBe("xyz");
    expect(back.searchParams.get("iss")).toBe(h.base);
    const t = await token(h, { grant_type: "authorization_code", code: back.searchParams.get("code")!, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
    expect(t.status).toBe(200);
    expect(t.body.token_type).toBe("Bearer");
    const info = await h.oauth.verifier.verifyAccessToken(String(t.body.access_token));
    expect(info.resource.href).toBe(h.resource);
    // The tools run on the user's Nextcloud, with the app password the flow issued.
    const grantId = String(info.extra?.grantId);
    const ctx = h.oauth.contextFor(grantId)!;
    expect(ctx.client.baseUrl).toBe(NC);
    expect(await ctx.client.listCalendars()).toContainEqual(expect.objectContaining({ id: "personal" }));
    const issued = h.store.decrypt(h.store.getGrant(grantId)!.tokenEnc);
    expect(h.nc.passwords.get(issued)).toBe("alice");
  });

  it("takes an app password the user pasted, and stays on the page when it is wrong", async () => {
    const { body: client } = await register(h);
    const { verifier, challenge } = pkce();
    const first = await get(authorizeUrl(h, client.client_id, challenge));
    const pending = first.page.pending!;
    const wrong = await postForm(`${h.base}/oauth/authorize`, { pending, action: "approve", method: "password", username: "alice", app_password: "nope" });
    expect(wrong.status).toBe(400);
    expect(wrong.html).toContain("Wrong user name or app password");
    expect(wrong.html).toContain("<details open");
    const ok = await postForm(`${h.base}/oauth/authorize`, { pending, action: "approve", method: "password", username: "alice", app_password: "pasted-secret-000" });
    expect(ok.status).toBe(302);
    const code = new URL(ok.location!).searchParams.get("code")!;
    const t = await token(h, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
    expect(t.status, JSON.stringify(t.body)).toBe(200);
  });

  it("lets the user cancel, and tells the client", async () => {
    const { body: client } = await register(h);
    const first = await get(authorizeUrl(h, client.client_id, pkce().challenge));
    const denied = await postForm(`${h.base}/oauth/authorize`, { pending: first.page.pending!, action: "deny" });
    expect(denied.status).toBe(302);
    expect(new URL(denied.location!).searchParams.get("error")).toBe("access_denied");
    // There is nothing to finish any more.
    expect((await get(pollUrl(h, first.page.pending!))).status).toBe(400);
  });

  it("keeps the forms of its pages apart: each sends the sign-in once, with what is its own", async () => {
    const one = await startOauth();
    const { body: client } = await register(one);
    const waiting = await get(authorizeUrl(one, client.client_id, pkce().challenge));
    const wrong = await postForm(`${one.base}/oauth/authorize`, { pending: waiting.page.pending!, action: "approve", method: "password", username: "alice", app_password: "nope" });
    const any = await startOauth({ multi: true });
    const { body: anyClient } = await register(any);
    const address = await get(authorizeUrl(any, anyClient.client_id, pkce().challenge));
    any.nc.up = false;
    const refused = await postForm(`${any.base}/oauth/authorize`, { pending: address.page.pending!, action: "flow", instance: "cloud.example.com" });
    const cancel: Form = { id: "", fields: ["pending"] };
    const appPassword = (...before: string[]): Form => ({ id: "", fields: ["pending", "method", ...before, "username", "app_password"] });
    const pages: [string, string, Form[]][] = [
      ["the waiting page", waiting.html, [cancel, appPassword()]],
      ["a wrong app password", wrong.html, [cancel, appPassword()]],
      ["the address page", address.html, [{ id: "address", fields: ["pending", "action", "instance"] }, cancel, appPassword("instance")]],
      ["an address that was refused", refused.html, [{ id: "address", fields: ["pending", "action", "instance"] }, cancel, appPassword("instance")]],
    ];
    for (const [name, html, expected] of pages) expect(forms(html), name).toEqual(expected);
    // Continue belongs to the address form from next to it; Cancel to a form of its own.
    expect(address.html).toContain('<button class="primary" type="submit" form="address">Continue</button>');
    expect(refused.html).toContain('<button class="primary" type="submit" form="address">Continue</button>');
  });

  it("refuses what it cannot trust: unknown clients, other return addresses, missing PKCE, another resource", async () => {
    const unknown = await get(authorizeUrl(h, "no-such-client", pkce().challenge));
    expect(unknown.status).toBe(400);
    expect(unknown.html).toContain("Unknown application");
    const { body: client } = await register(h);
    const other = await get(authorizeUrl(h, client.client_id, pkce().challenge, { redirect_uri: "https://evil.example/cb" }));
    expect(other.status).toBe(400);
    expect(other.location).toBeNull();
    const noPkce = await get(authorizeUrl(h, client.client_id, "", { code_challenge_method: "plain" }));
    expect(noPkce.status).toBe(302);
    expect(new URL(noPkce.location!).searchParams.get("error")).toBe("invalid_request");
    const otherResource = await get(authorizeUrl(h, client.client_id, pkce().challenge, { resource: "https://evil.example/mcp" }));
    expect(new URL(otherResource.location!).searchParams.get("error")).toBe("invalid_target");
    // The alias of the resource is the same resource.
    expect((await get(authorizeUrl(h, client.client_id, pkce().challenge, { resource: `${h.base}/mcp/streamable` }))).status).toBe(200);
    // What comes from the client is escaped on the page.
    const { body: xss } = await register(h, { client_name: `<script>alert("x")</script>` });
    const page = await get(authorizeUrl(h, xss.client_id, pkce().challenge));
    expect(page.html).not.toContain("<script>alert");
    expect(page.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
  });

  it("says when Nextcloud has forgotten the sign-in, and starts over from the page", async () => {
    const short = await startOauth({ flowTtlMs: 30 });
    const { body: client } = await register(short);
    const first = await get(authorizeUrl(short, client.client_id, pkce().challenge));
    await new Promise((r) => setTimeout(r, 60));
    const expired = await get(pollUrl(short, first.page.pending!));
    expect(expired.status).toBe(200);
    expect(expired.html).toContain("Sign-in expired");
    // The page's own link starts a new sign-in with the same request.
    const again = await get(`${short.base}${expired.page.restart}`);
    expect(again.status).toBe(200);
    expect(again.page.login).toBeTruthy();
    expect(again.page.pending).not.toBe(first.page.pending);
    expect(loginCalls(short.nc)).toHaveLength(2);
  });

  it("gives a stranger's poll address the expired page, without a way back", async () => {
    const stranger = await get(`${h.base}/oauth/poll?pending=nothing-here`);
    expect(stranger.status).toBe(400);
    expect(stranger.html).toContain("Sign-in expired");
    expect(stranger.page.restart).toBeNull();
  });
});

describe("grants and tokens", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startOauth();
  });

  it("checks PKCE, and treats a reused code as theft", async () => {
    const { body: client } = await register(h);
    const { t, code, verifier } = await signInByFlow(h, client.client_id);
    // A wrong verifier uses the code up.
    const wrong = await token(h, { grant_type: "authorization_code", code: code!, code_verifier: pkce().verifier, client_id: client.client_id, redirect_uri: REDIRECT });
    expect(wrong.body.error).toBe("invalid_grant");
    // Whoever asks with it again may have stolen the first tokens: the grant is ended.
    const again = await token(h, { grant_type: "authorization_code", code: code!, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
    expect(again.body.error).toBe("invalid_grant");
    await expect(h.oauth.verifier.verifyAccessToken(String(t.body.access_token))).rejects.toThrow(/invalid or expired/);
    // A client that sends the code to the token endpoint is not authenticated either: another client id.
    const other = await signInByFlow(h, client.client_id);
    const stolen = await token(h, { grant_type: "authorization_code", code: other.code!, code_verifier: pkce().verifier, client_id: (await register(h)).body.client_id, redirect_uri: REDIRECT });
    expect(stolen.body.error).toBe("invalid_grant");
  });

  it("rotates refresh tokens and ends everything when an old one comes back", async () => {
    const { body: client } = await register(h);
    const { t } = await signInByFlow(h, client.client_id);
    const r1 = await token(h, { grant_type: "refresh_token", refresh_token: String(t.body.refresh_token), client_id: client.client_id });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(t.body.refresh_token);
    expect((await h.oauth.verifier.verifyAccessToken(String(r1.body.access_token))).clientId).toBe(client.client_id);
    const replay = await token(h, { grant_type: "refresh_token", refresh_token: String(t.body.refresh_token), client_id: client.client_id });
    expect(replay.body.error).toBe("invalid_grant");
    await expect(h.oauth.verifier.verifyAccessToken(String(r1.body.access_token))).rejects.toThrow(/invalid or expired/);
  });

  it("ending a grant deletes its app password in Nextcloud", async () => {
    const { body: client } = await register(h);
    const { t } = await signInByFlow(h, client.client_id);
    const grantId = String((await h.oauth.verifier.verifyAccessToken(String(t.body.access_token))).extra?.grantId);
    const appPassword = h.store.decrypt(h.store.getGrant(grantId)!.tokenEnc);
    const revoked = await fetch(`${h.base}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: String(t.body.refresh_token), client_id: client.client_id }) });
    expect(revoked.status).toBe(200);
    await expect.poll(() => h.store.getGrant(grantId)).toBeUndefined();
    await expect.poll(() => h.nc.passwords.has(appPassword)).toBe(false);
    const deletion = h.nc.calls.findLast((c) => c.path === "/ocs/v2.php/core/apppassword");
    expect(deletion).toMatchObject({ method: "DELETE", headers: expect.objectContaining({ "ocs-apirequest": "true" }) });
  });

  it("revoking an access token ends only that token", async () => {
    const { body: client } = await register(h);
    const { t } = await signInByFlow(h, client.client_id);
    const grantId = String((await h.oauth.verifier.verifyAccessToken(String(t.body.access_token))).extra?.grantId);
    const revoked = await fetch(`${h.base}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: String(t.body.access_token), client_id: client.client_id }) });
    expect(revoked.status).toBe(200);
    await expect(h.oauth.verifier.verifyAccessToken(String(t.body.access_token))).rejects.toThrow(/invalid or expired/);
    expect(h.store.getGrant(grantId)).toBeDefined();
    const next = await token(h, { grant_type: "refresh_token", refresh_token: String(t.body.refresh_token), client_id: client.client_id });
    expect(next.status).toBe(200);
  });

  it("reconnecting replaces the previous grant and deletes its app password", async () => {
    const { body: client } = await register(h);
    const first = await signInByFlow(h, client.client_id);
    const grantId = String((await h.oauth.verifier.verifyAccessToken(String(first.t.body.access_token))).extra?.grantId);
    const oldPassword = h.store.decrypt(h.store.getGrant(grantId)!.tokenEnc);
    const second = await signInByFlow(h, client.client_id);
    expect(second.t.status).toBe(200);
    expect(String((await h.oauth.verifier.verifyAccessToken(String(second.t.body.access_token))).extra?.grantId)).not.toBe(grantId);
    await expect.poll(() => h.nc.passwords.has(oldPassword)).toBe(false);
    await expect(h.oauth.verifier.verifyAccessToken(String(first.t.body.access_token))).rejects.toThrow(/invalid or expired/);
  });

  it("drops a grant whose app password the user revoked in Nextcloud", async () => {
    const { body: client } = await register(h);
    const { t } = await signInByFlow(h, client.client_id);
    const grantId = String((await h.oauth.verifier.verifyAccessToken(String(t.body.access_token))).extra?.grantId);
    const appPassword = h.store.decrypt(h.store.getGrant(grantId)!.tokenEnc);
    h.nc.passwords.delete(appPassword);
    const ctx = h.oauth.contextFor(grantId)!;
    await expect(ctx.client.listCalendars()).rejects.toMatchObject({ code: "auth_failed" });
    await expect.poll(() => h.store.getGrant(grantId)).toBeUndefined();
    expect(h.oauth.contextFor(grantId)).toBeUndefined();
  });

  it("binds the tokens to the resource, the alias included", async () => {
    const { body: client } = await register(h);
    const { t } = await signInByFlow(h, client.client_id, { resource: `${h.base}/mcp/streamable` });
    expect(t.status).toBe(200);
    // Issued for the canonical resource: the alias is the same server.
    expect((await h.oauth.verifier.verifyAccessToken(String(t.body.access_token))).resource.href).toBe(h.resource);
  });
});

describe("any Nextcloud: the user names the address", () => {
  it("asks for the address first, then starts the sign-in on that Nextcloud", async () => {
    const h = await startOauth({ multi: true });
    const { body: client } = await register(h);
    const page = await get(authorizeUrl(h, client.client_id, pkce().challenge));
    expect(page.status).toBe(200);
    expect(page.html).toContain('name="instance"');
    expect(page.page.refresh).toBeNull();
    expect(loginCalls(h.nc)).toHaveLength(0);
    const started = await postForm(`${h.base}/oauth/authorize`, { pending: page.page.pending!, action: "flow", instance: "cloud.example.com" });
    // Sent to the waiting page with a GET: it reloads without posting the form again.
    expect(started.status).toBe(303);
    expect(started.location).toBe(`/oauth/poll?pending=${page.page.pending}`);
    const waiting = await get(`${h.base}${started.location}`);
    expect(waiting.page.login).toContain("/login/v2/flow/");
    expect(waiting.page.refresh).toBe("2");
    expect(waiting.html).toContain("cloud.example.com");
    expect(loginCalls(h.nc)).toHaveLength(1);
    h.nc.grant(flowNumber(waiting.page.login!));
    expect((await get(`${h.base}${started.location}`)).status).toBe(302);
  });

  it("signs in with a pasted app password on the Nextcloud the user names", async () => {
    const h = await startOauth({ multi: true });
    const { verifier, challenge } = pkce();
    const { body: client } = await register(h);
    const page = await get(authorizeUrl(h, client.client_id, challenge));
    const ok = await postForm(`${h.base}/oauth/authorize`, { pending: page.page.pending!, action: "approve", method: "password", instance: "cloud.example.com", username: "alice", app_password: "pasted-secret-000" });
    expect(ok.status).toBe(302);
    const code = new URL(ok.location!).searchParams.get("code")!;
    const t = await token(h, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
    expect(t.status).toBe(200);
    const grant = h.store.getGrant(String((await h.oauth.verifier.verifyAccessToken(String(t.body.access_token))).extra?.grantId))!;
    expect(grant.instanceUrl).toBe(NC);
    expect(grant.user).toEqual({ id: "u-alice", username: "alice", name: "Alice Example" });
  });

  it("refuses addresses on private networks", async () => {
    const h = await startOauth({ multi: true, guarded: true });
    const { body: client } = await register(h);
    const page = await get(authorizeUrl(h, client.client_id, pkce().challenge));
    const blocked = await postForm(`${h.base}/oauth/authorize`, { pending: page.page.pending!, action: "flow", instance: "http://127.0.0.1:3458" });
    expect(blocked.status).toBe(400);
    expect(blocked.html).toMatch(/private or reserved network/);
  });

  it("says when the address is no Nextcloud, unreachable, or redirects", async () => {
    const cases: { name: string; setup: (nc: StandIn) => void; error: RegExp }[] = [
      { name: "no Nextcloud", setup: (nc) => void (nc.installed = false), error: /does not look like a Nextcloud/ },
      { name: "unreachable", setup: (nc) => void (nc.up = false), error: /not reachable/ },
      { name: "redirects", setup: (nc) => void (nc.redirect = true), error: /redirects elsewhere/ },
    ];
    for (const c of cases) {
      const h = await startOauth({ multi: true });
      c.setup(h.nc);
      const { body: client } = await register(h);
      const page = await get(authorizeUrl(h, client.client_id, pkce().challenge));
      const res = await postForm(`${h.base}/oauth/authorize`, { pending: page.page.pending!, action: "flow", instance: "cloud.example.com" });
      expect(res.status, c.name).toBe(400);
      expect(res.html, c.name).toMatch(c.error);
      // The address stays in the form, and the user can try again.
      expect(readPage(res.html).pending, c.name).toBe(page.page.pending);
    }
  });
});
