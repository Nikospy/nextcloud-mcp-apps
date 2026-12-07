/**
 * Signing in to a Nextcloud instance on the user's behalf, during the OAuth authorize step.
 *
 * The main path is Login Flow v2: the user signs in on Nextcloud's own page (two-factor and
 * single sign-on included), grants access there, and Nextcloud issues an app password for this
 * server, which we receive by polling. The user's password never touches this server. Users who
 * cannot go through the flow paste an app password instead
 * (Nextcloud → Settings → Security → Devices & sessions).
 */
import { publicFetch } from "./netguard.js";

/** Nextcloud forgets a login flow after 20 minutes; we give up a little earlier. */
export const LOGIN_FLOW_TTL_MS = 20 * 60_000 - 30_000;

export class NextcloudLoginError extends Error {
  constructor(
    message: string,
    /** credentials: wrong user name or app password; instance: the address; token: a pasted password; other. */
    public readonly kind: "credentials" | "instance" | "token" | "other" = "other",
  ) {
    super(message);
    this.name = "NextcloudLoginError";
  }
}

export interface NextcloudIdentity {
  id: string | null;
  /** The user's login name as Nextcloud reports it: what the app password goes with. */
  username: string;
  name: string;
}

export interface SignedIn {
  appPassword: string;
  identity: NextcloudIdentity;
}

export interface LoginFlow {
  /** Nextcloud's page for the user to sign in on. */
  login: string;
  pollEndpoint: string;
  pollToken: string;
  expiresAt: number;
}

type Fetch = typeof fetch;

const origin = (url: string) => url.replace(/^(https?:\/\/[^/]+).*$/i, "$1");

/** "cloud.example.com" → "https://cloud.example.com": no /index.php, no DAV or login path, no trailing slash. */
export function normalizeInstanceUrl(input: string): string {
  const value = input.trim();
  if (!value) throw new NextcloudLoginError("Enter the address of your Nextcloud.", "instance");
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    throw new NextcloudLoginError(`"${input}" is not a web address.`, "instance");
  }
  if (url.username || url.password) throw new NextcloudLoginError("Leave the user name out of the address.", "instance");
  const path = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/remote\.php(\/.*)?$/i, "")
    .replace(/\/index\.php(\/.*)?$/i, "")
    .replace(/\/login(\/.*)?$/i, "");
  return `${url.protocol}//${url.host}${path}`;
}

interface Reply {
  status: number;
  body: unknown;
}

