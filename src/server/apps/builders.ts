/**
 * Builds the view payloads (structuredContent) and the matching text summaries for the model.
 * The model never sees structuredContent, so every builder also returns `summary`.
 */
import type { AgendaDay, AgendaView, CalendarView, EventCard, ReminderCard, ReminderGrouping, RemindersView } from "../../shared/views.js";
import type { ToolContext } from "../context.js";
import { addDays, dayIn, startOfDay, startOfWeek } from "../domain/dates.js";
import { dueGroup } from "../domain/schedule.js";
import type { NcReminder } from "../nextcloud/types.js";
import { calendarIdOfKind, InputError, parseTime, sortReminders } from "../tools/core/helpers.js";
import { dueDayOf, filterReminders } from "../tools/core/reminderFilters.js";
import { eventCard, loadBase, meta, reminderCard, type Base } from "./data.js";

export interface Built<T> {
  view: T;
  summary: string;
}

/** A problem with what the model asked of a view; `next` says what to do instead. */
export class ViewInputError extends Error {
  constructor(
    message: string,
    readonly next: string[],
  ) {
    super(message);
    this.name = "ViewInputError";
  }
}

/** The most items one day of a view carries, so that a crowded calendar stays readable and quick. */
const MAX_PER_DAY = 60;
const MAX_REMINDERS = 500;
/** Weeks loaded around the shown one: the view grows into them when the user scrolls on. */
const WEEKS_AROUND = 6;

// ---------------------------------------------------------------- input

/** The day an argument names, whichever way it was written; null when it was not given (or is empty). */
function dayArg(value: string | undefined, tz: string, what: string): string | null {
  if (value === undefined || value.trim() === "") return null;
  try {
    const time = parseTime(value, tz, what)!;
    return "day" in time ? time.day : dayIn(tz, new Date(time.ms));
  } catch (err) {
    throw asViewInput(err);
  }
}

/** The calendar or list an argument names; null when none was given. */
async function calendarArg(ctx: ToolContext, base: Base, ref: string | undefined, kind: "events" | "reminders"): Promise<{ id: string; title: string } | null> {
  if (!ref?.trim()) return null;
  let id: string | null;
  try {
    id = await calendarIdOfKind(ctx.client, ref, kind);
  } catch (err) {
    throw asViewInput(err);
  }
  return id ? { id, title: base.names.get(id) ?? id } : null;
}

function asViewInput(err: unknown): unknown {
  return err instanceof InputError ? new ViewInputError(err.message, err.next) : err;
}

// ---------------------------------------------------------------- text

const atNoon = (day: string) => new Date(`${day}T12:00:00Z`);
const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
const DAY_YEAR = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const MONTH = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "long", year: "numeric" });
const DAY_SHORT = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });

/** "Sat 5 Dec", or "Sat 5 Dec 2027" for another year than today's. */
export function dayLabel(day: string, today: string): string {
  return (day.slice(0, 4) === today.slice(0, 4) ? DAY : DAY_YEAR).format(atNoon(day));
}

const dayOnly = (value: string) => value.length === 10;

/** The wall-clock time of an ISO time in the user's zone, which is what its text shows: "14:30". */
const timeOf = (iso: string) => /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(iso)?.[1] ?? "";

/** When something is due: "Sat 5 Dec", or "Sat 5 Dec 14:30". */
function dueLabel(due: string, today: string): string {
  return dayOnly(due) ? dayLabel(due, today) : `${dayLabel(due.slice(0, 10), today)} ${timeOf(due)}`;
}

/** Whole days a due date lies before today. */
function daysLate(due: string, today: string, tz: string): number {
  const [y, m, d] = dueDayOf(due, tz).split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  return Math.round((Date.UTC(ty!, tm! - 1, td!) - Date.UTC(y!, m! - 1, d!)) / 86_400_000);
}

function list(lines: string[], max = 8): string {
  if (lines.length === 0) return "  (nothing)";
  const shown = lines.slice(0, max);
  if (lines.length > max) shown.push(`  - … and ${lines.length - max} more`);
  return shown.join("\n");
}

/** How the model names an item: its uid everywhere, and for a happening of a series the occurrence. */
function refOf(e: EventCard): string {
  return ` · uid:${e.uid}${e.occurrence ? ` · occurrence:${e.occurrence}` : ""}`;
}

