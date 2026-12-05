/**
 * One rule for "when is it due", for events and reminders alike: the due date (DUE), else the end
 * (DTEND). An all-day event is due on the day it starts, because its DTEND is the exclusive day
 * after its last one.
 *
 * The tools and the views share this, so that a reminder is "today" in a tool answer exactly when
 * the agenda shows it today.
 */
import { addDays, dayIn, isDay, startOfDay } from "./dates.js";

export interface HasDeadline {
  due?: string | null;
  end?: string | null;
  start?: string | null;
  allDay?: boolean;
}

/** The deadline of a reminder (its due date) or an event (its end): a day, an ISO time, or null. */
export function deadlineOf(x: HasDeadline): string | null {
  if (x.due) return x.due;
  if (x.allDay) return x.start ?? x.end ?? null;
  return x.end ?? null;
}

/** The last moment of a deadline: the end of its day for a day, the instant itself otherwise. */
export function deadlineEndMs(deadline: string, tz: string): number | null {
  if (isDay(deadline)) return startOfDay(addDays(deadline, 1), tz).getTime() - 1;
  const ms = Date.parse(deadline);
  return Number.isNaN(ms) ? null : ms;
}

/** The day a deadline falls on, in the user's timezone. */
export function deadlineDay(deadline: string, tz: string): string {
  return isDay(deadline) ? deadline : dayIn(tz, new Date(deadline));
}

export type DueGroup = "overdue" | "today" | "week" | "later" | "none";

export const DUE_GROUPS: DueGroup[] = ["overdue", "today", "week", "later", "none"];

/** Where a deadline lies relative to the day of `now`: before it, on it, in the 7 days after it, later, or nowhere. */
export function dueGroup(deadline: string | null, now: number, tz: string): DueGroup {
  if (!deadline) return "none";
  const today = dayIn(tz, new Date(now));
  const day = deadlineDay(deadline, tz);
  if (day < today) return "overdue";
  if (day === today) return "today";
  return day <= addDays(today, 7) ? "week" : "later";
}

/** Whether an event or one of its happenings covers any part of the day: an all-day one on every day it spans. */
export function overlapsDay(x: { start: string; end: string; allDay: boolean }, day: string, tz: string): boolean {
  if (x.allDay) return x.start <= day && x.end > day;
  return Date.parse(x.start) < startOfDay(addDays(day, 1), tz).getTime() && Date.parse(x.end) > startOfDay(day, tz).getTime();
}

/** Whether a deadline is past: its day is over, or its time has gone by. */
export function isPast(deadline: string | null, now: number, tz: string): boolean {
  const end = deadlineEndMs(deadline ?? "", tz);
  return end !== null && end < now;
}