/** One request to the instance. Never follows a redirect: the address is the user's, and is checked. */
async function call(f: Fetch, url: string, init: RequestInit = {}): Promise<Reply> {
  let response: Response;
  try {
    response = await f(url, { ...init, signal: AbortSignal.timeout(15_000), redirect: "manual" });
  } catch (err) {
    const reason = (err as Error).name === "BlockedAddressError" ? (err as Error).message : `could not connect (${(err as Error).message})`;
    throw new NextcloudLoginError(`Nextcloud at ${origin(url)} is not reachable: ${reason}`, "instance");
  }
  // A redirect shows as a response without a status (fetch's manual mode) or as the 3xx itself;
  // where it leads is for the user to say, since this server does not follow it.
  if (response.status === 0 || (response.status >= 300 && response.status < 400)) throw new NextcloudLoginError(`Nextcloud at ${origin(url)} redirects elsewhere. Enter the address it leads to (usually one starting with https://).`, "instance");
  const text = await response.text();
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

/** Confirms the address is a Nextcloud that is installed. */
export async function probeInstance(base: string, f: Fetch = publicFetch): Promise<{ version: string }> {
  const reply = await call(f, `${base}/status.php`, { headers: { Accept: "application/json" } });
  const status = reply.body as { installed?: boolean; versionstring?: string; version?: string } | undefined;
  if (reply.status !== 200 || !status?.installed) throw new NextcloudLoginError(`${base} does not look like a Nextcloud server.`, "instance");
  return { version: status.versionstring || status.version || "" };
}

const basic = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
const ocs = { "OCS-APIRequest": "true", Accept: "application/json" };

/** Who an app password belongs to. Best effort: what Nextcloud will not say is left out. */
async function whoAmI(base: string, username: string, appPassword: string, f: Fetch): Promise<NextcloudIdentity> {
  try {
    const reply = await call(f, `${base}/ocs/v2.php/cloud/user?format=json`, { headers: { Authorization: basic(username, appPassword), ...ocs } });
    const data = (reply.body as { ocs?: { data?: { id?: string; displayname?: string } } } | undefined)?.ocs?.data;
    if (reply.status === 200 && data) return { id: data.id ?? null, username, name: data.displayname || username };
  } catch {
    // Not knowing the display name is no reason to refuse a working password.
  }
  return { id: null, username, name: username };
}

/** Checks a pasted app password the way the tools will use it: one request to the DAV root. */
export async function signInWithAppPassword(base: string, input: { username: string; appPassword: string }, f: Fetch = publicFetch): Promise<SignedIn> {
  const username = input.username.trim();
  const appPassword = input.appPassword.trim();
  if (!username || !appPassword) throw new NextcloudLoginError("Enter your Nextcloud user name and app password.", "credentials");
  const reply = await call(f, `${base}/remote.php/dav/`, { method: "PROPFIND", headers: { Authorization: basic(username, appPassword), Depth: "0" } });
  if (reply.status === 401) throw new NextcloudLoginError("Wrong user name or app password.", "credentials");
  if (reply.status === 403) throw new NextcloudLoginError("Nextcloud refused this app password for the calendar.", "token");
  if (reply.status !== 207 && reply.status !== 200) throw new NextcloudLoginError(`Nextcloud answered HTTP ${reply.status} to the app password check.`, "other");
  return { appPassword, identity: await whoAmI(base, username, appPassword, f) };
}

/**
 * Starts Login Flow v2. The User-Agent is what Nextcloud shows on its consent page and next to
 * the app password in its settings, so it names the client the user is connecting.
 */
export async function startLoginFlow(base: string, clientName: string, f: Fetch = publicFetch, ttlMs = LOGIN_FLOW_TTL_MS): Promise<LoginFlow> {
  const agent = `${clientName.replace(/[\r\n()]/g, " ").trim().slice(0, 80) || "MCP client"} (nextcloud-mcp-apps)`;
  const reply = await call(f, `${base}/index.php/login/v2`, { method: "POST", headers: { "User-Agent": agent, Accept: "application/json" } });
  const body = reply.body as { poll?: { token?: string; endpoint?: string }; login?: string } | undefined;
  if (reply.status !== 200 && reply.status !== 201) throw new NextcloudLoginError(`Nextcloud did not start the sign-in (HTTP ${reply.status}).`, "other");
  if (!body?.poll?.token || !body.poll.endpoint || !body.login) throw new NextcloudLoginError("Nextcloud did not say where to sign in.", "other");
  // Everything the flow points to must stay on the instance the user named.
  const host = new URL(base).host;
  if ([body.poll.endpoint, body.login].some((url) => new URL(url).host !== host)) {
    throw new NextcloudLoginError("Nextcloud's sign-in points to another host than the address given.", "other");
  }
  return { login: body.login, pollEndpoint: body.poll.endpoint, pollToken: body.poll.token, expiresAt: Date.now() + ttlMs };
}

/** Asks Nextcloud whether the user has signed in yet. Null: not yet. */
export async function pollLoginFlow(base: string, flow: LoginFlow, f: Fetch = publicFetch): Promise<SignedIn | null> {
  const reply = await call(f, flow.pollEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ token: flow.pollToken }).toString(),
  });
  // 404 is "not yet". It is also what Nextcloud answers for a flow it has forgotten, which is why the flow's age is kept here.
  if (reply.status === 404) return null;
  if (reply.status !== 200) throw new NextcloudLoginError(`Nextcloud did not answer the sign-in check (HTTP ${reply.status}).`, "other");
  const body = reply.body as { server?: string; loginName?: string; appPassword?: string } | undefined;
  if (!body?.appPassword || !body.loginName) throw new NextcloudLoginError("Nextcloud did not hand out an app password.", "other");
  return { appPassword: body.appPassword, identity: await whoAmI(base, body.loginName, body.appPassword, f) };
}

/**
 * Deletes an app password in Nextcloud, best effort: the request is authenticated with that very
 * password, which is how Nextcloud lets an app revoke itself.
 */
export async function deleteAppPassword(base: string, username: string, appPassword: string, f: Fetch = publicFetch): Promise<void> {
  await call(f, `${base}/ocs/v2.php/core/apppassword`, { method: "DELETE", headers: { Authorization: basic(username, appPassword), ...ocs } }).catch(() => undefined);
}