function eventLine(e: EventCard): string {
  if (e.allDay) {
    const span = e.end !== e.start ? ` ${DAY_SHORT.format(atNoon(e.start))} to ${DAY_SHORT.format(atNoon(e.end))}` : "";
    return `  - All day${span}: ${e.title} (${e.calendarTitle})${refOf(e)}`;
  }
  const where = e.location ? `, ${e.location}` : "";
  const note = e.changed ? " · this happening was changed on its own" : e.repeats ? ` · repeats: ${e.repeats}` : "";
  return `  - ${timeOf(e.start)}–${timeOf(e.end)} ${e.title} (${e.calendarTitle})${where}${refOf(e)}${note}`;
}

/** "Pay the invoice (Tasks), due Tue 1 Dec (4 days overdue) · uid:late". */
function reminderText(r: ReminderCard, today: string, now: number, tz: string): string {
  const listName = r.listTitle ? ` (${r.listTitle})` : "";
  let text = `${r.title}${listName}, no due date`;
  if (r.due) {
    text = `${r.title}${listName}, due ${dueLabel(r.due, today)}`;
    if (!r.completed && dueGroup(r.due, now, tz) === "overdue") {
      const days = daysLate(r.due, today, tz);
      text += ` (${days} day${days === 1 ? "" : "s"} overdue)`;
    }
  }
  return `${text} · uid:${r.uid}`;
}

// ---------------------------------------------------------------- events

/** Whether an event takes any part of the day. An all-day event's end is its last day, included. */
export function coversDay(e: EventCard, day: string, tz: string): boolean {
  if (e.allDay) return e.start <= day && e.end >= day;
  const from = startOfDay(day, tz).getTime();
  return Date.parse(e.start) < startOfDay(addDays(day, 1), tz).getTime() && Date.parse(e.end) > from;
}

/** Whether an event takes any part of the days from `from` to `to`. */
export function coversRange(e: EventCard, from: string, to: string): boolean {
  return e.start.slice(0, 10) <= to && e.end.slice(0, 10) >= from;
}

/** Every happening from the first day to the last, both included, of one calendar or of all. */
export async function eventsBetween(ctx: ToolContext, base: Base, from: string, to: string, calendarId: string | null): Promise<{ events: EventCard[]; notes: string[] }> {
  const tz = ctx.config.timezone;
  const { occurrences, notes } = await ctx.client.listEvents({ from: startOfDay(from, tz).getTime(), to: startOfDay(addDays(to, 1), tz).getTime() }, calendarId ? [calendarId] : undefined);
  return { events: occurrences.map((o) => eventCard(o, base, tz)), notes };
}

// ---------------------------------------------------------------- agenda

export interface AgendaArgs {
  days?: number;
  calendar?: string;
}

