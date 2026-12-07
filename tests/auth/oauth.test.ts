/**
 * OAuth against a live Nextcloud: the official MCP client does discovery, registration, PKCE and
 * the token exchange as Claude or ChatGPT would, and the sign-in happens in a real browser
 * (Playwright, headless): Login Flow v2 on Nextcloud's own page, and the app password form.
 *
 *   RUN_OAUTH=1 NEXTCLOUD_URL=http://127.0.0.1:3458 NEXTCLOUD_USER=demo NEXTCLOUD_PASSWORD=... \
 *     npx vitest run tests/auth
 *
 * For a throwaway Nextcloud: it creates app passwords there, and deletes those it still knows of
 * at the end.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuthStore, type Grant } from "../../src/server/auth/store.js";

const RUN = process.env.RUN_OAUTH === "1";
const NC = (process.env.NEXTCLOUD_URL ?? "").replace(/\/+$/, "");
const USER = process.env.NEXTCLOUD_USER ?? "demo";
const PASSWORD = process.env.NEXTCLOUD_PASSWORD ?? "";
const SINGLE = 3984;
const MULTI = 3982;
const MULTI_PRIVATE = 3981;
/** The shared account, behind the bearer token as the previous server named it. */
const SHARED = 3980;
const SHARED_OPEN = 3979;
const CIMD_PORT = 3983;
const CALLBACK_PORT = 47133;
const REDIRECT = `http://127.0.0.1:${CALLBACK_PORT}/callback`;
const STATIC_TOKEN = "static-token-0123456789";

const procs: ChildProcess[] = [];
const servers = new Map<number, ChildProcess>();
const dirs: string[] = [];
const dataDirs = new Map<number, string>();
let cimdServer: Server;
let callback: Server;
let browser: Browser;
/** An app password of the account, made through a login flow as a user would make one in the settings. */
let appPassword = "";
/** App passwords this suite minted itself; deleted at the end. */
const minted: string[] = [];

