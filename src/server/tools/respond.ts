/**
 * Tool results. Every result, success or error, tells the model what it can do next:
 * a short `next` list of concrete follow-ups beats a model guessing the next call.
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { NextcloudError } from "../nextcloud/dav.js";

export function ok(data: unknown, next: string[] = [], structuredContent?: Record<string, unknown>): CallToolResult {
  const payload = next.length ? { ...asObject(data), next } : data;
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

/** Plain-text success, for summaries written for the model rather than raw data. */
export function text(message: string, structuredContent?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

export function fail(message: string, next: string[] = [], code?: string, detail?: string | null): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: message, ...(code ? { code } : {}), ...(detail ? { detail } : {}), next }, null, 2),
      },
    ],
  };
}

/** Maps any thrown error to a model-readable result. A Nextcloud failure keeps its stable code and what Nextcloud said about it. */
export function failFrom(err: unknown, context: string, next: string[] = []): CallToolResult {
  if (err instanceof NextcloudError) return fail(`${context}: ${err.message}`, next, err.code, err.detail);
  return fail(`${context}: ${(err as Error)?.message ?? String(err)}`, next);
}

function asObject(data: unknown): Record<string, unknown> {
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  return { result: data };
}
