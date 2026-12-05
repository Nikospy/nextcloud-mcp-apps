/**
 * Lookups shared by the view builders: the calendars and reminder lists, and how an event or a
 * reminder becomes a card the views render.
 */
import { addDays, dayIn, toZonedIso } from "../domain/dates.js";
import type { CalendarRef, EventCard, ReminderCard } from "../../shared/views.js";
import type { ToolContext } from "../context.js";
import { describeRRule } from "../nextcloud/rrule.js";
import type { NcCalendar, NcOccurrence, NcReminder } from "../nextcloud/types.js";

export interface Base {
  /** Every calendar and reminder list this account can read. */
  calendars: NcCalendar[];
  /** Title by id. */
  names: Map<string, string>;
  now: number;
  /** "YYYY-MM-DD" in the user's timezone. */
  today: string;
}

export async function loadBase(ctx: ToolContext): Promise<Base> {
  const now = Date.now();
  const calendars = await ctx.client.listCalendars();
  return { calendars, names: new Map(calendars.map((c) => [c.id, c.title])), now, today: dayIn(ctx.config.timezone, new Date(now)) };
}

/** What the view metadata needs, shared by the builders. */
export function meta(ctx: ToolContext, base: Base, tool: string, args: Record<string, unknown>) {
  const url = ctx.client.baseUrl.replace(/\/+$/, "");
  const ref = (c: NcCalendar): CalendarRef => ({ id: c.id, title: c.title, color: c.color, writable: c.writable });
  return {
    timezone: ctx.config.timezone,
    today: base.today,
    now: toZonedIso(base.now, ctx.config.timezone),
    generatedAt: new Date(base.now).toISOString(),
    calendars: base.calendars.filter((c) => c.components.includes("VEVENT")).map(ref),
    lists: base.calendars.filter((c) => c.components.includes("VTODO")).map(ref),
    links: { calendar: `${url}/apps/calendar/`, tasks: `${url}/apps/tasks/` },
    source: { tool, args },
  };
}

export function eventCard(o: NcOccurrence, base: Base, tz: string): EventCard {
  const calendar = base.calendars.find((c) => c.id === o.calendarId);
  return {
    key: o.recurrenceId ? `${o.uid}|${o.recurrenceId}` : o.uid,
    uid: o.uid,
    occurrence: o.recurrenceId,
    repeats: o.rrule ? describeRRule(o.rrule, tz) : null,
    changed: o.exception,
    calendarId: o.calendarId,
    calendarTitle: calendar?.title ?? o.calendarId,
    calendarColor: calendar?.color ?? null,
    writable: calendar?.writable ?? false,
    title: o.title,
    description: o.description,
    location: o.location,
    url: o.url,
    status: o.status,
    allDay: o.allDay,
    // An all-day event's last day, included.
    start: o.start,
    end: o.allDay ? addDays(o.end, -1) : o.end,
  };
}

export function reminderCard(r: NcReminder, base: Base): ReminderCard {
  const list = base.calendars.find((c) => c.id === r.listId);
  return {
    uid: r.uid,
    listId: r.listId,
    listTitle: list?.title ?? r.listId,
    listColor: list?.color ?? null,
    title: r.title,
    description: r.description,
    location: r.location,
    completed: r.status === "completed",
    completedAt: r.completedAt,
    priority: r.priority,
    percent: r.percent,
    due: r.due,
    start: r.start,
    categories: r.categories,
  };
}
