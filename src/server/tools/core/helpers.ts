/**
 * Shared helpers for the tools: the guard every handler runs inside, the date formats the model
 * sends, calendars found by id or title, and curated views of events and reminders.
 */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { addDays, dayIn, isDay, isRealDay, startOfDay, toZonedIso, zonedToUtcMs } from "../../domain/dates.js";
import { dueGroup, type DueGroup } from "../../domain/schedule.js";
import type { NextcloudClient } from "../../nextcloud/client.js";
import { NextcloudError, type NextcloudErrorCode } from "../../nextcloud/dav.js";
import { DAY_HOUR } from "../../nextcloud/ical.js";
import { buildRRule, describeRRule, WEEKDAYS, type RepeatInput } from "../../nextcloud/rrule.js";
import type { AlarmAction, AlarmInput, NcAlarm, NcCalendar, NcEventBase, NcReminder, TimeValue } from "../../nextcloud/types.js";
import { fail, failFrom } from "../respond.js";

// ---------------------------------------------------------------------------
// Errors and the guard every handler runs inside
// ---------------------------------------------------------------------------

/** A problem with what the model sent (as opposed to a Nextcloud failure). Never retried. */
export class InputError extends Error {
  constructor(
    message: string,
    readonly next: string[] = [],
  ) {
    super(message);
    this.name = "InputError";
  }
}

/** Recovery hints per error code for one tool. `default` applies to every failure of the tool. */
export type ErrorHints = { default?: string[] } & Partial<Record<NextcloudErrorCode, string[]>>;

/** What to do about each kind of Nextcloud failure, wherever it happens. */
export const NEXTCLOUD_HINTS: ErrorHints = {
  auth_failed: ["Nextcloud rejected this account's app password. The user has to sign in again; nothing can be done until then."],
  unreachable: ["Nextcloud is not reachable at its address. Check that the Nextcloud server is running."],
  connection_refused: ["Nextcloud refused the connection. Check that the Nextcloud server is running."],
  timeout: ["Nextcloud did not answer in time. Try once more; if it keeps failing, the server is busy."],
  server_error: ["Nextcloud itself failed. Try once more; if it keeps failing, look at Nextcloud's log."],
  forbidden: ["Nextcloud refused: this account may not change that calendar or list."],
  list_read_only: ["That calendar or list is read-only for this account. Use another one (nextcloud_workspace_metadata lists them) or ask its owner for permission."],
  unsupported_list: ["Events go into a calendar and reminders into a reminder list. nextcloud_workspace_metadata shows which is which; nextcloud_manage_calendar creates a missing one."],
  list_not_found: ["Use an id or a title from nextcloud_workspace_metadata."],
  conflict: ["It exists already, or its name is taken: a deleted calendar keeps its name for as long as it is in the calendar trash. Use what exists, or choose another name."],
  not_found: ["It does not exist, or this account cannot see it. List what there is with nextcloud_list_events or nextcloud_list_reminders."],
  ambiguous_uid: ["Say which calendar it is in with the calendar parameter."],
  invalid_input: ["Change what was passed and call again."],
  invalid_ical: ["Nextcloud refused the data; `detail` says why. Change that and call again."],
  precondition_failed: ["Someone else changed this item in the meantime. Read it again and apply the change to what is there now."],
  locked: ["The item is locked in Nextcloud; try again in a moment."],
  insufficient_storage: ["Nextcloud has no space left; the user has to free some."],
  rate_limited: ["Nextcloud limits how many calendars an account can make in an hour. Use a calendar that exists (nextcloud_workspace_metadata lists them), or try again later."],
  calendar_limit: [
    "Nextcloud counts the calendars in its calendar trash too. Empty it in the Calendar app (Deleted calendars), or delete a calendar; the administrator of Nextcloud can raise the limit.",
  ],
};

