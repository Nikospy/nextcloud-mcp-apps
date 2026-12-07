/**
 * Smoke test of the Docker image. It builds the image, starts a container with a new /data volume,
 * signs in to a throwaway Nextcloud through Login Flow v2 in a real browser with the official MCP
 * client, calls tools and reads the view, restarts the container and checks that the session
 * survived. A new container on the same /data volume (what an image upgrade does) keeps it too;
 * one on another volume does not. Then it removes what it made, and ends the grant it made (which
 * deletes its app password in the Nextcloud).
 *
 *   NEXTCLOUD_URL=http://127.0.0.1:3458 NEXTCLOUD_FROM_CONTAINER=http://host.docker.internal:3458 \
 *     NEXTCLOUD_USER=demo NEXTCLOUD_PASSWORD=... npm run smoke
 *
 * NEXTCLOUD_URL is how this machine reaches the Nextcloud, NEXTCLOUD_FROM_CONTAINER how a
 * container does (defaults to NEXTCLOUD_URL). The Nextcloud has to trust that host
 * (trusted_domains). The browser opens Nextcloud's page under the first address. MCP_PORT
 * (3900) is where the container is published, on loopback. SMOKE_SKIP_BUILD=1 tests the image
 * built last.
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { chromium, type Page } from "playwright";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";

const trim = (s: string | undefined) => (s ?? "").replace(/\/+$/, "");
const NC = trim(process.env.NEXTCLOUD_URL);
const NC_IN_CONTAINER = trim(process.env.NEXTCLOUD_FROM_CONTAINER) || NC;
const USER = process.env.NEXTCLOUD_USER ?? "";
const PASSWORD = process.env.NEXTCLOUD_PASSWORD ?? "";
const PORT = Number(process.env.MCP_PORT ?? 3900);
const CALLBACK_PORT = Number(process.env.CALLBACK_PORT ?? 47134);
const BASE = `http://127.0.0.1:${PORT}`;
const REDIRECT = `http://127.0.0.1:${CALLBACK_PORT}/callback`;
const IMAGE = "nextcloud-mcp-apps:smoke";
const container = `ncmcp-smoke-${process.pid}`;
/** Where the session is kept: the volume an upgrade carries over. */
const volume = `${container}-data`;
/** An empty one, to show that the volume is what holds the session. */
const otherVolume = `${container}-empty`;

if (!NC || !USER || !PASSWORD) {
  console.error("Needs NEXTCLOUD_URL, NEXTCLOUD_USER and NEXTCLOUD_PASSWORD of a throwaway Nextcloud.");
  process.exit(2);
}

let failed = 0;
const ok = (what: string, detail = "") => console.log(`ok   ${what}${detail ? `: ${detail}` : ""}`);
const bad = (what: string, detail: string) => (failed++, console.log(`FAIL ${what}: ${detail}`));
const check = (condition: unknown, what: string, detail = "") => (condition ? ok(what, detail) : bad(what, detail));
const docker = (...args: string[]) => execFileSync("docker", args, { stdio: ["ignore", "pipe", "inherit"] }).toString().trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for the container's /health. `again`: it answered before, so first wait for it to go away. */
async function waitHealthy(again: boolean) {
  const healthy = () => fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
  if (again) {
    for (let i = 0; i < 40 && (await healthy()); i++) await sleep(250);
  }
  for (let i = 0; i < 120; i++) {
    if (await healthy()) return true;
    await sleep(500);
  }
  return false;
}

