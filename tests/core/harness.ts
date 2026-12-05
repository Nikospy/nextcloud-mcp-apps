/** Test harness: a fake Nextcloud behind the client's injectable fetch. */
import type { Config } from "../../src/server/config.js";
import { NextcloudClient } from "../../src/server/nextcloud/client.js";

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
    return new Response(reply.text ?? "", { status: reply.status ?? 200, headers: reply.headers });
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
