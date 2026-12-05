/**
 * Minimal MCP Apps host for end-to-end tests. It does what Claude or ChatGPT do:
 * connects to the server, calls a tool, loads the tool's ui:// resource into a sandboxed
 * iframe and bridges it with AppBridge. Query string: ?server=<url>&tool=<name>&args=<json>&theme=light|dark
 * window.__host exposes what the view asked the host to do, for assertions.
 */
import { AppBridge, PostMessageTransport, getToolUiResourceUri } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

declare global {
  interface Window {
    __host: {
      ready: boolean;
      error?: string;
      messages: unknown[];
      links: string[];
      context: unknown[];
      displayModes: string[];
      toolCalls: { name: string; arguments: unknown }[];
      /** What the server answered to each call, in the same order: its error flag and text. */
      toolResults: { isError: boolean; text: string }[];
      sizes: number[];
      bridge?: AppBridge;
    };
  }
}

const q = new URLSearchParams(location.search);
const server = q.get("server") ?? "http://127.0.0.1:3999/mcp";
const toolName = q.get("tool") ?? "nextcloud_show_agenda";
const args = JSON.parse(q.get("args") ?? "{}");
const theme = (q.get("theme") ?? "light") as "light" | "dark";
const width = Number(q.get("width") ?? 760);

window.__host = { ready: false, messages: [], links: [], context: [], displayModes: [], toolCalls: [], toolResults: [], sizes: [] };

async function main() {
  const client = new Client({ name: "e2e-host", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server)));

  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) throw new Error(`Tool ${toolName} not found`);
  const uri = getToolUiResourceUri(tool);
  if (!uri) throw new Error(`Tool ${toolName} has no UI`);
  const resource = await client.readResource({ uri });
  const html = (resource.contents[0] as { text: string }).text;

  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts allow-forms");
  iframe.style.cssText = `width:${width}px;height:600px;border:0;display:block`;
  iframe.srcdoc = html;
  document.body.appendChild(iframe);
  await new Promise((r) => iframe.addEventListener("load", r, { once: true }));

  const bridge = new AppBridge(
    client,
    { name: "e2e-host", version: "1.0.0" },
    { openLinks: {}, serverTools: {}, updateModelContext: { text: {} }, message: { text: {} } },
    {
      hostContext: {
        theme,
        displayMode: "inline",
        availableDisplayModes: ["inline", "fullscreen"],
        locale: "en-US",
        platform: "web",
        containerDimensions: { width, maxHeight: 2000 },
      },
    },
  );
  window.__host.bridge = bridge;
  bridge.onsizechange = ({ height }) => {
    if (height) window.__host.sizes.push(Math.round(height));
    if (height) iframe.style.height = `${Math.ceil(height)}px`;
  };
  bridge.onmessage = async (params) => {
    window.__host.messages.push(params);
    return {};
  };
  bridge.onopenlink = async ({ url }) => {
    window.__host.links.push(url);
    return {};
  };
  bridge.onupdatemodelcontext = async (params) => {
    window.__host.context.push(params);
    return {};
  };
  bridge.onrequestdisplaymode = async ({ mode }) => {
    window.__host.displayModes.push(mode);
    return { mode };
  };
  const initialized = new Promise<void>((r) => (bridge.oninitialized = () => r()));
  await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
  // Set after connect(): connect() installs automatic forwarding to the client, which this replaces.
  bridge.oncalltool = async (params) => {
    window.__host.toolCalls.push({ name: params.name, arguments: params.arguments });
    try {
      const result = (await client.callTool(params)) as { isError?: boolean; content?: { text?: string }[] };
      window.__host.toolResults.push({ isError: result.isError === true, text: (result.content ?? []).map((c) => c.text ?? "").join("\n") });
      return result as never;
    } catch (err) {
      // A call that did not come back is an answer too, for the tests.
      window.__host.toolResults.push({ isError: true, text: `the call failed: ${String((err as Error)?.message ?? err)}` });
      throw err;
    }
  };
  await initialized;

  await bridge.sendToolInput({ arguments: args });
  const result = await client.callTool({ name: toolName, arguments: args });
  await bridge.sendToolResult(result as never);
  window.__host.ready = true;
}

main().catch((err) => {
  window.__host.error = String(err?.stack ?? err);
  document.body.textContent = `Host error: ${err}`;
});
