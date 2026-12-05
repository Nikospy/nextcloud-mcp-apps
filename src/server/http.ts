/**
 * Streamable HTTP transport, stateless: a fresh McpServer per request.
 *
 * Who the request acts as:
 * - `Authorization: Bearer <MCP_AUTH_TOKEN>` → the shared account (NEXTCLOUD_URL + NEXTCLOUD_USER).
 * - no MCP_AUTH_TOKEN → the shared account without auth (local use only).
 * Anything else gets 401.
 */
import { timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { NextFunction, Request, Response } from "express";
import type { Config } from "./config.js";
import type { ToolContext } from "./context.js";
import { loadUiHtml } from "./apps/register.js";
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
  // Client IPs from a reverse proxy or tunnel on a private network.
  app.set("trust proxy", process.env.TRUST_PROXY ?? "loopback, linklocal, uniquelocal");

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
    auth: !shared ? "none" : config.authToken ? "bearer" : "none",
    nextcloud: config.nextcloudUrl || "entered by each user",
  });
  if (!config.authToken && !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
    logger.warn("MCP_AUTH_TOKEN is not set while listening on a public interface: anyone who can reach this port can use the shared Nextcloud account.");
  }
  return server;
}
