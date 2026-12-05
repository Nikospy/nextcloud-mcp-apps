import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "../../context.js";
import { addDays, dayIn, isDay } from "../../domain/dates.js";
import { dueGroup } from "../../domain/schedule.js";
import type { NcReminder, ReminderInput, ReminderPatch } from "../../nextcloud/types.js";
import { fail, ok } from "../respond.js";
import {
  alarmInputs,
  alarmSchema,
  calendarIdOf,
  calendarIdOfKind,
  calendarNames,
  calendarRefSchema,
  dateField,
  dateHelp,
  dueCounts,
  guard,
  hasFields,
  InputError,
  keySchema,
  parseTime,
  prioritySchema,
  priorityValue,
  reminderView,
  resolveCalendar,
  sortReminders,
  timeContext,
  uidForKey,
  uidSchema,
} from "./helpers.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

const categoriesSchema = z.array(z.string().min(1).max(100)).max(20).optional().describe("Categories (tags). Replaces the ones there are; [] clears them.");

export function registerReminderTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;
  const tz = ctx.config.timezone;
  const now = () => Date.now();

  // ---------------------------------------------------------------- list
  server.registerTool(
    "nextcloud_list_reminders",
    {
      title: "List reminders",
      description: `The reminders of the Nextcloud Tasks lists, filtered and sorted by what is due first (those without a due date last).
By default the open ones. Each says when it is due and where that lies: overdue, today, week (the next 7 days), later or none.
Answers "what is overdue", "what do I have to do today" and finds one reminder (search). The answer also counts the open ones per group.`,
      inputSchema: z.object({
        list: calendarRefSchema.optional().describe("Only this reminder list (id or title). Default: every list."),
        status: z.enum(["open", "completed", "all"]).optional().describe("open (the default), completed, or all."),
        from: dateField("First day of a window on the due date.", tz).optional(),
        to: dateField("Last day of the window (the whole day).", tz).optional(),
        days: z.number().int().min(1).max(366).optional().describe("Length of the window in days, from `from` or from today. Not used when `to` is given."),
        overdue: z.boolean().optional().describe("true: only what is overdue. false: nothing overdue. Leave out for both."),
        priority: prioritySchema.optional().describe("Only this priority."),
        priority_at_least: prioritySchema.optional().describe('At least this important: "medium" finds medium and high.'),
        categories: z.array(z.string().min(1).max(100)).max(20).optional().describe("Only reminders with any of these categories."),
        search: z.string().max(200).optional().describe("Text to find, case-insensitive, in the title or description."),
        limit: z.number().int().min(1).max(2000).optional().describe("The most reminders to return. Default 500."),
      }),
      annotations: READ,
    },
    ({ list, status, from, to, days, overdue, priority, priority_at_least, categories, search, limit }) =>
      guard("nextcloud_list_reminders", {}, async () => {
        const at = now();
        const only = await calendarIdOfKind(client, list, "reminders");
        const { reminders: all, notes } = await client.listReminders(only ? [only] : undefined);
        const names = await calendarNames(client);
        // The counts describe the lists as they are, whatever else is filtered.
        const byDue = dueCounts(all, at, tz);

        const fromValue = from ? parseTime(from, tz, "from")! : null;
        const toValue = to ? parseTime(to, tz, "to")! : null;
        const dayOf = (v: { day: string } | { ms: number }) => ("day" in v ? v.day : dayIn(tz, new Date(v.ms)));
        const length = days ?? 7;
        const firstDay = fromValue ? dayOf(fromValue) : toValue ? addDays(dayOf(toValue), -(length - 1)) : null;
        const lastDay = toValue ? dayOf(toValue) : firstDay ? addDays(firstDay, length - 1) : null;
        if (firstDay && lastDay && lastDay < firstDay) throw new InputError("The window closes before it opens: `to` must be after `from`.", [dateHelp(tz)]);

        const exact = priorityValue(priority);
        const least = priorityValue(priority_at_least);
        const tags = categories?.map((c) => c.trim().toLowerCase());
        const q = search?.trim().toLowerCase();
        // The day a due date falls on, for the window.
        const dueDay = (due: string) => (isDay(due) ? due : dayIn(tz, new Date(due)));
        const matches = (r: NcReminder) => {
          // Without `status` only the open ones are wanted.
          if ((status ?? "open") === "open" && r.status === "completed") return false;
          if (status === "completed" && r.status !== "completed") return false;
          if (r.due) {
            const group = dueGroup(r.due, at, tz);
            if (overdue === true && group !== "overdue") return false;
            if (overdue === false && group === "overdue") return false;
            if (firstDay && lastDay && (dueDay(r.due) < firstDay || dueDay(r.due) > lastDay)) return false;
          } else if (overdue === true || firstDay) {
            // Without a due date it is neither overdue nor inside a window.
            return false;
          }
          if (exact !== undefined && r.priority !== exact) return false;
          // The more important a reminder, the smaller its number.
          if (least !== undefined && least > 0 && !(r.priority > 0 && r.priority <= least)) return false;
          if (tags?.length && !r.categories.some((c) => tags.includes(c.trim().toLowerCase()))) return false;
          if (q && ![r.title, r.description ?? ""].some((s) => s.toLowerCase().includes(q))) return false;
          return true;
        };
        const hits = sortReminders(all.filter(matches), tz);
        const max = limit ?? 500;
        const shown = hits.slice(0, max);

        const next: string[] = [];
        if (!all.length) {
          next.push(only ? "This list is empty. Add to it with nextcloud_create_reminder." : "There are no reminders in any list. Add one with nextcloud_create_reminder.");
        } else if (!hits.length) {
          next.push("No reminder matched. Loosen the filters (status, overdue, from, to, priority), or leave them out to see the open ones.");
        } else {
          next.push("Finish one with nextcloud_update_reminder (completed=true); change it with the same tool; nextcloud_delete_reminder removes it for good.");
        }
        if (byDue.overdue) next.push(`${byDue.overdue} open reminder(s) are overdue.`);
        if (hits.length > max) next.push(`Showing ${max} of ${hits.length}: raise limit, or narrow the filters.`);
        for (const note of notes) next.push(note);
        return ok(
          {
            ...timeContext(at, tz),
            list: only ? (names.get(only) ?? only) : null,
            by_due: byDue,
            count: shown.length,
            matched: hits.length,
            reminders: shown.map((r) => reminderView(r, names, at, tz)),
            ...(notes.length ? { notes } : {}),
          },
          next,
        );
      }),
  );

  // -------------------------------------------------------------- create
  server.registerTool(
    "nextcloud_create_reminder",
    {
      title: "Create reminder",
      description: `Add a reminder to a Nextcloud Tasks list.
- \`due\`: a day alone (2026-10-10) stays a day, as in Nextcloud Tasks; a time is kept to the minute. Without it the reminder has no deadline.
- \`list\` by id or title; without it the first list this account may write to (the answer says which). If there is no list, create one with nextcloud_manage_calendar.
- \`alarms\`: [{"minutes_before": 15}] rings 15 minutes before the due date; [{"at": "2026-10-10T08:30"}] at a fixed time.
- \`priority\`: none, low, medium or high. Leave it out unless the user expressed urgency.
- \`key\` makes the call idempotent: a retry with the same key returns the reminder that exists.
Returns the reminder with its uid, which every later call uses.`,
      inputSchema: z.object({
        title: z.string().min(1).max(500).describe("What is to be done. Required."),
        list: calendarRefSchema.optional().describe("The reminder list it goes to (id or title). Default: the first one this account may write to."),
        due: dateField("When it is due.", tz).optional(),
        start: dateField("When it can be started, if that matters.", tz).optional(),
        priority: prioritySchema.optional(),
        description: z.string().max(20000).optional().describe("Notes."),
        location: z.string().max(1000).optional(),
        categories: categoriesSchema,
        alarms: z.array(alarmSchema(tz)).max(10).optional().describe("Alarms. A relative one counts from the due date (else the start)."),
        key: keySchema.optional(),
      }),
      annotations: { ...WRITE, idempotentHint: false },
    },
    ({ title, list, due, start, priority, description, location, categories, alarms, key }) =>
      guard(
        "nextcloud_create_reminder",
        {
          invalid_input: ["Check the dates (the due date must be after the start) and the alarms.", dateHelp(tz)],
          alarm_requires_due: ["An alarm that counts minutes back needs a due date (or a start) to count from. Give due, or give the alarm as a fixed time (at)."],
          precondition_failed: ["The key was used before, for another reminder. Read the reminder there is and change that one."],
        },
        async () => {
          const { calendar: target, defaulted } = await resolveCalendar(client, list, "reminders");
          const weight = priorityValue(priority);
          const input: ReminderInput = {
            title: title.trim(),
            due: parseTime(due ?? "", tz, "due"),
            start: parseTime(start ?? "", tz, "start"),
            ...(weight !== undefined ? { priority: weight } : {}),
            description: description?.trim() || null,
            location: location?.trim() || null,
            categories: categories?.map((c) => c.trim()).filter(Boolean),
            alarms: alarmInputs(alarms, tz),
          };
          const { reminder, created } = await client.createReminder(target.id, input, key ? uidForKey(key) : undefined);
          const names = await calendarNames(client);
          const next = [
            created
              ? `Reminder created; its uid is ${reminder.uid}. Finish it with nextcloud_update_reminder (completed=true).`
              : "That key was used before: this is the reminder that exists, and nothing was created twice. Change it with nextcloud_update_reminder.",
          ];
          if (defaulted) next.push(`No list was given, so it went to "${target.title}" (${target.id}). Pass list to choose another.`);
          if (!reminder.due) next.push("It has no due date, so it is listed under 'none'. Give it one with nextcloud_update_reminder (due) when it has a deadline.");
          return ok({ ...reminderView(reminder, names, now(), tz), created }, next);
        },
      ),
  );

  // -------------------------------------------------------------- update
  server.registerTool(
    "nextcloud_update_reminder",
    {
      title: "Update reminder",
      description: `Change a reminder. Only the fields you pass are written; everything else stays as it is.
- completed=true finishes it; completed=false opens it again. percent=100 finishes it too.
- "" clears due, start, description or location; [] clears categories or alarms.
Call it for "done", "postpone to Friday", "make it high priority".`,
      inputSchema: z.object({
        uid: uidSchema.describe("The reminder's uid."),
        list: calendarRefSchema.optional().describe("Only needed when the uid is in more than one list; an error says so."),
        title: z.string().min(1).max(500).optional(),
        due: dateField("New due date.", tz).optional(),
        start: dateField("New start.", tz).optional(),
        priority: prioritySchema.optional(),
        description: z.string().max(20000).optional().describe('Notes. "" clears them.'),
        location: z.string().max(1000).optional().describe('"" clears it.'),
        categories: categoriesSchema,
        completed: z.boolean().optional().describe("true finishes the reminder; false opens it again."),
        percent: z.number().min(0).max(100).optional().describe("Progress in percent. 100 finishes the reminder."),
        alarms: z.array(alarmSchema(tz)).max(10).optional().describe("The alarms from now on. [] removes them."),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    ({ uid, list, title, due, start, priority, description, location, categories, completed, percent, alarms }) =>
      guard(
        "nextcloud_update_reminder",
        {
          invalid_input: ["Check the dates (the due date must be after the start) and the alarms.", dateHelp(tz)],
          alarm_requires_due: ["An alarm that counts minutes back needs a due date (or a start). Give one, or give the alarm as a fixed time (at)."],
          precondition_failed: ["Someone else changed the reminder in the meantime. Read it again with nextcloud_list_reminders and apply the change to what is there now."],
          not_found: ["The uid does not name a reminder this account can see. Find it with nextcloud_list_reminders."],
        },
        async () => {
          const weight = priorityValue(priority);
          const text = (value: string | undefined) => (value === undefined ? undefined : value.trim() || null);
          const patch: ReminderPatch = {
            ...(title !== undefined ? { title: title.trim() } : {}),
            ...(due !== undefined ? { due: parseTime(due, tz, "due") } : {}),
            ...(start !== undefined ? { start: parseTime(start, tz, "start") } : {}),
            ...(weight !== undefined ? { priority: weight } : {}),
            description: text(description),
            location: text(location),
            categories: categories?.map((c) => c.trim()).filter(Boolean),
            completed,
            percent,
            alarms: alarmInputs(alarms, tz),
          };
          // Whether anything is to be changed can be told without asking Nextcloud.
          if (!hasFields(patch)) {
            return fail("Nothing to update: pass at least one field besides uid.", ["Fields: title, due, start, priority, description, location, categories, completed, percent, alarms."]);
          }
          const listId = await client.findCalendar(uid, "VTODO", await calendarIdOf(client, list));
          const reminder = await client.updateReminder(listId, uid, patch);
          const names = await calendarNames(client);
          const changed =
            completed === true
              ? "Reminder finished. To open it again call nextcloud_update_reminder with completed=false."
              : completed === false
                ? "Reminder opened again."
                : "Reminder updated. Only the fields you passed were written.";
          return ok({ ...reminderView(reminder, names, now(), tz) }, [changed]);
        },
      ),
  );

  // -------------------------------------------------------------- delete
  server.registerTool(
    "nextcloud_delete_reminder",
    {
      title: "Delete reminder",
      description: `Deletes a reminder FOR GOOD: Nextcloud has no trash bin for reminders. Requires confirm=true; ask the user before setting it.
dry_run=true shows what would be deleted and changes nothing.
For "I did this" use nextcloud_update_reminder with completed=true: it keeps the reminder and when it was finished.`,
      inputSchema: z.object({
        uid: uidSchema.describe("The reminder's uid."),
        list: calendarRefSchema.optional().describe("Only needed when the uid is in more than one list; an error says so."),
        confirm: z.boolean().optional().describe("Must be true to delete. Ask the user first."),
        dry_run: z.boolean().optional().describe("true: show what would be deleted; nothing is deleted."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ uid, list, confirm, dry_run }) =>
      guard("nextcloud_delete_reminder", { not_found: ["The uid does not name a reminder this account can see; it may be deleted already."] }, async () => {
        const listId = await client.findCalendar(uid, "VTODO", await calendarIdOf(client, list));
        const target = await client.getReminder(listId, uid);
        const names = await calendarNames(client);
        const keep = `To finish it instead and keep it: nextcloud_update_reminder with uid=${uid} and completed=true.`;
        if (dry_run) {
          return ok({ dry_run: true, would_delete: { ...reminderView(target, names, now(), tz), permanent: true } }, ["Nothing was deleted. To delete it call again with confirm=true.", keep]);
        }
        if (confirm !== true) {
          return fail("Deletion not confirmed. This deletes the reminder for good: Nextcloud has no trash bin for reminders.", [
            "Call with dry_run=true to see exactly what would be deleted.",
            `If the user really wants this, call again with uid=${uid} and confirm=true.`,
            keep,
          ]);
        }
        await client.deleteReminder(listId, uid);
        return ok({ uid, deleted: true, title: target.title }, ["It is gone for good: Nextcloud has no trash bin for reminders."]);
      }),
  );
}
