import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "../../context.js";
import { fail, ok } from "../respond.js";
import { calendarRefSchema, calendarView, guard, hexColorSchema, InputError, namedCalendar } from "./helpers.js";

export function registerCalendarTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  server.registerTool(
    "nextcloud_manage_calendar",
    {
      title: "Manage calendars and lists",
      description: `Create, rename, recolor, list or delete a calendar (for events) or a reminder list (what Nextcloud Tasks shows), by \`action\`:
- list: the calendars and reminder lists there are, with their ids.
- create: a new calendar (kind=events, the default) or reminder list (kind=reminders). title is required.
- update: rename it, or give it another color.
- delete: removes it WITH EVERYTHING IN IT. Nextcloud keeps a deleted calendar in its trash for 30 days (Calendar app, Deleted calendars); a calendar someone else shared is only unsubscribed from. Needs confirm=true; dry_run=true shows what is in it.
The events and reminders themselves have their own tools (nextcloud_list_events, nextcloud_create_reminder, ...).`,
      inputSchema: z.object({
        action: z.enum(["list", "create", "update", "delete"]).describe("What to do."),
        calendar: calendarRefSchema.optional().describe("The calendar or list (id or title). Required for update and delete."),
        title: z.string().min(1).max(200).optional().describe("create: its name (required). update: the new name."),
        kind: z.enum(["events", "reminders"]).optional().describe('create: "events" for a calendar (the default) or "reminders" for a reminder list.'),
        color: hexColorSchema.nullable().optional().describe("create and update: a color such as #FF5733. update: null removes the color."),
        confirm: z.boolean().optional().describe("delete: must be true. Ask the user first."),
        dry_run: z.boolean().optional().describe("delete: true shows what would be deleted, with the number of events and reminders in it; nothing is deleted."),
      }),
      // One of its actions deletes a calendar with everything in it.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ action, calendar, title, kind, color, confirm, dry_run }) =>
      guard("nextcloud_manage_calendar", { list_not_found: ["Pass the id as it appears in the answer of action=list."] }, async () => {
        if (action === "list") {
          const all = await client.listCalendars(true);
          const views = all.map(calendarView);
          return ok(
            { calendars: views.filter((c) => c.accepts.includes("events")), reminder_lists: views.filter((c) => c.accepts.includes("reminders")) },
            [
              "Use an id as the calendar or list parameter of the other tools; a title is resolved too.",
              "Create one with action=create; create a reminder list with kind=reminders.",
            ],
          );
        }

        if (action === "create") {
          if (!title) throw new InputError("create needs a title.", ['Example: {"action": "create", "title": "Work", "kind": "events", "color": "#FF5733"}']);
          const created = await client.createCalendar({ title: title.trim(), kind: kind ?? "events", color: color ?? null });
          const next = [`${created.components.includes("VTODO") ? "Reminder list" : "Calendar"} "${created.title}" created; its id is ${created.id}.`];
          next.push(
            created.components.includes("VTODO")
              ? `Add to it with nextcloud_create_reminder (list="${created.id}").`
              : `Put events in it with nextcloud_create_event (calendar="${created.id}").`,
          );
          return ok(calendarView(created), next);
        }

        if (!calendar?.trim()) throw new InputError(`${action} needs the calendar or list (parameter calendar, by id or title).`, ["Find it with action=list."]);
        const target = await namedCalendar(client, calendar);

        if (action === "update") {
          if (title === undefined && color === undefined) {
            return fail("Nothing to update: give title, or color (null removes it).", ['Example: {"action": "update", "calendar": "work", "title": "Clients"}.']);
          }
          const updated = await client.updateCalendar(target.id, { title: title?.trim(), color });
          return ok(calendarView(updated), ["Renamed or recolored. Its id stays the same, so the other tools find it as before."]);
        }

        // ---------------------------------------------------------------- delete
        const shared = !target.owned;
        if (dry_run) {
          // What is in it, so that the user can judge before it goes.
          const [events, reminders] = await Promise.all([
            target.components.includes("VEVENT") ? client.listEvents({ from: Date.now() - 10 * 365 * 86_400_000, to: Date.now() + 10 * 365 * 86_400_000 }, [target.id]) : { occurrences: [], notes: [] as string[] },
            target.components.includes("VTODO") ? client.listReminders([target.id]) : { reminders: [], notes: [] as string[] },
          ]);
          return ok(
            {
              dry_run: true,
              would_delete: {
                ...calendarView(target),
                events: new Set(events.occurrences.map((o) => o.uid)).size,
                reminders: reminders.reminders.length,
                ...(shared ? { effect: "unsubscribe" } : { trash: "Nextcloud keeps it for 30 days in the calendar trash, where the user can restore it." }),
              },
            },
            [shared ? "Nothing was deleted. This account would stop seeing the calendar; its owner keeps it." : "Nothing was deleted. Everything in it goes to the calendar trash with it.", "To delete it call again with confirm=true."],
          );
        }
        if (confirm !== true) {
          return fail(shared ? "Deletion not confirmed. This account would stop seeing the shared calendar." : "Deletion not confirmed. This deletes the calendar or list with everything in it (to the calendar trash, for 30 days).", [
            "Call with dry_run=true to see what is in it.",
            `If the user really wants this, call again with action=delete, calendar=${target.id} and confirm=true.`,
          ]);
        }
        await client.deleteCalendar(target.id);
        return ok(
          { id: target.id, title: target.title, deleted: true },
          [shared ? "This account no longer sees the calendar; its owner still has it." : "Deleted. For 30 days the user can restore it from the calendar trash in Nextcloud (Calendar app, Deleted calendars)."],
        );
      }),
  );
}
