/**
 * Streamable HTTP transport, stateless: a fresh McpServer per request, on /mcp and on
 * /mcp/streamable (the path the previous server answered on, kept as an alias).
 *
 * Who the request acts as:
 * - `Authorization: Bearer <MCP_AUTH_TOKEN>` (or API_TOKEN, its old name) → the shared account.
 * - an OAuth access token (when PUBLIC_URL is set) → the Nextcloud account the user signed in with.
 * - no MCP_AUTH_TOKEN and no OAuth → the shared account without auth (local use only).
 * Anything else gets 401, with an OAuth challenge when OAuth is on.
 */
import { timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { createMcpExpressApp, getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { NextFunction, Request, Response } from "express";
import type { Config } from "./config.js";
import type { ToolContext } from "./context.js";
import { loadUiHtml } from "./apps/register.js";
import { MCP_ALIAS, createOAuth } from "./auth/oauth.js";
import { AuthStore } from "./auth/store.js";
import { logger } from "./logger.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

function sameToken(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function startHttp(config: Config, shared: ToolContext | undefined): Promise<Server> {
  const app = createMcpExpressApp({
    host: config.host,
    ...(config.allowedHosts.length ? { allowedHosts: config.allowedHosts } : {}),
  });
  // Client IPs (for sign-in rate limits) from a reverse proxy or tunnel on a private network.
  app.set("trust proxy", process.env.TRUST_PROXY ?? "loopback, linklocal, uniquelocal");

  const oauth = config.oauth.enabled
    ? createOAuth({
        config,
        store: new AuthStore(config.oauth.dataDir, config.oauth.secret || undefined),
        publicUrl: config.publicUrl,
        fixedInstance: config.nextcloudUrl || null,
        allowPrivateInstances: config.oauth.allowPrivateInstances,
        insecure: config.oauth.insecure,
      })
    : undefined;
  if (oauth) app.use(oauth.router);
  const metadataUrl = oauth ? getOAuthProtectedResourceMetadataUrl(oauth.resourceUrl) : "";
  const oauthBearer = oauth ? requireBearerAuth({ verifier: oauth.verifier, resourceMetadataUrl: metadataUrl, expectedResource: oauth.resourceUrl }) : undefined;

  // CORS for browser-based clients (MCP Inspector, web hosts). Off unless CORS_ORIGINS is set.
  const corsOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  if (corsOrigins.length) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const origin = req.headers.origin;
      if (origin && (corsOrigins.includes("*") || corsOrigins.includes(origin))) {
        res.setHeader("Access-Control-Allow-Origin", corsOrigins.includes("*") ? "*" : origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID");
        res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
      }
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
      next();
    });
  }

  // The view bundle is read once: every request builds a fresh server around it.
  const html = loadUiHtml();

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", name: "nextcloud-mcp-apps", version: VERSION });
  });

  /**
   * Auth: `Authorization: Bearer <MCP_AUTH_TOKEN>`. Clients that cannot send headers may
   * use /mcp/<token> instead when ALLOW_TOKEN_IN_PATH=true (the token then appears in
   * proxy logs, so prefer the header).
   */
  const allowPathToken = process.env.ALLOW_TOKEN_IN_PATH === "true";
  const auth = (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization ?? "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const pathToken = allowPathToken ? String(req.params.token ?? "") : "";
    if (shared && config.authToken && ((bearer && sameToken(bearer, config.authToken)) || (pathToken && sameToken(pathToken, config.authToken)))) {
      res.locals.ctx = shared;
      return next();
    }
    if (oauth && oauthBearer) {
      return oauthBearer(req, res, () => {
        const ctx = oauth.contextFor(String(req.auth?.extra?.grantId ?? ""));
        if (!ctx) {
          res
            .status(401)
            .set("WWW-Authenticate", `Bearer error="invalid_token", error_description="Sign in again", resource_metadata="${metadataUrl}"`)
            .json({ error: "invalid_token", error_description: "Sign in again" });
          return;
        }
        res.locals.ctx = ctx;
        next();
      });
    }
    if (shared && !config.authToken) {
      res.locals.ctx = shared;
      return next();
    }
    res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
  };

  const handle = async (req: Request, res: Response) => {
    const server = createServer(res.locals.ctx as ToolContext, html);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const started = Date.now();
    const rpc = (req.body ?? {}) as { method?: string; params?: { name?: string } };
    const what = rpc.params?.name ?? rpc.method ?? "request";
    let answered = false;
    res.on("finish", () => {
      answered = true;
      logger.debug("MCP request answered", { what, status: res.statusCode, ms: Date.now() - started });
    });
    res.on("close", () => {
      // A client that gave up says so only by closing: that is the first sign of a stalled answer.
      if (!answered) logger.warn("MCP request closed before it was answered", { what, ms: Date.now() - started });
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error("MCP request failed", { error: (err as Error).message });
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  };

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null });
  };

  app.post("/mcp", auth, handle);
  app.get("/mcp", auth, methodNotAllowed);
  app.delete("/mcp", auth, methodNotAllowed);
  // The previous server's path: an alias of /mcp, for clients that still have it configured.
  app.post(MCP_ALIAS, auth, handle);
  app.get(MCP_ALIAS, auth, methodNotAllowed);
  app.delete(MCP_ALIAS, auth, methodNotAllowed);
  if (allowPathToken) {
    app.post("/mcp/:token", auth, handle);
    app.get("/mcp/:token", auth, methodNotAllowed);
  }

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(config.port, config.host, () => resolve(s));
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : config.port;
  logger.info("nextcloud-mcp-apps listening", {
    url: `http://${config.host}:${port}/mcp`,
    auth: [shared && config.authToken && "bearer", oauth && "oauth", shared && !config.authToken && !oauth && "none"].filter(Boolean).join("+") || "none",
    nextcloud: config.nextcloudUrl || "entered by each user",
    ...(oauth ? { publicUrl: config.publicUrl } : {}),
  });
  if (oauth && shared && !config.authToken) logger.warn("NEXTCLOUD_APP_PASSWORD is set but unused: with OAuth on, the shared account needs MCP_AUTH_TOKEN.");
  if (!oauth && !config.authToken && !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
    logger.warn("MCP_AUTH_TOKEN is not set while listening on a public interface: anyone who can reach this port can use the shared Nextcloud account.");
  }
  return server;
}