export async function buildAgenda(ctx: ToolContext, args: AgendaArgs = {}): Promise<Built<AgendaView>> {
  const tz = ctx.config.timezone;
  const base = await loadBase(ctx);
  const n = args.days ?? 7;
  if (!Number.isInteger(n) || n < 1 || n > 14) {
    throw new ViewInputError(`days must be a whole number from 1 to 14, not "${args.days}".`, ["With no days the agenda shows today and the 6 days after it."]);
  }
  const only = await calendarArg(ctx, base, args.calendar, "events");
  const { today } = base;
  const lastDay = addDays(today, n - 1);

  const [loaded, listed] = await Promise.all([eventsBetween(ctx, base, today, lastDay, only?.id ?? null), ctx.client.listReminders()]);
  const notes = [...loaded.notes, ...listed.notes];

  // Reminders with a date: the overdue ones apart, the rest on the day they are due.
  const open = listed.reminders.filter((r) => r.status !== "completed");
  const overdue = sortReminders(filterReminders(listed.reminders, { overdue: true }, base.now, tz), tz);
  const onDay = new Map<string, NcReminder[]>();
  for (const r of open) {
    if (!r.due) continue;
    const day = dueDayOf(r.due, tz);
    if (day < today || day > lastDay) continue;
    onDay.set(day, [...(onDay.get(day) ?? []), r]);
  }
  const byTime = (a: NcReminder, b: NcReminder) =>
    // At a time first, in order of time; for a whole day after them, the more important first.
    Number(dayOnly(a.due!)) - Number(dayOnly(b.due!)) || a.due!.localeCompare(b.due!) || b.priority - a.priority || a.title.localeCompare(b.title);

  const days: AgendaDay[] = [];
  for (let i = 0; i < n; i++) {
    const day = addDays(today, i);
    days.push({
      day,
      events: loaded.events.filter((e) => coversDay(e, day, tz)).slice(0, MAX_PER_DAY),
      reminders: [...(onDay.get(day) ?? [])].sort(byTime).slice(0, MAX_PER_DAY).map((r) => reminderCard(r, base)),
    });
  }
  if (overdue.length > MAX_PER_DAY) notes.push(`Only the first ${MAX_PER_DAY} of ${overdue.length} overdue reminders are shown.`);

  const sourceArgs: Record<string, unknown> = {};
  if (args.days !== undefined) sourceArgs.days = n;
  if (only) sourceArgs.calendar = only.id;
  const view: AgendaView = {
    view: "agenda",
    days,
    overdue: overdue.slice(0, MAX_PER_DAY).map((r) => reminderCard(r, base)),
    undated: open.filter((r) => !r.due).length,
    counts: {
      events: days.reduce((sum, d) => sum + d.events.length, 0),
      reminders: days.reduce((sum, d) => sum + d.reminders.length, 0),
      overdue: overdue.length,
    },
    notes,
    ...meta(ctx, base, "nextcloud_show_agenda", sourceArgs),
  };

  const summary = [
    `Agenda for ${dayLabel(today, today)} to ${dayLabel(lastDay, today)} (${tz}): ${view.counts.events} events, ${view.counts.reminders} reminders due, ${overdue.length} overdue, ${view.undated} without a date.`,
    ...(overdue.length ? [`Overdue:\n${list(overdue.slice(0, MAX_PER_DAY).map((r) => `  - ${reminderText(reminderCard(r, base), today, base.now, tz)}`))}`] : []),
    ...days.map((d) => {
      const lines = [...d.events.map(eventLine), ...d.reminders.map((r) => `  - Due: ${reminderText(r, today, base.now, tz)}`)];
      return `${dayLabel(d.day, today)}${d.day === today ? " (today)" : ""}:\n${list(lines)}`;
    }),
    "The user sees this as an interactive agenda: reminders can be ticked off and items open in a side panel. Do not repeat the lists back in full.",
  ].join("\n\n");
  return { view, summary };
}

// ---------------------------------------------------------------- calendar

export interface CalendarArgs {
  mode?: "week" | "month";
  date?: string;
  calendar?: string;
}

/** The month grid always has six rows, from the Monday before the 1st at the earliest. */
export const MONTH_GRID_DAYS = 42;

export async function buildCalendar(ctx: ToolContext, args: CalendarArgs = {}): Promise<Built<CalendarView>> {
  const tz = ctx.config.timezone;
  const base = await loadBase(ctx);
  const mode = args.mode ?? "week";
  if (mode !== "week" && mode !== "month") throw new ViewInputError(`mode must be "week" or "month", not "${args.mode}".`, []);
  const anchor = dayArg(args.date, tz, "date") ?? base.today;
  const only = await calendarArg(ctx, base, args.calendar, "events");

  // What is shown, and the wider window loaded around it: the view grows into it when the user scrolls on.
  const monday = startOfWeek(anchor);
  const monthStart = `${anchor.slice(0, 7)}-01`;
  const monthEnd = addDays(addDays(monthStart, 32).slice(0, 8) + "01", -1);
  const week = mode === "week";
  const shownFrom = week ? monday : monthStart;
  const shownTo = week ? addDays(monday, 6) : monthEnd;
  const gridStart = week ? monday : startOfWeek(monthStart);
  const from = addDays(gridStart, week ? -WEEKS_AROUND * 7 : -14);
  const to = addDays(gridStart, week ? (WEEKS_AROUND + 1) * 7 - 1 : 14 + MONTH_GRID_DAYS);
  const title = week ? `Week of ${DAY_SHORT.format(atNoon(shownFrom))} to ${DAY.format(atNoon(shownTo))}` : MONTH.format(atNoon(monthStart));
  const loaded = await eventsBetween(ctx, base, from, to, only?.id ?? null);

  const sourceArgs: Record<string, unknown> = { mode };
  if (args.date !== undefined) sourceArgs.date = anchor;
  if (only) sourceArgs.calendar = only.id;
  const view: CalendarView = {
    view: "calendar",
    mode,
    anchor,
    from,
    to,
    calendarId: only?.id ?? null,
    calendarTitle: only?.title ?? null,
    events: loaded.events,
    notes: loaded.notes,
    ...meta(ctx, base, "nextcloud_show_calendar", sourceArgs),
  };

  // What is on the days shown, day by day, for the model.
  const perDay = new Map<string, EventCard[]>();
  for (const e of view.events.filter((e) => coversRange(e, shownFrom, shownTo))) {
    const first = e.start.slice(0, 10) > shownFrom ? e.start.slice(0, 10) : shownFrom;
    const last = e.end.slice(0, 10) < shownTo ? e.end.slice(0, 10) : shownTo;
    for (let d = first; d <= last; d = addDays(d, 1)) perDay.set(d, [...(perDay.get(d) ?? []), e]);
  }
  const dayLines: string[] = [];
  for (let d = shownFrom; d <= shownTo; d = addDays(d, 1)) {
    const items = perDay.get(d);
    if (items?.length) {
      dayLines.push(`${dayLabel(d, base.today)}: ${items.map((e) => (e.allDay ? `all day ${e.title}` : `${timeOf(e.start)} ${e.title}`) + ` [${e.calendarTitle ?? e.calendarId}] ${refOf(e).slice(3)}`).join("; ")}`);
    }
  }
  const count = perDay.size;
  const summary = [
    `${title} (${tz}): ${count} day${count === 1 ? "" : "s"} with events${only ? ` in ${only.title}` : ""}.`,
    ...(dayLines.length ? [list(dayLines, week ? 7 : 14)] : ["Nothing is on the calendar in this range."]),
    `The user sees ${week ? "a week grid" : "a month grid"} and can drag events to move them. Do not repeat the list back in full. To change an event call nextcloud_update_event with its uid and, for one happening of a series, its occurrence.`,
  ].join("\n\n");
  return { view, summary };
}