async function startServer(port: number, env: Record<string, string>) {
  const dir = dataDirs.get(port) ?? mkdtempSync(join(tmpdir(), "ncmcp-oauth-"));
  if (!dataDirs.has(port)) dirs.push(dir);
  dataDirs.set(port, dir);
  const p = spawn("npx", ["tsx", "src/server/cli.ts", "--http"], {
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: `http://127.0.0.1:${port}/mcp`,
      MCP_DANGEROUSLY_ALLOW_INSECURE_ISSUER_URL: "true",
      DATA_DIR: dir,
      LOG_LEVEL: process.env.LOG_LEVEL ?? "warn",
      NEXTCLOUD_APP_PASSWORD: "",
      MCP_AUTH_TOKEN: "",
      API_TOKEN: "",
      ...env,
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  procs.push(p);
  servers.set(port, p);
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server on ${port} did not start`);
}

/** A fresh look at what a running server keeps: this test reads, only the server writes. */
function storeOf(port: number): AuthStore {
  return new AuthStore(dataDirs.get(port)!);
}

/** The app password a server keeps for a client's grant of this account. */
function keptPassword(port: number, clientId: string): string | undefined {
  const store = storeOf(port);
  const grant = store.findGrant(clientId, NC, USER);
  return grant ? store.decrypt(grant.tokenEnc) : undefined;
}

/** Every app password the servers still keep, to delete them in Nextcloud at the end. */
function allKeptPasswords(): string[] {
  const out: string[] = [];
  for (const dir of new Set(dataDirs.values())) {
    const store = new AuthStore(dir);
    for (const grant of Object.values((store as unknown as { data: { grants: Record<string, Grant> } }).data.grants)) {
      try {
        out.push(store.decrypt(grant.tokenEnc));
      } catch {
        // a grant under a key this process does not have: nothing to delete with it
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- Nextcloud by hand

const basic = (login: string, password: string) => `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
const passwordWorks = async (password: string) => (await fetch(`${NC}/remote.php/dav/`, { method: "PROPFIND", headers: { Authorization: basic(USER, password), Depth: "0" } })).status !== 401;

/**
 * A new app password for the account, through a login flow: what a user gets who makes one in
 * the settings, and what the server gets for a grant. Tests that end a grant need their own.
 */
async function mintAppPassword(): Promise<string> {
  const start = (await (await fetch(`${NC}/index.php/login/v2`, { method: "POST", headers: { "User-Agent": "test (nextcloud-mcp-apps)" } })).json()) as { poll: { token: string; endpoint: string }; login: string };
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(start.login);
  await signInOnNextcloud(page);
  await context.close();
  for (let i = 0; i < 30; i++) {
    const poll = await fetch(start.poll.endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: start.poll.token }) });
    if (poll.status === 200) {
      const password = ((await poll.json()) as { appPassword: string }).appPassword;
      minted.push(password);
      return password;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Nextcloud did not hand out an app password");
}

// ---------------------------------------------------------------- the sign-in in a real browser

/** Nextcloud's own page: log in with the account, then allow the access. Says what the consent page named. */
async function signInOnNextcloud(page: Page): Promise<string> {
  await page.getByText("Log in", { exact: true }).click();
  await page.waitForSelector('input[name="user"]', { timeout: 15_000 });
  await page.fill('input[name="user"]', USER);
  await page.fill('input[name="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  const grant = page.getByText("Grant access", { exact: true });
  await grant.waitFor({ timeout: 15_000 });
  const consent = (await page.textContent("body")) ?? "";
  await grant.click();
  return consent;
}

/**
 * Signs in the way a user does, and says where the browser landed.
 * The main path: the button opens Nextcloud's page in a new tab, the user signs in and allows
 * access there, and the first tab goes on by itself.
 */
async function signInInBrowser(url: URL, opts: { address?: string; appPassword?: boolean; cancel?: "address" | "waiting" } = {}): Promise<{ landed: URL; consent: string }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(url.toString());
    if (opts.address) {
      await page.fill("#instance", opts.address);
      await Promise.all([page.waitForURL(/\/oauth\/poll\?pending=/), page.click('button[form="address"]')]);
    }
    if (opts.cancel === "address" || opts.cancel === "waiting") {
      await Promise.all([page.waitForURL(`${REDIRECT}**`, { timeout: 15_000 }), page.click('.actions button[value="deny"]')]);
      return { landed: new URL(page.url()), consent: "" };
    }
    let consent = "";
    if (opts.appPassword) {
      // The way for users who cannot go through the flow: a form post from a real browser.
      await page.click("summary");
      await page.fill('input[name="username"]', USER);
      await page.fill('input[name="app_password"]', appPassword);
      if (opts.address) await page.fill("#instance-p", opts.address);
      await Promise.all([page.waitForURL(`${REDIRECT}**`, { timeout: 15_000 }), page.click('button:has-text("Connect with app password")')]);
    } else {
      // What the button's target=_blank does: Nextcloud's page in a second tab. (Opened from its
      // address: the first tab reloads itself every two seconds, which can cut a click short.)
      const loginUrl = (await page.locator('a.button:has-text("Sign in with Nextcloud")').getAttribute("href"))!;
      expect(loginUrl).toMatch(/\/login\/v2\/flow\//);
      const popup = await context.newPage();
      await popup.goto(loginUrl);
      consent = await signInOnNextcloud(popup);
      // Nothing left to do: the page notices by itself (a meta refresh every two seconds).
      await page.waitForURL(`${REDIRECT}**`, { timeout: 20_000 });
    }
    return { landed: new URL(page.url()), consent };
  } finally {
    await context.close();
  }
}

// ---------------------------------------------------------------- OAuth by hand

const b64url = (b: Buffer) => b.toString("base64url");
function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

async function register(port: number, body: Record<string, unknown> = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...body }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, string> };
}