export function pickHints(err: unknown, hints: ErrorHints): string[] {
  const out = [...(hints.default ?? [])];
  if (err instanceof InputError) out.push(...err.next);
  else if (err instanceof NextcloudError) out.push(...(hints[err.code] ?? NEXTCLOUD_HINTS[err.code] ?? []));
  return [...new Set(out)];
}

/** Runs a handler; any thrown error becomes a model-readable result with next steps. */
export async function guard(context: string, hints: ErrorHints, fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof InputError) return fail(err.message, pickHints(err, hints), "invalid_input");
    return failFrom(err, context, pickHints(err, hints));
  }
}

// ---------------------------------------------------------------------------
// Input schemas shared by several tools
// ---------------------------------------------------------------------------

export const DATE_FORMATS =
  "YYYY-MM-DD (a whole day), YYYY-MM-DDTHH:mm (the user's timezone) or a timestamp with its offset (2026-03-01T14:30:00+01:00). Empty string clears the date.";

export const dateHelp = (tz: string) =>
  `Use YYYY-MM-DD (a whole day), YYYY-MM-DDTHH:mm (in the user's timezone, ${tz}) or a full timestamp with its offset, such as 2026-03-01T14:30:00+01:00. Words like "tomorrow" have to be turned into a date first: \`now\` and \`today\` in any answer say what day it is.`;

/** A date parameter of a tool, with the formats it takes and the user's timezone. */
export const dateField = (what: string, tz: string) => z.string().max(40).describe(`${what} ${DATE_FORMATS} The user's timezone is ${tz}.`);

/** Whether at least one field of an update is set. */
export const hasFields = (obj: object) => Object.values(obj).some((v) => v !== undefined);