// ---------------------------------------------------------------- reminders

export interface RemindersArgs {
  list?: string;
  status?: "open" | "completed" | "all";
  group_by?: ReminderGrouping;
  search?: string;
}

export async function buildReminders(ctx: ToolContext, args: RemindersArgs = {}): Promise<Built<RemindersView>> {
  const tz = ctx.config.timezone;
  const base = await loadBase(ctx);
  const only = await calendarArg(ctx, base, args.list, "reminders");
  const grouping = args.group_by ?? "due";
  const { reminders: all, notes } = await ctx.client.listReminders(only ? [only.id] : undefined);
  // The same filter and order as nextcloud_list_reminders.
  const hits = sortReminders(filterReminders(all, { status: args.status, search: args.search }, base.now, tz), tz);
  const cards = hits.slice(0, MAX_REMINDERS).map((r) => reminderCard(r, base));

  const sourceArgs: Record<string, unknown> = {};
  if (only) sourceArgs.list = only.id;
  if (args.status !== undefined) sourceArgs.status = args.status;
  if (args.group_by !== undefined) sourceArgs.group_by = grouping;
  if (args.search) sourceArgs.search = args.search;
  const view: RemindersView = {
    view: "reminders",
    grouping,
    reminders: cards,
    truncated: hits.length > MAX_REMINDERS,
    notes,
    ...meta(ctx, base, "nextcloud_show_reminders", sourceArgs),
  };

  // By due date for the model, whatever grouping the view shows.
  const groupOf = (r: NcReminder) => (r.due ? dueGroup(r.due, base.now, tz) : "none");
  const groups: [string, NcReminder[]][] = (["overdue", "today", "week", "later", "none"] as const).map((g) => [
    { overdue: "Overdue", today: "Due today", week: "Next 7 days", later: "Later", none: "Without a date" }[g],
    hits.filter((r) => groupOf(r) === g),
  ]);
  const open = hits.filter((r) => r.status !== "completed").length;
  const summary = [
    `Reminders${only ? ` of ${only.title}` : ""} (${tz}), ${args.status ?? "open"}: ${cards.length} shown${view.truncated ? ` of ${hits.length}` : ""}` +
      (args.status && args.status !== "open" ? `, ${open} of them open` : "") +
      `; ${groups.map(([name, items]) => `${items.length} ${name.toLowerCase()}`).join(", ")}.`,
    ...groups.filter(([, items]) => items.length > 0).map(([name, items]) => `${name}:\n${list(items.slice(0, MAX_REMINDERS).map((r) => `  - ${reminderText(reminderCard(r, base), base.today, base.now, tz)}`), 6)}`),
    ...(notes.length ? [`Notes: ${notes.join(" ")}`] : []),
    `The user sees a list grouped by ${grouping === "due" ? "due date" : grouping} and can tick reminders done (with Undo) and edit them in a side panel. Do not repeat the list back in full.`,
  ].join("\n\n");
  return { view, summary };
}
