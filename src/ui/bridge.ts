/**
 * Connection to the MCP host (Claude, ChatGPT, …) through the MCP Apps SDK, plus a preview
 * mode for development: when window.__NEXTCLOUD_PREVIEW__ holds a view payload, the UI renders
 * it without a host and tool calls are answered locally.
 */
import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { AnyView } from "../shared/views";
import { VERSION } from "../shared/version";

export interface ToolResult {
  isError?: boolean;
  text: string;
  structured?: Record<string, unknown>;
}

export interface HostInfo {
  displayMode: "inline" | "fullscreen" | "pip";
  canFullscreen: boolean;
  locale: string;
  timeZone?: string;
  platform?: "web" | "desktop" | "mobile";
  maxHeight?: number;
}

export interface BridgeEvents {
  onInput: (toolName: string | undefined, args: Record<string, unknown>) => void;
  onResult: (result: ToolResult) => void;
  onCancelled: () => void;
  onHost: (host: HostInfo) => void;
}

declare global {
  interface Window {
    __NEXTCLOUD_PREVIEW__?: { view: AnyView; theme?: "light" | "dark"; locale?: string };
  }
}

export interface Bridge {
  app: App | null;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  sendMessage(text: string): Promise<void>;
  updateContext(text: string): Promise<void>;
  openLink(url: string): Promise<void>;
  setDisplayMode(mode: "inline" | "fullscreen"): Promise<void>;
}

function toResult(r: { isError?: boolean; content?: unknown[]; structuredContent?: Record<string, unknown> }): ToolResult {
  const text = (r.content ?? [])
    .map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? (c as { text: string }).text : ""))
    .join("\n");
  return { isError: r.isError, text, structured: r.structuredContent };
}

function hostInfo(ctx: McpUiHostContext | undefined): HostInfo {
  const modes = (ctx?.availableDisplayModes as string[] | undefined) ?? [];
  const dims = ctx?.containerDimensions as { maxHeight?: number; height?: number } | undefined;
  return {
    displayMode: (ctx?.displayMode as HostInfo["displayMode"]) ?? "inline",
    canFullscreen: modes.includes("fullscreen"),
    locale: (ctx?.locale as string) || navigator.language || "en-US",
    timeZone: ctx?.timeZone as string | undefined,
    platform: ctx?.platform as HostInfo["platform"],
    maxHeight: dims?.maxHeight,
  };
}

function applyHostLook(ctx: McpUiHostContext | undefined) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme as "light" | "dark");
  const styles = ctx.styles as { variables?: Record<string, string>; css?: { fonts?: string } } | undefined;
  if (styles?.variables) applyHostStyleVariables(styles.variables as never);
  if (styles?.css?.fonts) applyHostFonts(styles.css.fonts);
}

export async function connect(events: BridgeEvents, setup?: (app: App) => void): Promise<Bridge> {
  const preview = window.__NEXTCLOUD_PREVIEW__;
  if (preview) {
    applyDocumentTheme(preview.theme ?? "light");
    events.onHost({ displayMode: "inline", canFullscreen: true, locale: preview.locale ?? "en-US", platform: "desktop" });
    queueMicrotask(() => events.onResult({ text: "", structured: preview.view as unknown as Record<string, unknown> }));
    const log = (what: string, data: unknown) => console.info(`[preview] ${what}`, data);
    return {
      app: null,
      callTool: async (name, args) => {
        log("callTool", { name, args });
        return { text: "ok (preview)", structured: {} };
      },
      sendMessage: async (text) => log("sendMessage", text),
      updateContext: async (text) => log("updateContext", text),
      openLink: async (url) => log("openLink", url),
      setDisplayMode: async (mode) => log("displayMode", mode),
    };
  }

  const app = new App({ name: "nextcloud-mcp-apps", version: VERSION }, { availableDisplayModes: ["inline", "fullscreen"], tools: { listChanged: true } }, { autoResize: true });
  let toolName: string | undefined;
  app.ontoolinput = (params) => {
    events.onInput(toolName, (params.arguments ?? {}) as Record<string, unknown>);
  };
  app.ontoolresult = (params) => events.onResult(toResult(params as never));
  app.ontoolcancelled = () => events.onCancelled();
  app.onhostcontextchanged = (params) => {
    applyHostLook(params as McpUiHostContext);
    events.onHost(hostInfo(app.getHostContext()));
  };

  // App tools must exist before connect: the host reads them during initialization.
  setup?.(app);
  await app.connect();
  const ctx = app.getHostContext();
  toolName = (ctx?.toolInfo as { tool?: { name?: string } } | undefined)?.tool?.name;
  applyHostLook(ctx);
  events.onHost(hostInfo(ctx));

  return {
    app,
    callTool: async (name, args) => toResult((await app.callServerTool({ name, arguments: args })) as never),
    sendMessage: async (text) => {
      await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    },
    updateContext: async (text) => {
      await app.updateModelContext({ content: [{ type: "text", text }] });
    },
    openLink: async (url) => {
      await app.openLink({ url });
    },
    setDisplayMode: async (mode) => {
      await app.requestDisplayMode({ mode });
    },
  };
}