export const hexColorSchema = z.string().regex(/^#?[0-9A-Fa-f]{6}$/, "Use a 6-digit hex color such as #FF5733.");

/** A calendar or reminder list, by id or by title. */
export const calendarRefSchema = z
  .string()
  .min(1)
  .max(200)
  .describe(`A calendar or reminder list by its id (as nextcloud_workspace_metadata lists them) or by its title; a unique part of the title is enough.`);

/** A key the model chooses to make creating idempotent: it becomes the first part of the item's uid. */
export const keySchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .optional()
  .describe("Optional. A key of your choosing (letters, digits, dots, dashes) that makes the call idempotent: calling again with the same key returns the item that exists instead of a second one. Use it when a call may be retried.");

export const uidForKey = (key: string) => `${key}@nextcloud-mcp-apps`;

export const uidSchema = z.string().min(1).max(500).describe("The item's uid, as a list or create call returned it. It is the one identifier of an item; there is no need for anything else.");

export const PRIORITY_NAMES = ["none", "low", "medium", "high"] as const;
export type PriorityName = (typeof PRIORITY_NAMES)[number];
/** Priority as the model sends it: a name, or iCalendar's number 0-9. */
export type PriorityInput = PriorityName | number;

/** Priority as a name, or iCalendar's number 0-9 (1 is the most important, 9 the least). */
export const prioritySchema = z
  .union([z.enum(PRIORITY_NAMES), z.number().int().min(0).max(9)])
  .describe("Priority as a name (none, low, medium, high) or the iCalendar number 0-9 (1 is the most important, 9 the least; high = 1, medium = 5, low = 9). Omit to leave it as it is; do NOT default to medium.");

export const statusSchema = z.enum(["confirmed", "tentative", "cancelled"]).describe("confirmed (the default), tentative or cancelled.");

/** An alarm: so many minutes before, or at a fixed time. */
export const alarmSchema = (tz: string) =>
  z
    .object({
      minutes_before: z
        .number()
        .min(-525_600)
        .max(525_600)
        .optional()
        .describe("Minutes before the event starts (a reminder: before it is due). Negative: after it. 0: when it starts."),
      at: z.string().max(40).optional().describe(`A fixed time for the alarm: ${DATE_FORMATS} A day alone means 09:00 that day. The user's timezone is ${tz}.`),
      action: z.enum(["display", "email", "audio"]).optional().describe("display: a notification (the default). email: Nextcloud also mails the user. audio."),
    })
    .describe("An alarm. Give either minutes_before or at.");

/** How an event repeats, in plain terms. */
export const repeatSchema = z
  .object({
    frequency: z.enum(["daily", "weekly", "monthly", "yearly"]).describe("daily, weekly, monthly or yearly."),
    every: z.number().int().min(1).max(1000).optional().describe("Every n days, weeks, months or years. Default 1."),
    on: z
      .array(z.enum(WEEKDAYS))
      .max(7)
      .optional()
      .describe('Weekly: the days, as "mo", "tu", "we", "th", "fr", "sa", "su" ("weekdays" is mo, tu, we, th, fr). Default: the day the event starts.'),
    day_of_month: z.number().int().min(1).max(31).optional().describe("Monthly: the day of the month. Default: the day the event starts."),
    position: z.enum(["first", "second", "third", "fourth", "last"]).optional().describe('Monthly, together with weekday: "the first Friday".'),
    weekday: z.enum(WEEKDAYS).optional().describe("Monthly, together with position: the weekday."),
    until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.").optional().describe("The last day it repeats on, inclusive."),
    count: z.number().int().min(1).max(1000).optional().describe("How many times it repeats, the first time included."),
  })
  .describe("How the event repeats. End it with until or with count; with neither it repeats forever.");

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const FLOATING = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const WITH_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * A date the model typed:
 *  - "2026-03-01": a whole day.
 *  - "2026-03-01T14:30": a wall-clock time in the user's timezone.
 *  - anything with Z or an offset: that instant.
 * "" is null: it clears the date.
 */
export function parseTime(value: string, tz: string, what = "date"): TimeValue | null {
  const v = value.trim();
  if (v === "") return null;
  const day = v.slice(0, 10);
  let m = DATE_ONLY.exec(v);
  if (m) {
    if (!isRealDay(v)) throw new InputError(`"${v}" is not a real calendar date (in ${what}).`);
    return { day: v };
  }
  m = FLOATING.exec(v);
  if (m) {
    if (!isRealDay(day)) throw new InputError(`"${v}" is not a real calendar date (in ${what}).`);
    return { ms: zonedToUtcMs(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] ?? 0), tz) };
  }
  if (WITH_OFFSET.test(v)) {
    const ms = Date.parse(v.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    if (!Number.isNaN(ms)) return { ms };
  }
  throw new InputError(`Cannot read the ${what} "${value}".`, [dateHelp(tz)]);
}

/** Where a window a tool was given opens: the start of a day, or the time itself. */
export function startMs(value: TimeValue, tz: string): number {
  return "day" in value ? startOfDay(value.day, tz).getTime() : value.ms;
}

/** Where it closes: the end of a day (the start of the next one), or the time itself. */
export function endMs(value: TimeValue, tz: string): number {
  return "day" in value ? startOfDay(addDays(value.day, 1), tz).getTime() : value.ms;
}

/** "now", "today" and the timezone, at the top of every answer that has dates in it. */
export function timeContext(now: number, tz: string) {
  return { now: toZonedIso(now, tz), today: dayIn(tz, new Date(now)), timezone: tz };
}

// ---------------------------------------------------------------------------
// Alarms, priorities, rules
// ---------------------------------------------------------------------------

