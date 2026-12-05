import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolContext } from "../../context.js";
import { addDays, dayIn, startOfDay, toZonedIso } from "../../domain/dates.js";
import type { EventInput, EventPatch, NcOccurrence, TimeValue } from "../../nextcloud/types.js";
import { describeRRule } from "../../nextcloud/rrule.js";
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
  endMs,
  eventView,
  guard,
  hasFields,
  InputError,
  keySchema,
  parseTime,
  repeatSchema,
  resolveCalendar,
  rruleInput,
  startMs,
  statusSchema,
  timeContext,
  uidForKey,
  uidSchema,
} from "./helpers.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

/** "2026-03-01T00:00:00+01:00 to 2026-03-08T00:00:00+01:00" */
const windowText = (from: number, to: number, tz: string) => `${toZonedIso(from, tz)} to ${toZonedIso(to, tz)}`;

export function registerEventTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;
  const tz = ctx.config.timezone;
  const now = () => Date.now();

  // ---------------------------------------------------------------- list
  server.registerTool(
    "nextcloud_list_events",
    {
      title: "List events",
      description: `What is on the calendar in a time window, repeating events expanded into their single happenings.
Default window: today and the 7 days after it. With \`search\` and no window: 30 days back to a year ahead.
Answers "what's on my calendar this week" and finds one event (search matches title, description and location).
Every happening carries the event's uid; a happening of a repeating event also its recurrence_id, which names that one.`,
      inputSchema: z.object({
        from: dateField("First day or time of the window. Default: the start of today.", tz).optional(),
        to: dateField("Last day (the whole day) or time of the window. Default: 7 days after the window opens.", tz).optional(),
        days: z.number().int().min(1).max(366).optional().describe("Length of the window in days, from `from` or from today. Not used when `to` is given."),
        calendar: calendarRefSchema.optional().describe("Only this calendar. Default: every calendar this account can read."),
        search: z.string().max(200).optional().describe("Text to find, case-insensitive, in the title, description or location."),
        limit: z.number().int().min(1).max(1000).optional().describe("The most happenings to return. Default 200."),
      }),
      annotations: READ,
    },
    ({ from, to, days, calendar, search, limit }) =>
      guard(
        "nextcloud_list_events",
        { default: ["List the calendars with nextcloud_workspace_metadata and try a smaller window."] },
        async () => {
          const at = now();
          const today = dayIn(tz, new Date(at));
          const searching = Boolean(search?.trim());
          const length = days ?? 7;
          const fromValue = from ? parseTime(from, tz, "from")! : null;
          const toValue = to ? parseTime(to, tz, "to")! : null;
          const dayOf = (v: { day: string } | { ms: number }) => ("day" in v ? v.day : dayIn(tz, new Date(v.ms)));
          // The days the window covers. Without `from` it opens `length` days before `to`; a search
          // without a window looks 30 days back and a year ahead.
          const firstDay = fromValue ? dayOf(fromValue) : toValue ? addDays(dayOf(toValue), -(length - 1)) : addDays(today, searching ? -30 : 0);
          const lastDay = toValue ? dayOf(toValue) : addDays(firstDay, searching ? 395 : length - 1);
          const fromMs = fromValue ? startMs(fromValue, tz) : startOfDay(firstDay, tz).getTime();
          const toMs = toValue ? endMs(toValue, tz) : startOfDay(addDays(lastDay, 1), tz).getTime();
          if (toMs <= fromMs) throw new InputError("The window closes before it opens: `to` must be after `from`.", [dateHelp(tz)]);
          const only = await calendarIdOfKind(client, calendar, "events");

          const { occurrences, notes } = await client.listEvents({ from: fromMs, to: toMs }, only ? [only] : undefined);
          const names = await calendarNames(client);
          const q = search?.trim().toLowerCase();
          const hits = q ? occurrences.filter((o) => [o.title, o.description ?? "", o.location ?? ""].some((s) => s.toLowerCase().includes(q!))) : occurrences;
          const max = limit ?? 200;
          const shown = hits.slice(0, max);

          const next: string[] = [];
          if (!hits.length) {
            next.push(
              q
                ? `Nothing matches "${search!.trim()}" between ${windowText(fromMs, toMs, tz)}. Widen the window with from and to, or use another word.`
                : `Nothing is on the calendar between ${windowText(fromMs, toMs, tz)}. Widen the window with from and to (or days).`,
            );
          } else {
            next.push("For the whole description of one event call nextcloud_get_event with its uid.");
          }
          if (hits.length > max) next.push(`Showing ${max} of ${hits.length}: raise limit, or make the window smaller.`);
          if (only && hits.length) next.push("Only the calendar that was asked for was read; leave calendar out to see every calendar.");
          for (const note of notes) next.push(note);
          if (occurrences.some((o) => o.recurrenceId)) next.push("To change one happening of a repeating event, pass its recurrence_id as occurrence to nextcloud_update_event or nextcloud_delete_event.");

          return ok(
            {
              ...timeContext(at, tz),
              from: toZonedIso(fromMs, tz),
              to: toZonedIso(toMs, tz),
              calendar: only ? (names.get(only) ?? only) : null,
              search: search?.trim() || null,
              count: shown.length,
              matched: hits.length,
              events: shown.map((o: NcOccurrence) => eventView(o, names, tz)),
              ...(notes.length ? { notes } : {}),
            },
            next,
          );
        },
      ),
  );

  // ----------------------------------------------------------------- get
  server.registerTool(
    "nextcloud_get_event",
    {
      title: "Get event",
      description: `One event with everything it has: its whole description, alarms, the rule of a repeating event and how many of its happenings were changed on their own.
Use it before changing an event you did not just create: it shows what is set now.`,
      inputSchema: z.object({
        uid: uidSchema.describe("The event's uid."),
        calendar: calendarRefSchema.optional().describe("Only needed when the uid is in more than one calendar; an error says so."),
      }),
      annotations: READ,
    },
    ({ uid, calendar }) =>
      guard("nextcloud_get_event", {}, async () => {
        const calendarId = await client.findCalendar(uid, "VEVENT", await calendarIdOf(client, calendar));
        const event = await client.getEvent(calendarId, uid);
        const names = await calendarNames(client);
        const next = [
          `Change it with nextcloud_update_event (uid ${event.uid}). To change only one happening of a repeating event, pass its recurrence_id as occurrence.`,
          "Delete it with nextcloud_delete_event; it asks for confirm=true.",
        ];
        if (event.rrule) next.push(`It repeats: ${describeRRule(event.rrule, tz)} nextcloud_list_events shows the single happenings.`);
        return ok(eventView(event, names, tz, true), next);
      }),
  );

  // -------------------------------------------------------------- create
  server.registerTool(
    "nextcloud_create_event",
    {
      title: "Create event",
      description: `Create an event.
- When: \`start\` alone is one hour; with \`end\` it lasts until then. A day alone (2026-03-05) makes an all-day event, with \`end\` its last day.
- Where: \`calendar\` by id or title; without it the first calendar this account may write to (the answer says which).
- Repeating: \`repeat\` in plain terms (frequency, every, on, until, count); \`rrule\` only for what repeat cannot say.
- Alarms: [{"minutes_before": 30}], or [{"at": "2026-03-01T09:00"}].
- \`key\` makes the call idempotent: a retry with the same key returns the event that exists.
Returns the event with its uid, which every later call uses.`,
      inputSchema: z.object({
        title: z.string().min(1).max(500).describe("Title."),
        start: dateField("When it starts. Required. A day alone makes an all-day event.", tz),
        end: dateField("When it ends. For an all-day event its last day, included; for a timed event a time (not included).", tz).optional(),
        calendar: calendarRefSchema.optional().describe("Where it goes. Default: the first calendar this account may write to (nextcloud_workspace_metadata lists them)."),
        all_day: z.boolean().optional().describe("true for an all-day event. A start that is a day alone already means one."),
        description: z.string().max(20000).optional().describe("Notes, the agenda, links."),
        location: z.string().max(1000).optional().describe("Where it is, or a room."),
        url: z.string().max(2000).optional().describe("A link, e.g. to the video call."),
        repeat: repeatSchema.optional(),
        rrule: z.string().max(500).optional().describe("A recurrence rule as iCalendar writes it (FREQ=WEEKLY;BYDAY=MO,WE), for what repeat cannot say."),
        alarms: z.array(alarmSchema(tz)).max(10).optional().describe("Alarms. Replaces the alarms of the event."),
        status: statusSchema.optional(),
        key: keySchema.optional(),
      }),
      annotations: { ...WRITE, idempotentHint: false },
    },
    ({ title, start, end, calendar, all_day, description, location, url, repeat, rrule, alarms, status, key }) =>
      guard(
        "nextcloud_create_event",
        {
          invalid_input: ["Check the dates (start before end), the repeat rule and the alarms.", dateHelp(tz)],
          precondition_failed: ["The key was used before, for another event, or the uid is taken. Read the event there is and change that one."],
        },
        async () => {
          let startValue = parseTime(start, tz, "start");
          if (!startValue) throw new InputError("start is required: when does the event begin?", [dateHelp(tz)]);
          if (all_day === false && "day" in startValue) {
            throw new InputError("start is a day alone, which makes an all-day event. Give a time (2026-03-05T14:30) for a timed event.", [dateHelp(tz)]);
          }
          let endValue = end !== undefined ? parseTime(end, tz, "end") : undefined;
          if (endValue === null) throw new InputError("end was emptied: leave it out instead of passing \"\".", [dateHelp(tz)]);
          // all_day wins over a time: the event takes the whole day the time lies on.
          if (all_day === true) {
            const dayOf = (v: TimeValue) => ("day" in v ? v : { day: dayIn(tz, new Date(v.ms)) });
            startValue = dayOf(startValue);
            if (endValue) endValue = dayOf(endValue);
          }
          // An all-day event's last day is what people say; iCalendar's DTEND is the day after it.
          const last = endValue && "day" in startValue && "day" in endValue ? { day: addDays(endValue.day, 1) } : endValue;
          const { calendar: target, defaulted } = await resolveCalendar(client, calendar, "events");
          const input: EventInput = {
            title: title.trim(),
            start: startValue,
            ...(last ? { end: last } : {}),
            description: description ?? null,
            location: location ?? null,
            url: url ?? null,
            rrule: rruleInput(rrule, repeat, startValue, tz) ?? undefined,
            alarms: alarmInputs(alarms, tz),
            status: status?.toUpperCase() ?? null,
          };
          const { event, created } = await client.createEvent(target.id, input, key ? uidForKey(key) : undefined);
          const names = await calendarNames(client);
          const next = [
            created
              ? `Event created; its uid is ${event.uid}. Change it with nextcloud_update_event, delete it with nextcloud_delete_event.`
              : `That key was used before: this is the event that exists, and nothing was created twice. Change it with nextcloud_update_event.`,
          ];
          if (defaulted) next.push(`No calendar was given, so it went to "${target.title}" (${target.id}). Pass calendar to choose another.`);
          if (event.rrule) next.push(`It repeats: ${describeRRule(event.rrule, tz)} nextcloud_list_events shows its single happenings.`);
          if (!event.alarms.length) next.push("It has no alarm. Add one with nextcloud_update_event and alarms if the user wants a reminder.");
          return ok({ ...eventView(event, names, tz, true), created }, next);
        },
      ),
  );

  // -------------------------------------------------------------- update
  server.registerTool(
    "nextcloud_update_event",
    {
      title: "Update event",
      description: `Change an event. Only the fields you pass are written; everything else stays as it is.
- Without \`occurrence\` the whole event changes (of a repeating event: every happening that was not changed on its own).
- With \`occurrence\`, the recurrence_id of one happening from nextcloud_list_events, only that happening changes.
- Dates as in nextcloud_create_event. A start that is a day alone turns it into an all-day event. "" clears description, location or url.
- \`repeat\` replaces the rule; repeat=null (or rrule="") stops the repeating. \`alarms\` replaces the alarms; [] removes them.
Call nextcloud_get_event first for an event you did not just create.`,
      inputSchema: z.object({
        uid: uidSchema.describe("The event's uid."),
        calendar: calendarRefSchema.optional().describe("Only needed when the uid is in more than one calendar; an error says so."),
        occurrence: z.string().max(60).optional().describe("The recurrence_id of one happening of a repeating event: only that one changes."),
        title: z.string().min(1).max(500).optional().describe("New title."),
        start: dateField("New start. A day alone makes it an all-day event.", tz).optional(),
        end: dateField("New end: for an all-day event its last day, included; for a timed event a time.", tz).optional(),
        description: z.string().max(20000).optional().describe('Notes. "" clears them.'),
        location: z.string().max(1000).optional().describe('Where it is. "" clears it.'),
        url: z.string().max(2000).optional().describe("A link. \"\" clears it."),
        repeat: repeatSchema.nullable().optional().describe("How it repeats from now on. null: it stops repeating."),
        rrule: z.string().max(500).optional().describe('A recurrence rule as iCalendar writes it, for what repeat cannot say. "": it stops repeating.'),
        alarms: z.array(alarmSchema(tz)).max(10).optional().describe("The alarms of the event from now on. [] removes them."),
        status: statusSchema.optional(),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    ({ uid, calendar, occurrence, title, start, end, description, location, url, repeat, rrule, alarms, status }) =>
      guard(
        "nextcloud_update_event",
        {
          invalid_input: ["Check the dates (start before end), the repeat rule and the alarms.", dateHelp(tz)],
          precondition_failed: ["Someone else changed the event in the meantime. Call nextcloud_get_event and apply the change to what is there now."],
          not_found: ["The uid does not name an event this account can see. Find it with nextcloud_list_events (search)."],
        },
        async () => {
          // Whether anything is to be changed can be told without asking Nextcloud.
          if ([title, start, end, description, location, url, repeat, rrule, alarms, status].every((v) => v === undefined)) {
            return fail("Nothing to update: pass at least one field besides uid.", ["Fields: title, start, end, description, location, url, repeat (or rrule), alarms, status."]);
          }
          const calendarId = await client.findCalendar(uid, "VEVENT", await calendarIdOf(client, calendar));
          // The event as it is tells what a rule that leaves the day unsaid means.
          const current = await client.getEvent(calendarId, uid);
          if (occurrence && !current.rrule) throw new InputError("occurrence was given, but this event does not repeat. Leave it out to change the whole event.");
          if (occurrence && (repeat !== undefined || rrule !== undefined)) {
            throw new InputError("A single happening cannot change how the event repeats. Leave out repeat and rrule, or leave out occurrence to change the whole series.");
          }
          const startValue = start !== undefined ? parseTime(start, tz, "start") : undefined;
          if (startValue === null) throw new InputError("start was emptied: an event always has a start. Leave it out to keep it.", [dateHelp(tz)]);
          const endValue = end !== undefined ? parseTime(end, tz, "end") : undefined;
          if (endValue === null) throw new InputError("end was emptied: leave it out to keep it.", [dateHelp(tz)]);
          const newStart: EventInput["start"] = startValue ?? (current.allDay ? { day: current.start } : { ms: Date.parse(current.start) });
          // An all-day event's last day is what people say; iCalendar's DTEND is the day after it.
          const last = endValue && "day" in newStart && "day" in endValue ? { day: addDays(endValue.day, 1) } : endValue;
          const text = (value: string | undefined) => (value === undefined ? undefined : value.trim() || null);
          const patch: EventPatch = {
            ...(title !== undefined ? { title: title.trim() } : {}),
            ...(startValue ? { start: startValue } : {}),
            ...(last ? { end: last } : {}),
            description: text(description),
            location: text(location),
            url: text(url),
            ...(repeat !== undefined || rrule !== undefined ? { rrule: rruleInput(rrule, repeat, newStart, tz) } : {}),
            alarms: alarmInputs(alarms, tz),
            status: status?.toUpperCase(),
          };
          if (!hasFields(patch)) {
            return fail("Nothing to update: pass at least one field besides uid.", ["Fields: title, start, end, description, location, url, repeat (or rrule), alarms, status."]);
          }
          const series = await client.updateEvent(calendarId, uid, patch, occurrence);
          // Of a repeating event changed on its own happening, that happening is what was asked for.
          const event = occurrence ? await client.getOccurrence(calendarId, uid, occurrence) : series;
          if (!event) {
            return fail("That happening is not part of this event's series.", ["Use a recurrence_id from nextcloud_list_events, or leave occurrence out to change the whole series."]);
          }
          const names = await calendarNames(client);
          return ok(
            { ...eventView(event, names, tz, true), ...(occurrence ? { occurrence } : {}) },
            [
              occurrence
                ? "Only this happening was changed; the other happenings of the series are as before."
                : "Event updated. Only the fields you passed were written.",
              event.rrule ? `It repeats: ${describeRRule(event.rrule, tz)}` : "It does not repeat.",
            ],
          );
        },
      ),
  );

  // -------------------------------------------------------------- delete
  server.registerTool(
    "nextcloud_delete_event",
    {
      title: "Delete event",
      description: `Deletes an event FOR GOOD: Nextcloud has no trash bin for events. Requires confirm=true; ask the user before setting it.
dry_run=true shows what would be deleted and changes nothing.
With \`occurrence\` (the recurrence_id of one happening of a repeating event) only that happening goes; the rest of the series stays.
To take an event off the calendar without losing it, set status="cancelled" with nextcloud_update_event.`,
      inputSchema: z.object({
        uid: uidSchema.describe("The event's uid."),
        calendar: calendarRefSchema.optional().describe("Only needed when the uid is in more than one calendar; an error says so."),
        occurrence: z.string().max(60).optional().describe("The recurrence_id of one happening of a repeating event: only that one is deleted."),
        confirm: z.boolean().optional().describe("Must be true to delete. Ask the user first."),
        dry_run: z.boolean().optional().describe("true: show what would be deleted; nothing is deleted."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ uid, calendar, occurrence, confirm, dry_run }) =>
      guard("nextcloud_delete_event", { not_found: ["The uid does not name an event this account can see; it may be deleted already."] }, async () => {
        const calendarId = await client.findCalendar(uid, "VEVENT", await calendarIdOf(client, calendar));
        const target = occurrence ? await client.getOccurrence(calendarId, uid, occurrence) : await client.getEvent(calendarId, uid);
        if (!target) return fail("That happening is not part of this event's series.", ["Use a recurrence_id from nextcloud_list_events, or leave occurrence out."]);
        const scope = occurrence ? "occurrence" : target.rrule ? "series" : "event";
        const names = await calendarNames(client);
        const again = `uid=${uid}${occurrence ? " and the same occurrence" : ""}`;
        const keep = `To keep it but take it off the calendar: nextcloud_update_event with uid=${uid} and status="cancelled".`;
        if (dry_run) {
          return ok({ dry_run: true, would_delete: { ...eventView(target, names, tz, true), scope, permanent: true } }, [
            `Nothing was deleted. To delete it call again with confirm=true.`,
            ...(scope === "series" ? ["It is a repeating event: without occurrence the whole series goes; with occurrence=<recurrence_id> only one happening does."] : []),
            keep,
          ]);
        }
        if (confirm !== true) {
          return fail(`Deletion not confirmed. This deletes the ${scope} for good: Nextcloud has no trash bin for events.`, [`Call with dry_run=true to see exactly what would be deleted.`, `If the user really wants this, call again with ${again} and confirm=true.`, keep]);
        }
        const deleted = await client.deleteEvent(calendarId, uid, occurrence);
        return ok({ uid, deleted: true, scope: deleted, title: target.title }, ["It is gone for good: Nextcloud has no trash bin for events."]);
      }),
  );
}
