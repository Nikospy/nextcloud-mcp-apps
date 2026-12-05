import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "../../context.js";
import { addDays, dayIn, startOfDay } from "../../domain/dates.js";
import { overlapsDay } from "../../domain/schedule.js";
import { ok } from "../respond.js";
import { calendarView, dueCounts, guard, resolveCalendar, timeContext } from "./helpers.js";

const SECTIONS = ["calendars", "statistics", "reference"] as const;

export function registerWorkspaceTools(server: McpServer, ctx: ToolContext): void {
  const { client, config } = ctx;
  const tz = config.timezone;

  server.registerTool(
    "nextcloud_workspace_metadata",
    {
      title: "Workspace metadata",
      description: `Everything needed to work with this Nextcloud account's calendar and reminders: the calendars and reminder lists by title and id, which ones are used when none is named, the timezone with now and today, and the rules the tools work by (dates, repeating, priorities, alarms).
Call it at the START of a session, and whenever a title has to become an id.
Cheap: the calendars are one request. \`include\` says what else to fetch: "statistics" also counts today's events and the open reminders per group.`,
      inputSchema: z.object({
        include: z
          .array(z.enum(SECTIONS))
          .optional()
          .describe('What to return. Default: ["calendars", "reference"].'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ include }) =>
      guard(
        "nextcloud_workspace_metadata",
        { auth_failed: ["Nextcloud rejected this account's app password. The user has to sign in again."] },
        async () => {
          const wanted = include ?? ["calendars", "reference"];
          const now = Date.now();
          const all = await client.listCalendars(true);
          const views = all.map(calendarView);
          const takes = (kind: "events" | "reminders") => views.filter((c) => c.accepts.includes(kind));
          const result: Record<string, unknown> = { ...timeContext(now, tz) };

          if (wanted.includes("calendars")) {
            result.calendars = takes("events");
            result.reminder_lists = takes("reminders");
            result.quickLookup = {
              calendarIdByName: Object.fromEntries(takes("events").map((c) => [String(c.title).toLowerCase(), c.id])),
              reminderListIdByName: Object.fromEntries(takes("reminders").map((c) => [String(c.title).toLowerCase(), c.id])),
            };
            // What the tools use when no calendar or list is named.
            const defaults: Record<string, unknown> = {};
            for (const kind of ["events", "reminders"] as const) {
              try {
                const { calendar } = await resolveCalendar(client, undefined, kind);
                defaults[kind === "events" ? "calendar" : "reminder_list"] = { id: calendar.id, title: calendar.title };
              } catch {
                defaults[kind === "events" ? "calendar" : "reminder_list"] = null;
              }
            }
            result.defaults = defaults;
          }

          if (wanted.includes("statistics")) {
            const today = dayIn(tz, new Date(now));
            const [week, reminders] = await Promise.all([client.listEvents({ from: startOfDay(today, tz).getTime(), to: startOfDay(addDays(today, 7), tz).getTime() }), client.listReminders()]);
            result.statistics = {
              events_today: week.occurrences.filter((o) => overlapsDay(o, today, tz)).length,
              events_next_7_days: week.occurrences.length,
              reminders_open: dueCounts(reminders.reminders, now, tz),
              ...(week.notes.length || reminders.notes.length ? { notes: [...week.notes, ...reminders.notes] } : {}),
            };
          }

          if (wanted.includes("reference")) {
            result.reference = {
              dates: `Dates are read and written in the user's timezone, ${tz}. A day alone (2026-03-05) is a whole day: an all-day event, or a reminder due that day. A time without an offset is in that timezone; one with an offset (2026-03-05T14:30:00+01:00) is that moment. "now" and "today" in the answers say what day it is.`,
              identifiers: "An event or a reminder is named by its uid everywhere, as returned when it is listed or created. A happening of a repeating event is named by its recurrence_id, passed as occurrence. Calendars and lists are named by id or by title.",
              deadline: "One rule says when something is due: a reminder by its due date, an event by its end. nextcloud_list_reminders gives the group of each (overdue, today, week, later, none).",
              repeating: 'repeat: {frequency: daily | weekly | monthly | yearly, every, on: [mo .. su], day_of_month, position: first .. last with weekday, until: "YYYY-MM-DD", count}. rrule takes a rule as iCalendar writes it, for what repeat cannot say.',
              priorities: [
                { name: "none", value: 0 },
                { name: "high", value: 1 },
                { name: "medium", value: 5 },
                { name: "low", value: 9 },
              ],
              alarms: 'alarms: [{"minutes_before": 30}] or [{"at": "2026-03-05T09:00"}]; action display (the default), email or audio. The alarm of a reminder counts from its due date.',
              deleting: "A deleted event or reminder is gone for good: Nextcloud has no trash bin for them, so ask before confirm=true. A deleted calendar or list stays 30 days in the calendar trash.",
            };
          }

          return ok(result, [
            "Pass a calendar's or list's id (or title) as calendar or list to the other tools; without one the defaults are used.",
            "nextcloud_list_events shows what is on the calendar; nextcloud_list_reminders what is to be done.",
          ]);
        },
      ),
  );
}
