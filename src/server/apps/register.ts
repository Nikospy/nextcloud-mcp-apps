/**
 * MCP Apps: the show_* tools that open interactive views, the app-only tools the views call,
 * and the single HTML resource every view renders in.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { dayIn } from "../domain/dates.js";
import { calendarIdOfKind, calendarRefSchema, dateHelp, guard, InputError, parseTime } from "../tools/core/helpers.js";
import { fail, failFrom } from "../tools/respond.js";
import { buildAgenda, buildCalendar, buildReminders, eventsBetween, type Built, ViewInputError } from "./builders.js";
import { loadBase } from "./data.js";

export const UI_URI = "ui://nextcloud/app.html";

/** The show_* tools the model can open a view with. */
export const VIEW_TOOL_NAMES = ["nextcloud_show_agenda", "nextcloud_show_calendar", "nextcloud_show_reminders"] as const;

const here = dirname(fileURLToPath(import.meta.url));

/** The bundled single-file UI. Built by `npm run build:ui` into dist/ui/app.html. */
export function loadUiHtml(): string {
  // Same relative path from src/server/apps (tsx) and dist/server/apps (built or installed package).
  // Never src/ui/app.html: that is the unbuilt Vite entry.
  const file = resolve(here, "../../../dist/ui/app.html");
  if (existsSync(file)) return readFileSync(file, "utf8");
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px">The view bundle is missing. Run <code>npm run build:ui</code>.</body></html>`;
}

/**
 * The host-specific sandbox origin for the view. Claude derives it from the server URL;
 * set UI_DOMAIN to override (e.g. for ChatGPT).
 */
function uiDomain(ctx: ToolContext): string | undefined {
  if (process.env.UI_DOMAIN) return process.env.UI_DOMAIN;
  if (!ctx.config.publicUrl) return undefined;
  const hash = createHash("sha256").update(ctx.config.publicUrl).digest("hex").slice(0, 32);
  return `${hash}.claudemcpcontent.com`;
}

async function render<T extends object>(build: () => Promise<Built<T>>) {
  try {
    const { view, summary } = await build();
    return { content: [{ type: "text" as const, text: summary }], structuredContent: view as Record<string, unknown> };
  } catch (err) {
    if (err instanceof ViewInputError) return fail(err.message, err.next);
    return failFrom(err, "Could not load the view");
  }
}

const VIEW_META = { ui: { resourceUri: UI_URI } };
const APP_ONLY = { ui: { resourceUri: UI_URI, visibility: ["app"] } };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerApps(server: McpServer, ctx: ToolContext, html: string = loadUiHtml()) {
  const tz = ctx.config.timezone;
  const domain = uiDomain(ctx);

  registerAppResource(server, "Nextcloud views", UI_URI, { mimeType: RESOURCE_MIME_TYPE, description: "Interactive Nextcloud views: agenda, week and month calendar, grouped reminders." }, async () => ({
    contents: [
      {
        uri: UI_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: html,
        _meta: { ui: { prefersBorder: false, ...(domain ? { domain } : {}) } },
      },
    ],
  }));

  registerAppTool(
    server,
    "nextcloud_show_agenda",
    {
      title: "Show agenda",
      description: `Open an interactive agenda for today and the next days: events in order, whole-day events first, and the open reminders due each day. Overdue reminders stand at the top.
Use when the user asks what is on today, tomorrow or this week, or what is coming up. The text result summarizes the same data for you.
In the view the user can tick reminders done and open items to edit them.`,
      inputSchema: z.object({
        days: z.number().int().min(1).max(14).optional().describe("How many days, today first. Default 7."),
        calendar: calendarRefSchema.optional().describe("Only this calendar's events. Default: every calendar."),
      }),
      annotations: READ_ONLY,
      _meta: VIEW_META,
    },
    async (args) => render(() => buildAgenda(ctx, args)),
  );

  registerAppTool(
    server,
    "nextcloud_show_calendar",
    {
      title: "Show calendar",
      description: `Open an interactive calendar: a week grid with the hours of the day, or a month grid.
The user can drag an event to another time or day, which changes it in Nextcloud (one happening of a repeating event on its own), and move on in time: the week view scrolls and grows as far as they go.
Use for "what is on my calendar", "show me the week of …", "show March", and whenever an event should be moved by hand.
date is any day inside the week or month to show. The text result lists what is on the days shown.`,
      inputSchema: z.object({
        mode: z.enum(["week", "month"]).optional().describe("week (the default) or month."),
        date: z.string().max(40).optional().describe(`A day inside the week or month to show (YYYY-MM-DD). Default: today. ${dateHelp(tz)}`),
        calendar: calendarRefSchema.optional().describe("Only this calendar. Default: every calendar."),
      }),
      annotations: READ_ONLY,
      _meta: VIEW_META,
    },
    async (args) => render(() => buildCalendar(ctx, args)),
  );

  registerAppTool(
    server,
    "nextcloud_show_reminders",
    {
      title: "Show reminders",
      description: `Open an interactive list of the reminders in the Nextcloud Tasks lists, grouped by due date (overdue, today, the next 7 days, later, without a date), by list, or by priority; the user can switch in the view.
The user can tick reminders done (with Undo) and open one to edit it.
Use when the user wants to see or work through what there is to do. Open reminders only, unless status says otherwise.
The text result summarizes the same data for you, grouped by due date.`,
      inputSchema: z.object({
        list: calendarRefSchema.optional().describe("Only this reminder list. Default: every list."),
        status: z.enum(["open", "completed", "all"]).optional().describe("open (the default), completed, or all."),
        group_by: z.enum(["due", "list", "priority"]).optional().describe("How the list is grouped at first. Default due."),
        search: z.string().max(200).optional().describe("Only reminders whose title or description contains this text."),
      }),
      annotations: READ_ONLY,
      _meta: VIEW_META,
    },
    async (args) => render(() => buildReminders(ctx, args)),
  );

  // ----- app-only tool: called by the calendar view, hidden from the model -----

  registerAppTool(
    server,
    "nextcloud_ui_events",
    {
      title: "Load events for the calendar view",
      description: "The events of a time window, for the calendar view to extend itself when the user scrolls or moves to another month. Used by the view.",
      inputSchema: z.object({
        from: z.string().max(40).describe("First day of the window (YYYY-MM-DD)."),
        to: z.string().max(40).describe("Last day of the window, included (YYYY-MM-DD)."),
        calendar: calendarRefSchema.optional(),
      }),
      annotations: READ_ONLY,
      _meta: APP_ONLY,
    },
    ({ from, to, calendar }) =>
      guard("nextcloud_ui_events", {}, async () => {
        const dayOf = (value: string, what: string) => {
          const time = parseTime(value, tz, what);
          if (!time) throw new InputError(`${what} is empty: give a day such as 2026-03-05.`, []);
          return "day" in time ? time.day : dayIn(tz, new Date(time.ms));
        };
        const fromDay = dayOf(from, "from");
        const toDay = dayOf(to, "to");
        if (toDay < fromDay) throw new InputError("to is before from.", []);
        const calendarId = await calendarIdOfKind(ctx.client, calendar, "events");
        const base = await loadBase(ctx);
        const { events, notes } = await eventsBetween(ctx, base, fromDay, toDay, calendarId);
        return {
          content: [{ type: "text", text: `${events.length} events from ${fromDay} to ${toDay}.` }],
          structuredContent: { events, notes, from: fromDay, to: toDay },
        };
      }),
  );
}