/** Nextcloud's own page: log in with the account, then allow the access. */
async function signInOnNextcloud(page: Page): Promise<void> {
  await page.getByText("Log in", { exact: true }).click();
  await page.waitForSelector('input[name="user"]', { timeout: 20_000 });
  await page.fill('input[name="user"]', USER);
  await page.fill('input[name="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.getByText("Grant access", { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByText("Grant access", { exact: true }).click();
}

const callback = createServer((_req, res) => res.end("You can close this tab."));
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  if (process.env.SMOKE_SKIP_BUILD !== "1") {
    console.log("building the image…");
    docker("build", "-q", "-t", IMAGE, ".");
  }
  docker("volume", "create", volume);
  docker("volume", "create", otherVolume);
  /** A container of the image on a volume, published on the port. */
  const start = (name: string, data: string) =>
    docker(
      "run",
      "-d",
      "--name",
      name,
      "-p",
      `127.0.0.1:${PORT}:3000`,
      "-v",
      `${data}:/data`,
      "-e",
      `PUBLIC_URL=${BASE}/mcp`,
      "-e",
      `NEXTCLOUD_URL=${NC_IN_CONTAINER}`,
      "-e",
      "MCP_DANGEROUSLY_ALLOW_INSECURE_ISSUER_URL=true",
      IMAGE,
    );
  start(container, volume);
  check(await waitHealthy(false), "container with a new /data volume is up", `${BASE}/health`);

  await new Promise<void>((r) => callback.listen(CALLBACK_PORT, "127.0.0.1", () => r()));

  // The official client, as Claude or ChatGPT would: discovery, registration, the code exchange.
  let authUrl: URL | undefined;
  let verifier = "";
  let info: Record<string, string> | undefined;
  let tokens: Record<string, unknown> | undefined;
  let discovery: Parameters<NonNullable<OAuthClientProvider["saveDiscoveryState"]>>[0] | undefined;
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return REDIRECT;
    },
    get clientMetadata() {
      return { client_name: "Image smoke test", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
    },
    clientInformation: () => info as never,
    saveClientInformation: (i) => void (info = i as never),
    tokens: () => tokens as never,
    saveTokens: (t) => void (tokens = t as never),
    redirectToAuthorization: (url) => void (authUrl = url),
    saveCodeVerifier: (v) => void (verifier = v),
    codeVerifier: () => verifier,
    // A real client checks on the return that it is the same authorization server as at the redirect.
    discoveryState: () => discovery,
    saveDiscoveryState: (state) => void (discovery = state),
  };
  const url = new URL(`${BASE}/mcp`);
  const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
  let refused = false;
  try {
    await new Client({ name: "smoke", version: "1.0.0" }).connect(first);
  } catch (err) {
    refused = err instanceof UnauthorizedError;
  }
  check(refused && Boolean(authUrl), "a client without a token is refused and told where to sign in", authUrl?.origin ?? "");

  // The sign-in page: no token needed. Its button names Nextcloud's page, which this machine
  // reaches under NEXTCLOUD_URL.
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const signIn = await fetch(authUrl!);
  const html = await signIn.text();
  check(signIn.ok && /<a class="button primary" href="[^"]+\/login\/v2\/flow\//.test(html) && !/<script/i.test(html), "the sign-in page names Nextcloud's page and has no script");
  await page.goto(authUrl!.toString());
  const loginUrl = (await page.locator('a.button:has-text("Sign in with Nextcloud")').getAttribute("href"))!;
  const popup = await context.newPage();
  await popup.goto(NC_IN_CONTAINER === NC ? loginUrl : loginUrl.replace(NC_IN_CONTAINER, NC));
  await signInOnNextcloud(popup);
  await page.waitForURL(`${REDIRECT}**`, { timeout: 30_000 });
  const landed = new URL(page.url());
  check(landed.searchParams.get("code") && landed.searchParams.get("iss") === BASE, "Login Flow v2 in the browser lands back on the client with a code");
  await context.close();
  await first.finishAuth(landed.searchParams);
  check(typeof tokens?.access_token === "string", "the code is exchanged for tokens");

  const connect = async () => {
    const client = new Client({ name: "smoke", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
    return client;
  };
  /** Whether a token lets a request in. */
  const statusWith = async (token: string) =>
    (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
    ).status;
  let client = await connect();
  const { tools } = await client.listTools();
  // Eleven tools for the model, three views, and the tool the open view calls.
  const names = tools.map((t) => t.name);
  const expected = ["nextcloud_workspace_metadata", "nextcloud_list_events", "nextcloud_create_event", "nextcloud_list_reminders", "nextcloud_manage_calendar", "nextcloud_show_agenda", "nextcloud_show_calendar", "nextcloud_show_reminders"];
  const missing = expected.filter((n) => !names.includes(n));
  check(names.length === 15 && names.every((n) => n.startsWith("nextcloud_")) && missing.length === 0, `tools (${names.length})`, missing.length ? `missing ${missing.join(", ")}` : "11 for the model, 3 views, 1 for the open view");
  const resource = await client.readResource({ uri: "ui://nextcloud/app.html" });
  const view = (resource.contents[0] as { text?: string; mimeType?: string }) ?? {};
  check((view.text?.length ?? 0) > 10_000 && view.mimeType?.startsWith("text/html"), "the view resource", `${(view.text ?? "").length} chars, ${view.mimeType}`);
  const metadata = await client.callTool({ name: "nextcloud_workspace_metadata", arguments: {} });
  check(!metadata.isError, "nextcloud_workspace_metadata", JSON.stringify(metadata.content).includes("quickLookup") ? "calendars listed" : "no calendars in the answer");
  const agenda = await client.callTool({ name: "nextcloud_show_agenda", arguments: {} });
  check(!agenda.isError && (agenda.structuredContent as { view?: string })?.view === "agenda", "nextcloud_show_agenda", `view=${(agenda.structuredContent as { view?: string })?.view}`);
  await client.close();

  // The container goes and comes back: the session is in /data, not in the container.
  docker("restart", container);
  check(await waitHealthy(true), "the container restarted", "");
  client = await connect();
  const after = await client.callTool({ name: "nextcloud_workspace_metadata", arguments: {} });
  check(!after.isError, "after the restart: the same session still works");
  await client.close();
  const refreshed = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: String(tokens!.refresh_token), client_id: info!.client_id! }),
  });
  const fresh = (await refreshed.json()) as { access_token?: string; error?: string };
  check(refreshed.ok && (await statusWith(fresh.access_token ?? "")) === 200, "after the restart: the refresh token still renews the session", fresh.error ?? "");
  const token = String(fresh.access_token);

  // What an image upgrade does: a new container, the same volume.
  docker("rm", "-f", container);
  start(container, volume);
  check((await waitHealthy(true)) && (await statusWith(token)) === 200, "a new container on the same /data volume: the session is there");
  // The volume is where it is: nothing else kept it.
  const stranger = `${container}-empty`;
  docker("rm", "-f", container);
  start(stranger, otherVolume);
  check((await waitHealthy(true)) && (await statusWith(token)) === 401, "a container on another volume: no session");

  // Back on the volume with the session, to end the grant: that deletes its app password in the Nextcloud.
  docker("rm", "-f", stranger);
  start(container, volume);
  await waitHealthy(true);
  const revoked = await fetch(`${BASE}/oauth/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, client_id: info!.client_id! }),
  });
  check(revoked.ok && (await statusWith(token)) === 401, "the grant ended: its token lets nobody in");
} catch (err) {
  bad("smoke", (err as Error).message);
} finally {
  await browser?.close();
  callback.close();
  for (const name of [container, `${container}-empty`]) {
    try {
      docker("rm", "-f", name);
    } catch {
      // it never ran
    }
  }
  try {
    docker("volume", "rm", volume, otherVolume);
    ok("containers and volumes removed");
  } catch (err) {
    bad("cleaning up", (err as Error).message);
  }
}
console.log(failed ? `${failed} failed` : "All checks passed.");
process.exit(failed ? 1 : 0);
