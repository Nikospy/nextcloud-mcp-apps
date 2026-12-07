import { type Server } from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import type { Config } from "../../src/server/config.js";
import type { ToolContext } from "../../src/server/context.js";
import { startHttp } from "../../src/server/http.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import { VIEW_TOOL_NAMES } from "../../src/server/apps/register.js";
import { CORE_TOOL_NAMES } from "../../src/server/tools/core/index.js";
import { testConfig } from "./harness.js";

const servers: Server[] = [];
afterAll(async () => {
  await Promise.all(
    servers.map((s) => {
      s.closeAllConnections();
      return new Promise((r) => s.close(r));
    }),
  );
});

async function start(over: Partial<Config> = {}, withAccount = true) {
  const config = testConfig({ ...over, port: 0, oauth: { ...testConfig().oauth, enabled: false } });
  const shared: ToolContext | undefined = withAccount ? { client: new NextcloudClient(config.nextcloudUrl, "alice", "app-pass", { retries: 0 }), config } : undefined;
  const server = await startHttp(config, shared);
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

/** Every tool the server registers: the model's eleven, the three that open a view, and the view's own. */
const ALL_TOOL_NAMES = [...CORE_TOOL_NAMES, ...VIEW_TOOL_NAMES, "nextcloud_ui_events"];

/** The server answers stateless requests as JSON or as one SSE event; read the JSON-RPC body either way. */
async function rpc(url: string, method: "initialize" | "tools/list", headers: Record<string, string> = {}) {
  const params = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } : {};
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await r.text();
  const payload = r.headers.get("content-type")?.includes("text/event-stream") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text;
  return { status: r.status, body: JSON.parse(payload) as { result?: { tools?: unknown[]; protocolVersion?: string }; error?: { message: string } } };
}

describe("HTTP transport", () => {
  it("reports its name and version on /health", async () => {
    const url = await start({ authToken: "secret-token" });
    const r = await fetch(`${url}/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: "ok", name: "nextcloud-mcp-apps", version: "0.1.0" });
  });

  it("lets only the bearer token use the shared account", async () => {
    const url = await start({ authToken: "secret-token" });
    expect((await rpc(`${url}/mcp`, "tools/list")).status).toBe(401);
    expect((await rpc(`${url}/mcp`, "tools/list", { authorization: "Bearer wrong" })).status).toBe(401);
    const ok = await rpc(`${url}/mcp`, "tools/list", { authorization: "Bearer secret-token" });
    expect(ok.status).toBe(200);
    expect((ok.body.result?.tools ?? []).map((t) => (t as { name: string }).name).sort()).toEqual([...ALL_TOOL_NAMES].sort());
  });

  it("serves clients that send a session id although it keeps no sessions", async () => {
    const url = await start({ authToken: "secret-token" });
    const headers = { authorization: "Bearer secret-token", "mcp-session-id": "a-session-from-an-earlier-server", "mcp-protocol-version": "2025-06-18" };
    const init = await rpc(`${url}/mcp`, "initialize", headers);
    expect(init.status).toBe(200);
    expect(init.body.result?.protocolVersion).toBeTruthy();
    // The second request with the same (unknown) session id is still answered, not rejected.
    const list = await rpc(`${url}/mcp`, "tools/list", headers);
    expect(list.status).toBe(200);
    expect(list.body.result?.tools?.length).toBe(ALL_TOOL_NAMES.length);
  });

  it("refuses GET and DELETE on /mcp: there are no sessions to open or close", async () => {
    const url = await start({ authToken: "secret-token" });
    const r = await fetch(`${url}/mcp`, { headers: { authorization: "Bearer secret-token" } });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("POST");
    expect((await r.json()).error.message).toMatch(/stateless/);
  });

  it("answers on /mcp/streamable as on /mcp: the path the previous server had", async () => {
    const url = await start({ authToken: "secret-token" });
    const headers = { authorization: "Bearer secret-token", "mcp-session-id": "a-session-from-the-previous-server", "mcp-protocol-version": "2025-06-18" };
    // A client that still has the old path and sends a session id gets a real answer from the stateless server.
    const list = await rpc(`${url}/mcp/streamable`, "tools/list", headers);
    expect(list.status).toBe(200);
    expect(list.body.result?.tools?.map((t) => (t as { name: string }).name).sort()).toEqual([...ALL_TOOL_NAMES].sort());
    const call = await fetch(`${url}/mcp/streamable`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nextcloud_workspace_metadata", arguments: {} } }),
    });
    // The request reached the tools (which answer with an error here: this test has no Nextcloud).
    expect(call.status).toBe(200);
    expect(await call.text()).toContain("nextcloud_workspace_metadata");
    expect((await rpc(`${url}/mcp/streamable`, "tools/list")).status).toBe(401);
    expect((await rpc(`${url}/mcp/streamable`, "tools/list", { authorization: "Bearer wrong" })).status).toBe(401);
    const get = await fetch(`${url}/mcp/streamable`, { headers });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });

  it("is open without a token, for local use", async () => {
    const url = await start({ authToken: "" });
    expect((await rpc(`${url}/mcp`, "tools/list")).status).toBe(200);
  });
});
