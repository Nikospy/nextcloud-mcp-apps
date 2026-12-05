import { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "./context.js";
import { registerCoreTools } from "./tools/core/index.js";
import { VERSION } from "./version.js";

const INSTRUCTIONS = `Nextcloud Calendar and Reminders over CalDAV.
Start with nextcloud_workspace_metadata: it lists the user's calendars and reminder lists by title and id (they differ for every account) and states the timezone, now and the rules of the tools.
Events: nextcloud_list_events, nextcloud_get_event, nextcloud_create_event, nextcloud_update_event, nextcloud_delete_event.
Reminders (Nextcloud Tasks): nextcloud_list_reminders, nextcloud_create_reminder, nextcloud_update_reminder, nextcloud_delete_reminder. To finish one, update it with completed=true.
Calendars and reminder lists: nextcloud_manage_calendar (list, create, update, delete).
An event or reminder is named by its uid everywhere; one happening of a repeating event by its recurrence_id, passed as occurrence.
Deleting an event or reminder is for good (Nextcloud has no trash bin for them): ask the user, and pass dry_run=true to show what would go.`;

export function createServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: "nextcloud-mcp-apps", version: VERSION }, { instructions: INSTRUCTIONS, capabilities: { tools: {} } });
  registerCoreTools(server, ctx);
  return server;
}
