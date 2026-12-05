import { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "./context.js";
import { VERSION } from "./version.js";

const INSTRUCTIONS = `Nextcloud Calendar and Reminders over CalDAV.
Call nextcloud_workspace_metadata first: it lists the user's calendars and reminder lists by name and id, which differ for every account.`;

export function createServer(_ctx: ToolContext): McpServer {
  return new McpServer({ name: "nextcloud-mcp-apps", version: VERSION }, { instructions: INSTRUCTIONS, capabilities: { tools: {} } });
}
