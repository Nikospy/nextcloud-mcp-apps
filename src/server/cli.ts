#!/usr/bin/env node
/**
 * Entry point.
 *   nextcloud-mcp-apps            stdio (for Claude Desktop, Claude Code, VS Code, …)
 *   nextcloud-mcp-apps --http     Streamable HTTP on HOST:PORT/mcp (for remote connectors)
 * TRANSPORT=http in the environment selects HTTP as well (used by the Docker image).
 */
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { configProblems, loadConfig } from "./config.js";
import { startHttp } from "./http.js";
import { logger, setLogLevel } from "./logger.js";
import { NextcloudClient } from "./nextcloud/client.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`nextcloud-mcp-apps ${VERSION}

Usage: nextcloud-mcp-apps [--http]

Environment:
  NEXTCLOUD_URL            Nextcloud base URL, e.g. https://cloud.example.com (with OAuth: optional, fixes the instance)
  NEXTCLOUD_USER           User name of the shared account (required for stdio)
  NEXTCLOUD_APP_PASSWORD   App password of the shared account (required for stdio)
  TIMEZONE                 IANA zone for "today" and date-only input (default: system)
  MCP_AUTH_TOKEN           Bearer token for the shared account over HTTP (API_TOKEN, the previous
                           server's name for it, is accepted too; /mcp/streamable is an alias of /mcp)
  HOST, PORT               HTTP bind address (default 127.0.0.1:3000)
  ALLOWED_HOSTS            Comma-separated Host header allow-list for HTTP
  PUBLIC_URL               Public URL of /mcp. Turns on OAuth sign-in for HTTP (OAUTH=off to disable)
  DATA_DIR                 Where OAuth grants are stored (default ./data)
  OAUTH_SECRET             Key for encrypting stored app passwords (default: generated key file)
  NEXTCLOUD_ALLOW_PRIVATE  true: users may sign in to Nextcloud on private networks (multi-instance)
  CORS_ORIGINS             Comma-separated origins allowed to call /mcp from a browser (* = any)
  LOG_LEVEL                debug | info | warn | error
`);
    return;
  }

  const config = loadConfig();
  setLogLevel(config.logLevel);
  const http = args.includes("--http") || process.env.TRANSPORT === "http";
  const problems = configProblems(config, http ? "http" : "stdio");
  if (problems.length) throw new Error(problems.join("; "));
  // The shared account (stdio, or HTTP with MCP_AUTH_TOKEN). With OAuth each user brings their own.
  const client = new NextcloudClient(config.nextcloudUrl, config.nextcloudUser, config.nextcloudAppPassword);
  const ctx = config.nextcloudUrl && config.nextcloudUser && config.nextcloudAppPassword ? { client, config } : undefined;
  // With sign-in on and no shared account, a token has nothing behind it: users sign in instead.
  if (http && config.authToken && !ctx) logger.warn("MCP_AUTH_TOKEN is set, but there is no shared account (NEXTCLOUD_USER and NEXTCLOUD_APP_PASSWORD): the token lets nobody in.");

  if (http) {
    await startHttp(config, ctx);
    return;
  }
  const server = createServer(ctx!);
  await server.connect(new StdioServerTransport());
  logger.info("nextcloud-mcp-apps running on stdio", { nextcloud: config.nextcloudUrl });
}

main().catch((err) => {
  logger.error("Fatal", { error: (err as Error).message });
  process.exit(1);
});
