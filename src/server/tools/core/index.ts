/**
 * The model-facing tools: workspace discovery, events, reminders, and the calendars and lists
 * they live in. The interactive-view tools live in src/server/apps.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "../../context.js";
import { registerCalendarTools } from "./calendars.js";
import { registerEventTools } from "./events.js";
import { registerReminderTools } from "./reminders.js";
import { registerWorkspaceTools } from "./workspace.js";

export function registerCoreTools(server: McpServer, ctx: ToolContext): void {
  registerWorkspaceTools(server, ctx);
  registerEventTools(server, ctx);
  registerReminderTools(server, ctx);
  registerCalendarTools(server, ctx);
}

export const CORE_TOOL_NAMES = [
  "nextcloud_workspace_metadata",
  "nextcloud_list_events",
  "nextcloud_get_event",
  "nextcloud_create_event",
  "nextcloud_update_event",
  "nextcloud_delete_event",
  "nextcloud_list_reminders",
  "nextcloud_create_reminder",
  "nextcloud_update_reminder",
  "nextcloud_delete_reminder",
  "nextcloud_manage_calendar",
] as const;