export function alarmInputs(alarms: z.infer<ReturnType<typeof alarmSchema>>[] | undefined, tz: string): AlarmInput[] | undefined {
  if (!alarms) return undefined;
  return alarms.map((a) => {
    const at = a.at?.trim() || undefined;
    // Exactly one of the two says when the alarm fires.
    if (a.minutes_before !== undefined && at) throw new InputError("An alarm takes either minutes_before or at, not both.", ['Examples: {"minutes_before": 30}, {"at": "2026-03-01T09:00"}.']);
    if (a.minutes_before === undefined && !at) throw new InputError("An alarm needs minutes_before or at: when does it ring?", ['Examples: {"minutes_before": 30}, {"at": "2026-03-01T09:00"}.']);
    const action = a.action?.toUpperCase() as AlarmAction | undefined;
    if (a.minutes_before !== undefined) return { action, minutesBefore: a.minutes_before };
    const time = parseTime(at!, tz, "alarm time")!;
    // A day alone stands for nine in the morning of that day.
    if (!("day" in time)) return { action, at: time.ms };
    const [y, m, d] = time.day.split("-").map(Number);
    return { action, at: zonedToUtcMs(y!, m!, d!, DAY_HOUR, 0, 0, tz) };
  });
}

/** The rule of an event from what the model gave: words, a raw RRULE, or "" / null to stop repeating. Undefined leaves the rule alone. */
export function rruleInput(rrule: string | undefined, repeat: RepeatInput | null | undefined, start: TimeValue, tz: string): string | null | undefined {
  if (rrule !== undefined && repeat !== undefined) throw new InputError("Give either repeat or rrule, not both.", ["repeat takes plain terms; rrule takes a rule such as FREQ=WEEKLY;BYDAY=MO,WE."]);
  if (repeat === null) return "";
  if (repeat) return buildRRule(repeat, start, tz);
  if (rrule === undefined) return undefined;
  return rrule.trim() || "";
}

export function priorityValue(priority: PriorityInput | undefined): number | undefined {
  if (priority === undefined) return undefined;
  if (typeof priority === "number") return priority;
  return { none: 0, low: 9, medium: 5, high: 1 }[priority];
}

export function priorityName(value: number): PriorityName {
  return value <= 0 ? "none" : value < 5 ? "high" : value === 5 ? "medium" : "low";
}

// ---------------------------------------------------------------------------
// Calendars and lists by id or title
// ---------------------------------------------------------------------------

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length]![b.length]!;
}