function authorizeUrl(port: number, clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const u = new URL(`http://127.0.0.1:${port}/oauth/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: `http://127.0.0.1:${port}/mcp`, ...extra })) u.searchParams.set(k, v);
  return u;
}

/** Submits the app password form as a browser would, without a browser. */
async function submitAppPassword(port: number, clientId: string, challenge: string, fields: Record<string, string> = {}, password = appPassword) {
  const page = await fetch(authorizeUrl(port, clientId, challenge));
  const pending = (await page.text()).match(/name="pending" value="([^"]+)"/)?.[1];
  const r = await fetch(`http://127.0.0.1:${port}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pending: pending ?? "", action: "approve", method: "password", username: USER, app_password: password, ...fields }),
    redirect: "manual",
  });
  return { status: r.status, html: r.status === 302 ? "" : await r.text(), location: r.headers.get("location") };
}

async function token(port: number, params: Record<string, string>) {
  const r = await fetch(`http://127.0.0.1:${port}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  return { status: r.status, body: (await r.json()) as Record<string, string | number> };
}

async function exchange(port: number, landed: URL, verifier: string, clientId: string) {
  return token(port, { grant_type: "authorization_code", code: landed.searchParams.get("code")!, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
}

/** Signs in with the account's app password on the page, and exchanges the code for tokens. */
async function signInWithAppPassword(port: number, clientId: string, password = appPassword, fields: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const res = await submitAppPassword(port, clientId, challenge, fields, password);
  if (res.status !== 302) throw new Error(`sign-in on ${port} failed: ${res.html.slice(0, 200)}`);
  const t = await exchange(port, new URL(res.location!), verifier, clientId);
  return { t, password: keptPassword(port, clientId)! };
}

async function mcpStatus(port: number, accessToken?: string, path = "/mcp") {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  return { status: r.status, challenge: r.headers.get("www-authenticate") ?? "" };
}

describe.skipIf(!RUN)("OAuth sign-in to a live Nextcloud", () => {
  beforeAll(async () => {
    // Playwright does not route the target of a redirect: the callback gets a real listener.
    callback = createServer((_req, res) => res.end("You can close this tab."));
    await new Promise<void>((r) => callback.listen(CALLBACK_PORT, "127.0.0.1", () => r()));
    cimdServer = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ client_id: `http://127.0.0.1:${CIMD_PORT}/client.json`, client_name: "Metadata Document Client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }));
    });
    await new Promise<void>((r) => cimdServer.listen(CIMD_PORT, "127.0.0.1", () => r()));
    browser = await chromium.launch({ headless: true });

    appPassword = await mintAppPassword();

    await Promise.all([
      startServer(SINGLE, { NEXTCLOUD_URL: NC }),
      startServer(MULTI, { NEXTCLOUD_URL: "" }),
      startServer(MULTI_PRIVATE, { NEXTCLOUD_URL: "", NEXTCLOUD_ALLOW_PRIVATE: "true" }),
      // API_TOKEN, the previous server's name for its bearer token, and the shared account next to OAuth.
      startServer(SHARED, { NEXTCLOUD_URL: NC, NEXTCLOUD_USER: USER, NEXTCLOUD_APP_PASSWORD: appPassword, API_TOKEN: STATIC_TOKEN }),
      startServer(SHARED_OPEN, { NEXTCLOUD_URL: NC, NEXTCLOUD_USER: USER, NEXTCLOUD_APP_PASSWORD: appPassword }),
    ]);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    for (const p of procs) p.kill();
    callback?.close();
    cimdServer?.close();
    // The servers are gone: nothing uses their app passwords any more. Checked, as it leaves
    // nothing behind on a Nextcloud that is not this suite's to keep.
    const leftovers = new Set([...minted, ...allKeptPasswords()]);
    for (const password of leftovers) {
      await fetch(`${NC}/ocs/v2.php/core/apppassword`, { method: "DELETE", headers: { Authorization: basic(USER, password), "OCS-APIRequest": "true" } }).catch(() => undefined);
    }
    const alive = (await Promise.all([...leftovers].map((password) => passwordWorks(password)))).filter(Boolean);
    expect(alive, `${alive.length} app password(s) still work after the suite`).toHaveLength(0);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }, 60_000);

  it("publishes discovery metadata and challenges unauthenticated requests", async () => {
    const challenge = await mcpStatus(SINGLE);
    expect(challenge.status).toBe(401);
    expect(challenge.challenge).toContain(`resource_metadata="http://127.0.0.1:${SINGLE}/.well-known/oauth-protected-resource/mcp"`);
    const prm = (await (await fetch(`http://127.0.0.1:${SINGLE}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: `http://127.0.0.1:${SINGLE}/mcp`, authorization_servers: [`http://127.0.0.1:${SINGLE}`], resource_name: "Nextcloud" });
    const as = (await (await fetch(`http://127.0.0.1:${SINGLE}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as).toMatchObject({ code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true, registration_endpoint: `http://127.0.0.1:${SINGLE}/oauth/register` });
  });

  it("Login Flow v2 in a real browser: the official client connects, the user signs in on Nextcloud's page", async () => {
    let authUrl: URL | undefined;
    let verifier = "";
    let info: Record<string, string> | undefined;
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
    const url = new URL(`http://127.0.0.1:${SINGLE}/mcp`);
    const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
    await expect(new Client({ name: "t", version: "1" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(authUrl?.searchParams.get("code_challenge_method")).toBe("S256");

    const { landed, consent } = await signInInBrowser(authUrl!);
    expect(landed.href.startsWith(REDIRECT)).toBe(true);
    // Nextcloud's consent page names the application, from the User-Agent the flow started with.
    expect(consent).toContain("(nextcloud-mcp-apps)");
    const back = landed.searchParams;
    expect(back.get("state")).toBe(authUrl!.searchParams.get("state"));
    expect(back.get("iss")).toBe(`http://127.0.0.1:${SINGLE}`);
    await first.finishAuth(back);
    expect(tokens?.access_token).toBeTruthy();

    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("nextcloud_show_calendar");
    const metadata = await client.callTool({ name: "nextcloud_workspace_metadata", arguments: {} });
    expect(metadata.isError).toBeFalsy();
    expect(JSON.stringify(metadata.content)).toContain("Personal");
    await client.close();

    // The server works with an app password Nextcloud issued for it, and that password works.
    const kept = keptPassword(SINGLE, info!.client_id);
    expect(kept).toBeTruthy();
    expect(kept).not.toBe(PASSWORD);
    expect(await passwordWorks(kept!)).toBe(true);
  }, 60_000);

  it("the sign-in page has no scripts and goes on by itself", async () => {
    const { body: client } = await register(SINGLE);
    const page = await fetch(authorizeUrl(SINGLE, client.client_id, pkce().challenge));
    // No script may run; the form may post here and redirect to the client; same-origin referrers only.
    expect(page.headers.get("content-security-policy")).toBe(`default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:${CALLBACK_PORT}; frame-ancestors 'none'; base-uri 'none'`);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const html = await page.text();
    expect(html).not.toMatch(/<script/i);
    expect(html).toMatch(/http-equiv="refresh" content="2;url=\/oauth\/poll\?pending=/);
  });

  it("a real browser can submit the app password form and lands on the redirect with a code", async () => {
    // With no-referrer this form post would come with "Origin: null" and be refused as a DNS-rebinding attempt.
    const { body: client } = await register(SINGLE);
    const { verifier, challenge } = pkce();
    const { landed } = await signInInBrowser(authorizeUrl(SINGLE, client.client_id, challenge), { appPassword: true });
    expect((await exchange(SINGLE, landed, verifier, client.client_id)).status).toBe(200);
  }, 60_000);

  it("rejects a wrong app password on the page and keeps the user on it", async () => {
    const { body: client } = await register(SINGLE);
    const res = await submitAppPassword(SINGLE, client.client_id, pkce().challenge, { app_password: "wrong-app-password" });
    expect(res.status).toBe(400);
    expect(res.html).toContain("Wrong user name or app password");
  });

  it("refuses unregistered redirect URIs without redirecting, and requires PKCE", async () => {
    const { body: client } = await register(SINGLE);
    const bad = await fetch(authorizeUrl(SINGLE, client.client_id, pkce().challenge, { redirect_uri: "https://evil.example/cb" }), { redirect: "manual" });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("location")).toBeNull();
    const noPkce = await fetch(authorizeUrl(SINGLE, client.client_id, "", { code_challenge_method: "plain" }), { redirect: "manual" });
    expect(noPkce.status).toBe(302);
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });

  it("checks PKCE and treats a reused code as theft", async () => {
    const { body: client } = await register(SINGLE);
    const { verifier, challenge } = pkce();
    const own = await mintAppPassword();
    const res = await submitAppPassword(SINGLE, client.client_id, challenge, {}, own);
    const code = new URL(res.location!).searchParams.get("code")!;
    // A wrong verifier uses the code up.
    const wrong = await token(SINGLE, { grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id: client.client_id, redirect_uri: REDIRECT });
    expect(wrong.body.error).toBe("invalid_grant");
    // Whoever asks with it again may hold the first tokens: the grant behind the code is ended,
    // and its app password deleted in Nextcloud.
    const again = await token(SINGLE, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
    expect(again.body.error).toBe("invalid_grant");
    expect(keptPassword(SINGLE, client.client_id)).toBeUndefined();
    await expect.poll(() => passwordWorks(own), { timeout: 10_000 }).toBe(false);
  }, 30_000);

  it("rotates refresh tokens and ends everything when an old one comes back", async () => {
    const { body: client } = await register(SINGLE);
    const { t, password } = await signInWithAppPassword(SINGLE, client.client_id, await mintAppPassword());
    const r1 = await token(SINGLE, { grant_type: "refresh_token", refresh_token: String(t.body.refresh_token), client_id: client.client_id });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(t.body.refresh_token);
    expect((await mcpStatus(SINGLE, String(r1.body.access_token))).status).toBe(200);
    const replay = await token(SINGLE, { grant_type: "refresh_token", refresh_token: String(t.body.refresh_token), client_id: client.client_id });
    expect(replay.body.error).toBe("invalid_grant");
    expect((await mcpStatus(SINGLE, String(r1.body.access_token))).status).toBe(401);
    // The grant's app password is deleted in Nextcloud: it lets nobody in any more.
    await expect.poll(() => passwordWorks(password), { timeout: 10_000 }).toBe(false);
  }, 30_000);

  it("accepts a client identified by a metadata document URL", async () => {
    const { verifier, challenge } = pkce();
    const clientId = `http://127.0.0.1:${CIMD_PORT}/client.json`;
    const page = await (await fetch(authorizeUrl(SINGLE, clientId, challenge))).text();
    expect(page).toContain("Metadata Document Client");
    const res = await submitAppPassword(SINGLE, clientId, challenge);
    expect(res.status).toBe(302);
    expect((await exchange(SINGLE, new URL(res.location!), verifier, clientId)).status).toBe(200);
  }, 30_000);

  it("multi-instance: asks for the address and refuses private networks", async () => {
    const { body: client } = await register(MULTI);
    const page = await (await fetch(authorizeUrl(MULTI, client.client_id, pkce().challenge))).text();
    expect(page).toContain('name="instance"');
    const blocked = await submitAppPassword(MULTI, client.client_id, pkce().challenge, { instance: NC });
    expect(blocked.status).toBe(400);
    expect(blocked.html).toMatch(/private or reserved network/);
    const notReachable = await submitAppPassword(MULTI, client.client_id, pkce().challenge, { instance: "localhost.invalid" });
    expect(notReachable.html).toMatch(/not reachable/);
  }, 30_000);

  it("multi-instance: signs in on the address the user enters, through Login Flow v2 in a browser", async () => {
    const { body: client } = await register(MULTI_PRIVATE);
    const { verifier, challenge } = pkce();
    const { landed, consent } = await signInInBrowser(authorizeUrl(MULTI_PRIVATE, client.client_id, challenge), { address: NC });
    expect(consent).toContain("(nextcloud-mcp-apps)");
    const t = await exchange(MULTI_PRIVATE, landed, verifier, client.client_id);
    expect(t.status).toBe(200);
    expect((await mcpStatus(MULTI_PRIVATE, String(t.body.access_token))).status).toBe(200);
    expect(storeOf(MULTI_PRIVATE).findGrant(client.client_id, NC, USER)).toBeDefined();
  }, 60_000);

  it("Cancel on either page takes the user back to the client, which is told of the refusal", async () => {
    // In a real browser: a form nested in another form is dropped by the HTML parser, and its
    // buttons submit the outer one. Continue and Cancel must each send what is theirs.
    const { body: multi } = await register(MULTI_PRIVATE);
    const onAddress = await signInInBrowser(authorizeUrl(MULTI_PRIVATE, multi.client_id, pkce().challenge), { address: NC, cancel: "address" });
    const { body: single } = await register(SINGLE);
    const onWaiting = await signInInBrowser(authorizeUrl(SINGLE, single.client_id, pkce().challenge), { cancel: "waiting" });
    for (const landed of [onAddress.landed, onWaiting.landed]) {
      expect(landed.href.startsWith(REDIRECT)).toBe(true);
      expect(landed.searchParams.get("error")).toBe("access_denied");
      expect(landed.searchParams.get("state")).toBe("xyz");
      expect(landed.searchParams.get("code")).toBeNull();
    }
  }, 60_000);

  it("keeps the old bearer token working next to OAuth, on /mcp and on /mcp/streamable, and never opens the shared account", async () => {
    // API_TOKEN, the previous server's name for it, was the only token this server was given.
    expect((await mcpStatus(SHARED, STATIC_TOKEN)).status).toBe(200);
    expect((await mcpStatus(SHARED, STATIC_TOKEN, "/mcp/streamable")).status).toBe(200);
    expect((await mcpStatus(SHARED)).status).toBe(401);
    expect((await mcpStatus(SHARED, "wrong")).status).toBe(401);
    const { body: client } = await register(SHARED);
    const { t } = await signInWithAppPassword(SHARED, client.client_id);
    expect(t.status).toBe(200);
    expect((await mcpStatus(SHARED, String(t.body.access_token))).status).toBe(200);
    expect((await mcpStatus(SHARED, String(t.body.access_token), "/mcp/streamable")).status).toBe(200);
    // The shared account's app password, but no MCP_AUTH_TOKEN while OAuth is on: anonymous requests must not get it.
    expect((await mcpStatus(SHARED_OPEN)).status).toBe(401);
  }, 30_000);

  it("keeps sessions across a restart, and replaces the app password on reconnect", async () => {
    const { body: client } = await register(SINGLE);
    const first = await signInWithAppPassword(SINGLE, client.client_id, await mintAppPassword());
    expect((await mcpStatus(SINGLE, String(first.t.body.access_token))).status).toBe(200);

    servers.get(SINGLE)!.kill();
    // The port is free only once the old process is gone: the new one takes its place, on the same data.
    await expect
      .poll(async () => fetch(`http://127.0.0.1:${SINGLE}/health`, { signal: AbortSignal.timeout(500) }).then((r) => r.ok, () => false), { timeout: 10_000 })
      .toBe(false);
    await startServer(SINGLE, { NEXTCLOUD_URL: NC });
    expect((await mcpStatus(SINGLE, String(first.t.body.access_token))).status).toBe(200);

    const second = await signInWithAppPassword(SINGLE, client.client_id, await mintAppPassword());
    expect(second.t.status).toBe(200);
    expect(second.password).not.toBe(first.password);
    // The old session belonged to the replaced grant, whose app password is deleted in Nextcloud.
    expect((await mcpStatus(SINGLE, String(first.t.body.access_token))).status).toBe(401);
    await expect.poll(() => passwordWorks(first.password), { timeout: 10_000 }).toBe(false);
    expect(await passwordWorks(second.password)).toBe(true);
  }, 60_000);

  it("revoking a grant deletes its app password in Nextcloud", async () => {
    const { body: client } = await register(SINGLE);
    const { t, password } = await signInWithAppPassword(SINGLE, client.client_id, await mintAppPassword());
    expect(await passwordWorks(password)).toBe(true);
    const revoked = await fetch(`http://127.0.0.1:${SINGLE}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: String(t.body.refresh_token), client_id: client.client_id }) });
    expect(revoked.status).toBe(200);
    await expect.poll(() => passwordWorks(password), { timeout: 10_000 }).toBe(false);
  }, 30_000);
});
