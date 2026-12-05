/** Test harness: a fake Nextcloud behind the client's injectable fetch, and a stand-in for McpServer that captures the registered tools. */
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { Config } from "../../src/server/config.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";
import { registerCoreTools } from "../../src/server/tools/core/index.js";

export interface FakeCall {
  method: string;
  /** Path with query, after the base URL. */
  path: string;
  headers: Record<string, string>;
  body?: string;
}

/** `throw` makes the request fail before there is a response (a network error). */
export type Reply = { status?: number; text?: string; headers?: Record<string, string>; error?: Error } | undefined;
export type Router = (call: FakeCall) => Reply | Promise<Reply>;

/** Statuses that must come without a body: the Response constructor refuses one. */
const NO_BODY = new Set([101, 102, 103, 204, 205, 304]);

export function makeFetch(router: Router) {
  const calls: FakeCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: FakeCall = {
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: init?.body ? String(init.body) : undefined,
    };
    calls.push(call);
    const reply = (await router(call)) ?? { status: 404, text: "<d:error xmlns:d=\"DAV:\" xmlns:s=\"http://sabredav.org/ns\"><s:message>Not found</s:message></d:error>" };
    if (reply.error) throw reply.error;
    const status = reply.status ?? 200;
    return new Response(NO_BODY.has(status) ? null : (reply.text ?? ""), { status, headers: reply.headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

export const testConfig = (over: Partial<Config> = {}): Config => ({
  nextcloudUrl: "http://cloud.test",
  nextcloudUser: "alice",
  nextcloudAppPassword: "app-pass",
  authToken: "",
  port: 0,
  host: "127.0.0.1",
  allowedHosts: [],
  timezone: "Europe/Warsaw",
  publicUrl: "",
  logLevel: "error",
  oauth: { enabled: false, dataDir: "./data", secret: "", allowPrivateInstances: false, insecure: false },
  ...over,
});

export function makeClient(router: Router) {
  const { fetchImpl, calls } = makeFetch(router);
  const client = new NextcloudClient("http://cloud.test", "alice", "app-pass", { fetchImpl, retries: 0, timeoutMs: 2000 });
  return { client, calls, fetchImpl };
}

type Handler = (args: Record<string, unknown>, ctx: unknown) => CallToolResult | Promise<CallToolResult>;
export interface CapturedTool {
  config: { title?: string; description?: string; inputSchema: z.ZodType; annotations?: Record<string, unknown> };
  cb: Handler;
}

export interface ToolAnswer {
  result: CallToolResult;
  text: string;
  /** The JSON of the text content, when it is JSON. */
  json: Record<string, any>;
  isError: boolean;
}

/** Registers the core tools against any client (fake or real) and returns a `call` helper. */
export function captureTools(client: NextcloudClient, config: Config) {
  const tools = new Map<string, CapturedTool>();
  const fakeServer = {
    registerTool(name: string, config: CapturedTool["config"], cb: Handler) {
      tools.set(name, { config, cb });
      return {};
    },
  } as unknown as McpServer;
  registerCoreTools(fakeServer, { client, config });

  /** Calls a tool the way the SDK would: parse the input with the tool's schema, then run the handler. */
  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
    const tool = tools.get(name);
    if (!tool) throw new Error(`tool not registered: ${name}`);
    const parsed = tool.config.inputSchema.parse(args);
    const result = await tool.cb(parsed as Record<string, unknown>, {});
    const text = (result.content[0] as { text: string }).text;
    let json: Record<string, any>;
    try {
      json = JSON.parse(text);
    } catch {
      json = { text };
    }
    return { result, text, json, isError: result.isError === true };
  }
  return { call, tools };
}

/** The tools against a fake Nextcloud given as a router. */
export function makeTools(router: Router, config: Config = testConfig()) {
  const { fetchImpl, calls } = makeFetch(router);
  const client = new NextcloudClient(config.nextcloudUrl, config.nextcloudUser, config.nextcloudAppPassword, { fetchImpl, retries: 0, timezone: config.timezone });
  return { ...captureTools(client, config), calls, client };
}