/** Titles that look like what was typed: a part of it, or a small edit distance. */
export function closestNames(query: string, names: string[], limit = 3): string[] {
  const q = query.trim().toLowerCase();
  return names
    .map((name) => {
      const n = name.toLowerCase();
      const score = n.includes(q) || q.includes(n) ? 0 : editDistance(q, n);
      return { name, score };
    })
    .filter((c) => c.score <= Math.max(2, Math.floor(q.length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((c) => c.name);
}

const norm = (s: string) => s.trim().toLowerCase();
const takesKind = (c: NcCalendar, kind: "events" | "reminders") => c.components.includes(kind === "events" ? "VEVENT" : "VTODO");

/**
 * The calendar (or reminder list) a name means: by id, by title, by a unique part of the title,
 * or by the closest title. Throws an InputError that lists what there is.
 */
export async function namedCalendar(client: NextcloudClient, ref: string): Promise<NcCalendar> {
  const all = await client.listCalendars(true);
  const q = norm(ref);
  const label = (c: NcCalendar) => `${c.title} (${c.id})`;
  const byId = all.find((c) => c.id.toLowerCase() === q);
  if (byId) return byId;
  const exact = all.filter((c) => norm(c.title) === q);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new InputError(`Several calendars or lists are called "${ref}".`, [`Pass the id of one of: ${exact.map(label).join("; ")}.`]);
  const partial = all.filter((c) => norm(c.title).includes(q));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) throw new InputError(`"${ref}" matches several calendars or lists.`, [`Pass the id of one of: ${partial.slice(0, 8).map(label).join("; ")}.`]);
  const close = closestNames(ref, all.map((c) => c.title));
  throw new InputError(`There is no calendar or list called "${ref}".`, [
    ...(close.length ? [`Did you mean ${close.map((c) => `"${c}"`).join(" or ")}?`] : []),
    "List them with nextcloud_workspace_metadata; create a missing one with nextcloud_manage_calendar.",
  ]);
}

/**
 * The calendar (or reminder list) the model meant. Without a name, the first one of that kind
 * this account may write to; `defaulted` says whether a name was given.
 */
export async function resolveCalendar(
  client: NextcloudClient,
  ref: string | undefined,
  kind: "events" | "reminders",
): Promise<{ calendar: NcCalendar; defaulted: boolean }> {
  if (ref?.trim()) return { calendar: await namedCalendar(client, ref), defaulted: false };
  const thing = kind === "events" ? "calendar" : "reminder list";
  const writable = (await client.listCalendars(true)).filter((c) => takesKind(c, kind) && c.writable);
  if (writable[0]) return { calendar: writable[0], defaulted: true };
  throw new InputError(`No ${thing} given, and this account has none it may write to.`, [
    `Create one with nextcloud_manage_calendar: action=create, kind="${kind}".`,
    "See what there is with nextcloud_workspace_metadata.",
  ]);
}

/** The id of the calendar or list a name means, or null when no name was given. */
export async function calendarIdOf(client: NextcloudClient, ref: string | undefined): Promise<string | null> {
  return ref?.trim() ? (await namedCalendar(client, ref)).id : null;
}

/** The same, for a tool that reads one kind of item: a calendar or list of the other kind is refused by name. */
export async function calendarIdOfKind(client: NextcloudClient, ref: string | undefined, kind: "events" | "reminders"): Promise<string | null> {
  if (!ref?.trim()) return null;
  const calendar = await namedCalendar(client, ref);
  if (!takesKind(calendar, kind)) {
    throw new InputError(
      kind === "events" ? `"${calendar.title}" is a reminder list: it holds reminders, not events.` : `"${calendar.title}" is a calendar: it holds events, not reminders.`,
      [`List what there is with nextcloud_manage_calendar (action=list), or leave the parameter out to read every ${kind === "events" ? "calendar" : "list"}.`],
    );
  }
  return calendar.id;
}

// ---------------------------------------------------------------------------
// Curated views: the shapes the model reads
// ---------------------------------------------------------------------------

/** Titles by id, to name the calendar an item is in. */
export async function calendarNames(client: NextcloudClient): Promise<Map<string, string>> {
  return new Map((await client.listCalendars()).map((c) => [c.id, c.title]));
}

/** A calendar or reminder list as the tools show it. */
export interface CalendarView {
  id: string;
  title: string;
  color: string | null;
  /** What may be put in it: events, reminders, or both. */
  accepts: ("events" | "reminders")[];
  writable: boolean;
  /** Someone else's calendar this account sees. */
  shared?: true;
}

export function calendarView(c: NcCalendar): CalendarView {
  const events = c.components.includes("VEVENT");
  const todos = c.components.includes("VTODO");
  return {
    id: c.id,
    title: c.title,
    color: c.color,
    accepts: events && todos ? ["events", "reminders"] : todos ? ["reminders"] : ["events"],
    writable: c.writable,
    ...(c.owned ? {} : { shared: true as const }),
  };
}

export function alarmView(a: NcAlarm): Record<string, unknown> {
  const view: Record<string, unknown> = a.minutesBefore !== null ? { minutes_before: a.minutesBefore } : { at: a.at };
  if (a.action !== "DISPLAY") view.action = a.action.toLowerCase();
  if (a.related === "end") view.related = "end";
  return view;
}

/** How much of a description a listing shows; the whole text comes from nextcloud_get_event. */
const DESCRIPTION_IN_LISTS = 160;

/** An event or one happening of one, as the tools show it. `detail` adds the whole description. */
export function eventView(
  e: NcEventBase & { rrule?: string | null; recurrenceId?: string | null; exception?: boolean; exceptions?: number },
  names: Map<string, string>,
  tz: string,
  detail = false,
): Record<string, unknown> {
  const view: Record<string, unknown> = {
    uid: e.uid,
    calendar_id: e.calendarId,
    calendar: names.get(e.calendarId) ?? null,
    title: e.title,
    start: e.start,
    // An all-day event is given its last day (included), so it is shown the same way.
    end: e.allDay ? addDays(e.end, -1) : e.end,
    all_day: e.allDay,
  };
  if (e.location) view.location = e.location;
  if (e.url) view.url = e.url;
  if (e.status) view.status = e.status.toLowerCase();
  if (e.rrule) {
    view.repeat = describeRRule(e.rrule, tz);
    view.rrule = e.rrule;
  }
  if (e.recurrenceId) view.recurrence_id = e.recurrenceId;
  if (e.exception) view.changed_occurrence = true;
  if (e.exceptions) view.changed_occurrences = e.exceptions;
  if (e.alarms.length) view.alarms = e.alarms.map(alarmView);
  if (e.description) {
    if (detail || e.description.length <= DESCRIPTION_IN_LISTS) view.description = e.description;
    else {
      view.description = `${e.description.slice(0, DESCRIPTION_IN_LISTS - 3)}…`;
      view.description_truncated = true;
    }
  }
  return view;
}

/** A reminder as the tools show it: when it is due, whether that is past, and how far it got. */
export function reminderView(r: NcReminder, names: Map<string, string>, now: number, tz: string): Record<string, unknown> {
  const done = r.status === "completed";
  const view: Record<string, unknown> = { uid: r.uid, list_id: r.listId, list: names.get(r.listId) ?? null, title: r.title };
  // Only an open reminder can be overdue; where it is due is what a model needs to group and sort.
  const group: DueGroup | null = done ? null : r.due ? dueGroup(r.due, now, tz) : "none";
  if (r.due) view.due = r.due;
  if (group) view.due_group = group;
  if (group === "overdue") view.overdue = true;
  if (r.start) view.start = r.start;
  if (r.priority) {
    view.priority = priorityName(r.priority);
    view.priority_value = r.priority;
  }
  if (r.percent) view.percent = r.percent;
  view.completed = done;
  if (r.completedAt) view.completed_at = r.completedAt;
  if (r.categories.length) view.categories = r.categories;
  if (r.alarms.length) view.alarms = r.alarms.map(alarmView);
  if (r.description) view.description = r.description;
  if (r.location) view.location = r.location;
  return view;
}

/** The moment a due date puts a reminder in order: the start of its day for a day, the time itself otherwise. */
const dueOrder = (due: string, tz: string) => (isDay(due) ? startOfDay(due, tz).getTime() : Date.parse(due));

/** Open reminders by their due date (those without one last), finished ones by when they were finished. */
export function sortReminders(reminders: NcReminder[], tz: string): NcReminder[] {
  const dueOrderOr = (r: NcReminder) => (r.due ? dueOrder(r.due, tz) : Number.MAX_SAFE_INTEGER);
  const finishedAt = (r: NcReminder) => (r.completedAt ? Date.parse(r.completedAt) : 0);
  return [...reminders].sort((a, b) => {
    // Open ones first.
    const finished = Number(a.status === "completed") - Number(b.status === "completed");
    if (finished) return finished;
    // Open ones by what is due first (the more important one first when both are due on the same day);
    // finished ones, latest first.
    if (a.status === "completed") return finishedAt(b) - finishedAt(a);
    const byDeadline = dueOrderOr(a) - dueOrderOr(b);
    if (byDeadline) return byDeadline;
    return b.priority - a.priority || a.title.localeCompare(b.title);
  });
}

/** How many open reminders fall into each group: overdue, today, the next 7 days, later, without a due date. */
export function dueCounts(reminders: NcReminder[], now: number, tz: string): Record<DueGroup, number> {
  const counts: Record<DueGroup, number> = { overdue: 0, today: 0, week: 0, later: 0, none: 0 };
  for (const r of reminders) {
    if (r.status !== "completed") counts[r.due ? dueGroup(r.due, now, tz) : "none"]!++;
  }
  return counts;
}
