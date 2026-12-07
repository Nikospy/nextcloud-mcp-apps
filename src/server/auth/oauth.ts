/**
 * OAuth 2.1 authorization server for MCP clients (Claude, ChatGPT, Claude Code, Cursor …).
 *
 * The user signs in to Nextcloud on our authorize page, through Login Flow v2 or with an app
 * password; we keep that app password for them and hand the client our own short-lived access
 * token plus a rotating refresh token.
 *
 * Implements: RFC 8414 metadata, RFC 9728 protected resource metadata (via the SDK router),
 * RFC 7591 dynamic client registration, client ID metadata documents (URL client_id),
 * authorization code + PKCE S256 only, RFC 8707 resource binding, RFC 9207 `iss` in the redirect,
 * refresh token rotation with reuse detection, RFC 7009 revocation.
 *
 * The previous server answered on /mcp/streamable as well as on /mcp: that path is an alias here,
 * and is accepted wherever the resource is named.
 */
import { createHash, randomBytes } from "node:crypto";
import { mcpAuthMetadataRouter } from "@modelcontextprotocol/express";
import { type AuthInfo, OAuthError, OAuthErrorCode, type OAuthMetadata, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import type { Config } from "../config.js";
import type { ToolContext } from "../context.js";
import { logger } from "../logger.js";
import { NextcloudClient } from "../nextcloud/client.js";
import { publicFetch } from "./netguard.js";
import { deleteAppPassword, type LoginFlow, NextcloudLoginError, normalizeInstanceUrl, pollLoginFlow, probeInstance, type SignedIn, signInWithAppPassword, startLoginFlow } from "./nextcloud-login.js";
import { renderAddress, renderExpired, renderMessage, renderWaiting } from "./page.js";
import { type AuthStore, type ClientRecord, type Grant, hash, randomToken, safeEqual } from "./store.js";

export interface OAuthOptions {
  config: Config;
  store: AuthStore;
  /** Public URL of the MCP endpoint, e.g. https://mcp.example.com/mcp. */
  publicUrl: string;
  /** Single-instance mode: every user signs in to this Nextcloud. Null: the user enters an address. */
  fixedInstance: string | null;
  /** Multi-instance mode: also accept Nextcloud addresses on private networks. */
  allowPrivateInstances: boolean;
  /** Local testing: http issuer and http client metadata URLs. */
  insecure: boolean;
  accessTtlSec?: number;
  refreshTtlSec?: number;
  /** How long a login flow is waited for. Default: as long as Nextcloud keeps it. */
  flowTtlMs?: number;
  /** How Nextcloud is reached. Default: directly for one instance or with private networks allowed, else only public addresses. Tests pass a stand-in. */
  reachNextcloud?: typeof fetch;
}

const SCOPE = "nextcloud";
const PENDING_TTL = 15 * 60_000;
const CODE_TTL = 60_000;
/** The path the previous server answered on, kept as an alias of /mcp. */
export const MCP_ALIAS = "/mcp/streamable";

interface Pending {
  client: ClientRecord;
  redirectUri: string;
  state: string | undefined;
  codeChallenge: string;
  resource: string;
  scope: string;
  expiresAt: number;
  attempts: number;
  /** The Nextcloud the user signs in to; empty until the user named one. */
  instance: string;
  /** The sign-in in progress on Nextcloud's own page. */
  flow: LoginFlow | null;
  /** The authorize request as it came, to start over from the expired page. */
  restartQuery: string;
}

interface Code {
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  expiresAt: number;
  used: boolean;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const BAD_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:"]);

/** https anywhere, http only on loopback (RFC 8252), or a private-use app scheme. */
export function isAllowedRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
  return !BAD_SCHEMES.has(url.protocol) && /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/** Exact match, except that loopback redirects may use any port (RFC 8252 §7.3). */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return a.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname && a.protocol === b.protocol && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const trim = (url: string) => url.replace(/#.*$/, "").replace(/\/$/, "");

/** Fixed-window limiter per key. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { n: 1, reset: now + windowMs });
      return true;
    }
    h.n++;
    return h.n <= max;
  };
}

export function createOAuth(opts: OAuthOptions) {
  const { store, config } = opts;
  const accessTtl = opts.accessTtlSec ?? 3600;
  const refreshTtl = opts.refreshTtlSec ?? 30 * 86400;
  const flowTtl = opts.flowTtlMs;
  const resourceUrl = new URL(opts.publicUrl);
  const resource = resourceUrl.toString();
  const base = resource.replace(/\/mcp\/?$/, "").replace(/\/$/, "");
  const issuer = base;
  const aliasResource = `${base}${MCP_ALIAS}`;
  const instanceFetch: typeof fetch = opts.reachNextcloud ?? (opts.fixedInstance || opts.allowPrivateInstances ? fetch : publicFetch);

  const metadata: OAuthMetadata = {
    issuer,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  } as OAuthMetadata;

  const pending = new Map<string, Pending>();
  const codes = new Map<string, Code>();
  const cimdCache = new Map<string, { client: ClientRecord; expiresAt: number }>();
  const registerLimit = limiter(30, 60 * 60_000);
  const signInLimit = limiter(20, 10 * 60_000);
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, p] of pending) if (p.expiresAt < now) pending.delete(k);
    for (const [k, c] of codes) if (c.expiresAt < now) codes.delete(k);
    for (const [k, c] of cimdCache) if (c.expiresAt < now) cimdCache.delete(k);
  }, 60_000);
  sweep.unref();

  // ---------------------------------------------------------------- clients

  async function clientFromMetadataDocument(clientId: string): Promise<ClientRecord | undefined> {
    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;
    const url = new URL(clientId);
    if (url.protocol !== "https:" && !opts.insecure) return undefined;
    const response = await (opts.insecure ? fetch : publicFetch)(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`client metadata document answered HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > 64_000) throw new Error("client metadata document is too large");
    const doc = JSON.parse(text) as { client_id?: string; client_name?: string; client_uri?: string; redirect_uris?: unknown; token_endpoint_auth_method?: string };
    if (doc.client_id !== clientId) throw new Error("client_id in the document does not match its URL");
    const redirects = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter((u): u is string => typeof u === "string" && isAllowedRedirect(u)) : [];
    if (!redirects.length) throw new Error("client metadata document has no usable redirect_uris");
    if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none") throw new Error("only public clients (token_endpoint_auth_method none) are supported for metadata documents");
    const client: ClientRecord = {
      client_id: clientId,
      client_name: typeof doc.client_name === "string" ? doc.client_name.slice(0, 100) : url.host,
      client_uri: typeof doc.client_uri === "string" ? doc.client_uri : undefined,
      redirect_uris: redirects,
      token_endpoint_auth_method: "none",
      created: Date.now(),
    };
    cimdCache.set(clientId, { client, expiresAt: Date.now() + 10 * 60_000 });
    return client;
  }

  async function findClient(clientId: string | undefined): Promise<ClientRecord | undefined> {
    if (!clientId) return undefined;
    if (/^https?:\/\//i.test(clientId)) {
      try {
        return await clientFromMetadataDocument(clientId);
      } catch (err) {
        logger.warn("client metadata document rejected", { client: clientId, error: (err as Error).message });
        return undefined;
      }
    }
    return store.getClient(clientId);
  }

  /** Client authentication at the token and revocation endpoints. */
  async function authenticateClient(req: Request): Promise<ClientRecord> {
    let id = String(req.body?.client_id ?? "");
    let secret = req.body?.client_secret !== undefined ? String(req.body.client_secret) : undefined;
    const basic = req.headers.authorization?.match(/^Basic\s+(.+)$/i);
    if (basic) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const i = decoded.indexOf(":");
      id = decodeURIComponent(decoded.slice(0, i));
      secret = decodeURIComponent(decoded.slice(i + 1));
    }
    const client = await findClient(id);
    if (!client) throw new OAuthError(OAuthErrorCode.InvalidClient, "Unknown client");
    if (client.client_secret_hash) {
      if (!secret || !safeEqual(hash(secret), client.client_secret_hash)) throw new OAuthError(OAuthErrorCode.InvalidClient, "Client authentication failed");
    }
    return client;
  }

  // ---------------------------------------------------------------- per-user Nextcloud context

  const clients = new Map<string, NextcloudClient>();

  /** ToolContext for a grant: the user's Nextcloud and app password. */
  function contextFor(grantId: string): ToolContext | undefined {
    const grant = store.getGrant(grantId);
    if (!grant) return undefined;
    let client = clients.get(grantId);
    if (!client) {
      const appPassword = store.decrypt(grant.tokenEnc);
      const guarded: typeof fetch = async (input, init) => {
        const response = await instanceFetch(input, init);
        // A revoked app password: confirm with a cheap call, then drop the grant so the client signs in again.
        if (response.status === 401) void confirmRevoked(grantId, grant);
        return response;
      };
      client = new NextcloudClient(grant.instanceUrl, grant.user.username, appPassword, { fetchImpl: guarded, timezone: config.timezone });
      if (clients.size > 500) clients.delete(clients.keys().next().value!);
      clients.set(grantId, client);
    }
    return { client, config: { ...config, nextcloudUrl: grant.instanceUrl } };
  }

  /**
   * Ends a grant. Its tokens stop working at once; then its app password is deleted in
   * Nextcloud (best effort: a grant that is gone here must not live on there).
   */
  async function endGrant(grantId: string): Promise<void> {
    const grant = store.getGrant(grantId);
    clients.delete(grantId);
    store.revokeGrant(grantId);
    if (grant) await deleteAppPassword(grant.instanceUrl, grant.user.username, store.decrypt(grant.tokenEnc), instanceFetch);
  }

  /** Whether an app password still works: one request with it. Null when Nextcloud could not be asked. */
  async function passwordStatus(grant: Grant): Promise<number | null> {
    try {
      const check = await instanceFetch(`${grant.instanceUrl}/remote.php/dav/`, {
        method: "PROPFIND",
        headers: { Authorization: `Basic ${Buffer.from(`${grant.user.username}:${store.decrypt(grant.tokenEnc)}`).toString("base64")}`, Depth: "0" },
        signal: AbortSignal.timeout(10_000),
      });
      return check.status;
    } catch {
      return null;
    }
  }

  async function confirmRevoked(grantId: string, grant: Grant) {
    try {
      const check = await instanceFetch(`${grant.instanceUrl}/remote.php/dav/`, {
        method: "PROPFIND",
        headers: { Authorization: `Basic ${Buffer.from(`${grant.user.username}:${store.decrypt(grant.tokenEnc)}`).toString("base64")}`, Depth: "0" },
        signal: AbortSignal.timeout(10_000),
      });
      if (check.status === 401) {
        logger.info("Nextcloud app password revoked, dropping grant", { grant: grantId.slice(0, 6) });
        await endGrant(grantId);
      }
    } catch {
      // network trouble is not revocation
    }
  }

  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const record = store.findToken(token, "access");
      if (!record || !store.getGrant(record.grantId)) throw new OAuthError(OAuthErrorCode.InvalidToken, "The access token is invalid or expired");
      store.touchGrant(record.grantId);
      return {
        token,
        clientId: record.clientId,
        scopes: record.scope.split(" ").filter(Boolean),
        expiresAt: Math.floor(record.expiresAt / 1000),
        resource: new URL(record.resource),
        extra: { grantId: record.grantId },
      };
    },
  };

  // ---------------------------------------------------------------- HTTP

  const router: Router = express.Router();
  const form = express.urlencoded({ extended: false, limit: "16kb" });
  const json = express.json({ limit: "64kb" });
  const noStore = (_req: Request, res: Response, next: NextFunction) => {
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
    next();
  };
  // Public endpoints for browser-based clients. No cookies are involved, so any origin is fine.
  const cors = (req: Request, res: Response, next: NextFunction) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  };
  const oauthError = (res: Response, err: unknown) => {
    if (err instanceof OAuthError) {
      res.status(err.code === OAuthErrorCode.InvalidClient ? 401 : 400).json(err.toResponseObject());
      return;
    }
    logger.error("OAuth endpoint failed", { error: (err as Error).message });
    res.status(500).json({ error: "server_error", error_description: "Internal error" });
  };

  router.use("/.well-known", cors);
  router.use(mcpAuthMetadataRouter({ oauthMetadata: metadata, resourceServerUrl: resourceUrl, resourceName: "Nextcloud", scopesSupported: [SCOPE] }));
  // Some clients look up the authorization server metadata under the issuer's path or as OpenID configuration.
  router.get(["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server/mcp"], (_req, res) => void res.json(metadata));
  // A client that came through the alias path looks the resource up under that path.
  router.get(`/.well-known/oauth-protected-resource${MCP_ALIAS}`, (_req, res) =>
    void res.json({ resource: aliasResource, authorization_servers: [issuer], scopes_supported: [SCOPE], resource_name: "Nextcloud" }),
  );

  router.options(["/oauth/register", "/oauth/token", "/oauth/revoke"], cors);

  router.post("/oauth/register", cors, json, noStore, (req, res) => {
    const ip = req.ip ?? "?";
    if (!registerLimit(ip)) return void res.status(429).json({ error: "invalid_client_metadata", error_description: "Too many registrations, try again later" });
    if (store.clientCount() > 20_000) store.prune();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const redirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (!redirects.length || redirects.length > 10 || !redirects.every((u) => typeof u === "string" && isAllowedRedirect(u))) {
      return void res.status(400).json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be https, http on localhost, or an app scheme" });
    }
    const method = String(body.token_endpoint_auth_method ?? "client_secret_basic");
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
      return void res.status(400).json({ error: "invalid_client_metadata", error_description: `token_endpoint_auth_method ${method} is not supported` });
    }
    const grants = Array.isArray(body.grant_types) ? (body.grant_types as string[]) : ["authorization_code", "refresh_token"];
    if (!grants.includes("authorization_code")) return void res.status(400).json({ error: "invalid_client_metadata", error_description: "authorization_code grant is required" });
    const secret = method === "none" ? undefined : randomToken();
    const client: ClientRecord = {
      client_id: randomToken(18),
      client_secret_hash: secret ? hash(secret) : undefined,
      client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : undefined,
      client_uri: typeof body.client_uri === "string" ? body.client_uri : undefined,
      redirect_uris: redirects as string[],
      token_endpoint_auth_method: method as ClientRecord["token_endpoint_auth_method"],
      created: Date.now(),
    };
    store.addClient(client);
    res.status(201).json({
      client_id: client.client_id,
      client_id_issued_at: Math.floor(client.created / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      scope: SCOPE,
    });
  });

  /** Whether a `resource` named by the client is this server: the canonical path or its alias. */
  const isThisResource = (named: string | undefined) => named === undefined || trim(named) === trim(resource) || trim(named) === trim(aliasResource);

  function redirectWith(res: Response, redirectUri: string, params: Record<string, string | undefined>) {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries({ ...params, iss: issuer })) if (v !== undefined) url.searchParams.set(k, v);
    res.redirect(302, url.toString());
  }

  function sendPage(res: Response, html: string, redirectUri?: string, status = 200) {
    // form-action must allow the final redirect target: browsers apply it to redirects after a form post.
    let target = "";
    if (redirectUri) {
      const u = new URL(redirectUri);
      target = u.protocol === "https:" || u.protocol === "http:" ? ` ${u.origin}` : ` ${u.protocol}`;
    }
    res
      .status(status)
      .set({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${target}; frame-ancestors 'none'; base-uri 'none'`,
        "X-Frame-Options": "DENY",
        // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on the form post,
        // which the SDK's DNS-rebinding check rejects. Nothing leaks to the client's redirect target.
        "Referrer-Policy": "same-origin",
        "Cache-Control": "no-store",
      })
      .send(html);
  }

  const clientName = (p: Pending) => p.client.client_name || (new URL(p.redirectUri).host || "the application");

  function page(id: string, p: Pending, extra: { error?: string; instance?: string; username?: string; passwordOpen?: boolean } = {}): string {
    return renderAddress({
      pendingId: id,
      fixedInstance: opts.fixedInstance,
      instance: p.instance || extra.instance || "",
      clientName: clientName(p),
      redirectHost: hostOf(p.redirectUri),
      username: extra.username ?? "",
      error: extra.error ?? "",
      passwordOpen: Boolean(extra.passwordOpen),
    });
  }

  /** The waiting page for a sign-in in progress on Nextcloud's own page. It comes back by itself. */
  function waitingPage(id: string, p: Pending, extra: { error?: string; username?: string; passwordOpen?: boolean } = {}, first = false): string {
    return renderWaiting({
      pendingId: id,
      fixedInstance: opts.fixedInstance,
      instance: p.instance,
      loginUrl: p.flow?.login ?? "",
      clientName: clientName(p),
      redirectHost: hostOf(p.redirectUri),
      username: extra.username,
      error: extra.error,
      passwordOpen: extra.passwordOpen,
      pollUrl: `/oauth/poll?pending=${encodeURIComponent(id)}`,
      refresh: first ? "poll" : "reload",
    });
  }

  function newPending(client: ClientRecord, q: Record<string, string | undefined>, restartQuery: string): { id: string; p: Pending } {
    const id = randomToken(18);
    if (pending.size > 10_000) pending.delete(pending.keys().next().value!);
    const p: Pending = {
      client,
      redirectUri: q.redirect_uri ?? client.redirect_uris[0]!,
      state: q.state,
      codeChallenge: q.code_challenge!,
      resource,
      scope: SCOPE,
      expiresAt: Date.now() + PENDING_TTL,
      attempts: 0,
      instance: opts.fixedInstance ?? "",
      flow: null,
      restartQuery,
    };
    pending.set(id, p);
    return { id, p };
  }

  /** Starts the sign-in on Nextcloud's page. The pending entry then lasts as long as Nextcloud keeps the flow. */
  async function startFlow(p: Pending): Promise<void> {
    p.flow = await startLoginFlow(p.instance, clientName(p), instanceFetch, flowTtl);
    p.expiresAt = p.flow.expiresAt;
  }

  /** The grant for a signed-in user, replacing (and ending) their previous one for this client. */
  async function grantFor(p: Pending, signedIn: SignedIn): Promise<string> {
    // Reconnecting replaces the previous grant and deletes its app password in Nextcloud.
    const previous = store.findGrant(p.client.client_id, p.instance, signedIn.identity.id);
    if (previous) await endGrant(previous.id);
    const grantId = randomToken(18);
    store.addGrant({
      id: grantId,
      clientId: p.client.client_id,
      instanceUrl: p.instance,
      tokenEnc: store.encrypt(signedIn.appPassword),
      user: signedIn.identity,
      created: Date.now(),
      lastUsed: Date.now(),
    });
    return grantId;
  }

  /** Signs the user in and sends the client back with a code. */
  async function finish(res: Response, id: string, p: Pending, signedIn: SignedIn) {
    pending.delete(id);
    const grantId = await grantFor(p, signedIn);
    const code = randomBytes(32).toString("base64url");
    codes.set(hash(code), { grantId, clientId: p.client.client_id, redirectUri: p.redirectUri, codeChallenge: p.codeChallenge, resource: p.resource, scope: p.scope, expiresAt: Date.now() + CODE_TTL, used: false });
    logger.info("OAuth grant created", { client: p.client.client_name ?? p.client.client_id.slice(0, 8), instance: new URL(p.instance).host });
    redirectWith(res, p.redirectUri, { code, state: p.state });
  }

  router.get("/oauth/authorize", async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const client = await findClient(q.client_id);
    if (!client) return sendPage(res, renderMessage("Unknown application", "This sign-in link comes from an application this server does not know. Start the connection again from your assistant."), undefined, 400);
    const redirectUri = q.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
    if (!redirectUri || !client.redirect_uris.some((r) => redirectMatches(r, redirectUri))) {
      return sendPage(res, renderMessage("Invalid sign-in link", "The return address of this sign-in link is not registered for the application."), undefined, 400);
    }
    if (q.response_type !== "code") return redirectWith(res, redirectUri, { error: "unsupported_response_type", state: q.state });
    if (!q.code_challenge || q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) {
      return redirectWith(res, redirectUri, { error: "invalid_request", error_description: "PKCE with code_challenge_method=S256 is required", state: q.state });
    }
    if (!isThisResource(q.resource)) {
      return redirectWith(res, redirectUri, { error: "invalid_target", error_description: `resource must be ${resource}`, state: q.state });
    }
    const { id, p } = newPending(client, { ...q, redirect_uri: redirectUri, code_challenge: q.code_challenge }, req.originalUrl);
    if (!opts.fixedInstance) return sendPage(res, page(id, p), redirectUri);
    // Single-instance mode: the sign-in on Nextcloud starts at once.
    try {
      await startFlow(p);
    } catch (err) {
      logger.warn("Nextcloud login flow did not start", { error: (err as Error).message });
      return sendPage(res, renderMessage("Nextcloud could not be reached", "The sign-in on Nextcloud could not be started. Try again in a moment."), undefined, 502);
    }
    sendPage(res, waitingPage(id, p, {}, true), redirectUri);
  });

  /** The address the user typed: checked, then the sign-in on Nextcloud starts. */
  router.post("/oauth/authorize", form, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const id = body.pending ?? "";
    const p = pending.get(id);
    if (!p || p.expiresAt < Date.now()) {
      return sendPage(res, renderMessage("Sign-in expired", "This sign-in page has expired. Start the connection again from your assistant."), undefined, 400);
    }
    if (body.action === "deny") {
      pending.delete(id);
      return redirectWith(res, p.redirectUri, { error: "access_denied", error_description: "The user cancelled the sign-in", state: p.state });
    }
    if (!signInLimit(req.ip ?? "?") || ++p.attempts > 10) {
      pending.delete(id);
      return sendPage(res, renderMessage("Too many attempts", "Wait a few minutes, then start the connection again from your assistant."), undefined, 429);
    }

    try {
      if (!opts.fixedInstance) {
        p.instance = normalizeInstanceUrl(body.instance ?? p.instance);
        await probeInstance(p.instance, instanceFetch);
      }
      if (body.action === "flow") {
        await startFlow(p);
        // The waiting page reloads by itself: send the browser there with a GET, so that no form is posted again.
        return res.redirect(303, `/oauth/poll?pending=${encodeURIComponent(id)}`);
      }
      if (body.method === "password") {
        const signedIn = await signInWithAppPassword(p.instance, { username: body.username ?? "", appPassword: body.app_password ?? "" }, instanceFetch);
        return finish(res, id, p, signedIn);
      }
      throw new NextcloudLoginError("This sign-in form is not understood. Start the connection again from your assistant.", "other");
    } catch (err) {
      if (body.action === "flow" && p.flow) {
        // The flow did not start: nothing waits on Nextcloud.
        p.flow = null;
        p.expiresAt = Date.now() + PENDING_TTL;
      }
      const extra = { error: err instanceof NextcloudLoginError ? err.message : "Something went wrong while signing in. Try again.", instance: body.instance, username: body.username, passwordOpen: body.method === "password" };
      if (!(err instanceof NextcloudLoginError)) logger.error("Nextcloud sign-in failed", { error: (err as Error).message });
      // With one instance the sign-in on Nextcloud is already open, or starts again from the page's button: the page waits on.
      if (opts.fixedInstance) return sendPage(res, waitingPage(id, p, extra), p.redirectUri, err instanceof NextcloudLoginError ? 400 : 500);
      return sendPage(res, page(id, p, extra), p.redirectUri, err instanceof NextcloudLoginError ? 400 : 500);
    }
  });

  /** Asks Nextcloud whether the user signed in; the waiting page comes here by itself every two seconds. */
  router.get("/oauth/poll", async (req, res) => {
    const id = String(req.query.pending ?? "");
    const p = pending.get(id);
    if (!p || p.expiresAt < Date.now() || !p.flow) {
      pending.delete(id);
      return sendPage(res, renderExpired(p ? p.restartQuery : ""), undefined, p ? 200 : 400);
    }
    try {
      const signedIn = await pollLoginFlow(p.instance, p.flow, instanceFetch);
      if (!signedIn) return sendPage(res, waitingPage(id, p), p.redirectUri);
      return finish(res, id, p, signedIn);
    } catch (err) {
      logger.warn("Nextcloud login flow check failed", { error: (err as Error).message });
      return sendPage(res, waitingPage(id, p), p.redirectUri);
    }
  });

  router.post("/oauth/token", cors, form, json, noStore, async (req, res) => {
    try {
      const client = await authenticateClient(req);
      const body = (req.body ?? {}) as Record<string, string | undefined>;
      if (body.grant_type === "authorization_code") {
        const key = hash(body.code ?? "");
        const code = codes.get(key);
        if (!code || code.expiresAt < Date.now()) throw new OAuthError(OAuthErrorCode.InvalidGrant, "The authorization code is invalid or expired");
        if (code.used) {
          // A second use of a code: whoever holds the first tokens may not be the user.
          codes.delete(key);
          await endGrant(code.grantId);
          throw new OAuthError(OAuthErrorCode.InvalidGrant, "The authorization code was already used");
        }
        code.used = true;
        if (code.clientId !== client.client_id) throw new OAuthError(OAuthErrorCode.InvalidGrant, "The code was issued to another client");
        if (body.redirect_uri !== undefined && body.redirect_uri !== code.redirectUri) throw new OAuthError(OAuthErrorCode.InvalidGrant, "redirect_uri does not match");
        const verifierValue = body.code_verifier ?? "";
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifierValue) || s256(verifierValue) !== code.codeChallenge) throw new OAuthError(OAuthErrorCode.InvalidGrant, "PKCE verification failed");
        if (!isThisResource(body.resource)) throw new OAuthError("invalid_target", `resource must be ${code.resource}`);
        if (!store.getGrant(code.grantId)) throw new OAuthError(OAuthErrorCode.InvalidGrant, "The grant was revoked");
        const t = store.issueTokens(code.grantId, client.client_id, code.resource, code.scope, accessTtl, refreshTtl);
        return void res.json({ access_token: t.access, token_type: "Bearer", expires_in: t.expiresIn, refresh_token: t.refresh, scope: code.scope });
      }
      if (body.grant_type === "refresh_token") {
        const token = body.refresh_token ?? "";
        const record = store.findToken(token, "refresh");
        if (!record) {
          const stolen = store.wasRotated(token);
          if (stolen) {
            logger.warn("Refresh token reuse, revoking grant", { grant: stolen.slice(0, 6) });
            await endGrant(stolen);
          }
          throw new OAuthError(OAuthErrorCode.InvalidGrant, "The refresh token is invalid or expired");
        }
        if (record.clientId !== client.client_id) throw new OAuthError(OAuthErrorCode.InvalidGrant, "The refresh token was issued to another client");
        if (!store.getGrant(record.grantId)) throw new OAuthError(OAuthErrorCode.InvalidGrant, "The grant was revoked");
        store.rotateRefresh(token);
        const t = store.issueTokens(record.grantId, client.client_id, record.resource, record.scope, accessTtl, refreshTtl);
        return void res.json({ access_token: t.access, token_type: "Bearer", expires_in: t.expiresIn, refresh_token: t.refresh, scope: record.scope });
      }
      throw new OAuthError(OAuthErrorCode.UnsupportedGrantType, "Use authorization_code or refresh_token");
    } catch (err) {
      oauthError(res, err);
    }
  });

  router.post("/oauth/revoke", cors, form, json, noStore, async (req, res) => {
    try {
      await authenticateClient(req);
      const token = String(req.body?.token ?? "");
      // Revoking a refresh token ends the grant (and its app password in Nextcloud); an access token only itself.
      const refresh = store.findToken(token, "refresh") ?? (store.wasRotated(token) ? { grantId: store.wasRotated(token)! } : undefined);
      if (refresh) await endGrant(refresh.grantId);
      else if (token) store.revokeToken(token);
      res.status(200).end();
    } catch (err) {
      oauthError(res, err);
    }
  });

  return { router, verifier, metadata, resourceUrl, aliasResource, contextFor };
}

/** Where the user returns to: "claude.ai", or "127.0.0.1:52341", or the app's scheme. */
function hostOf(redirectUri: string): string {
  const u = new URL(redirectUri);
  if (u.protocol.startsWith("http")) return u.host;
  return `${u.protocol.replace(/:$/, "")} app`;
}
