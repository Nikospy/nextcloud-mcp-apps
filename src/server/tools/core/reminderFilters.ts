/**
 * Which reminders a listing shows. One rule for the tool (nextcloud_list_reminders) and for the
 * view (nextcloud_show_reminders), so that "what is overdue" is answered the same in the chat and
 * on the screen.
 */
import { addDays, dayIn, isDay } from "../../domain/dates.js";
import { dueGroup } from "../../domain/schedule.js";
import type { NcReminder } from "../../nextcloud/types.js";
import { type PriorityInput, dateHelp, InputError, parseTime, priorityValue } from "./helpers.js";

export interface ReminderFilters {
  /** open (the default), completed, or all. */
  status?: "open" | "completed" | "all";
  /** A window on the day the reminder is due. */
  from?: string;
  to?: string;
  days?: number;
  overdue?: boolean;
  priority?: PriorityInput;
  priority_at_least?: PriorityInput;
  categories?: string[];
  search?: string;
}

/** The day a due date falls on. */
export const dueDayOf = (due: string, tz: string): string => (isDay(due) ? due : dayIn(tz, new Date(due)));

/**
 * The window on the due date, as days from `first` to `last`. Without `from` it opens `days`
 * (default 7) before `to`. Null when neither is given.
 */
export function dueWindow(filters: ReminderFilters, tz: string): { first: string; last: string } | null {
  const fromValue = filters.from ? parseTime(filters.from, tz, "from")! : null;
  const toValue = filters.to ? parseTime(filters.to, tz, "to")! : null;
  const dayOf = (v: { day: string } | { ms: number }) => ("day" in v ? v.day : dayIn(tz, new Date(v.ms)));
  const length = filters.days ?? 7;
  const first = fromValue ? dayOf(fromValue) : toValue ? addDays(dayOf(toValue), -(length - 1)) : null;
  const last = toValue ? dayOf(toValue) : first ? addDays(first, length - 1) : null;
  if (first && last && last < first) throw new InputError("The window closes before it opens: `to` must be after `from`.", [dateHelp(tz)]);
  return first && last ? { first, last } : null;
}

/** The reminders that pass the filters, in the order they were given (sortReminders puts them in order). */
export function filterReminders(all: NcReminder[], filters: ReminderFilters = {}, now: number, tz: string): NcReminder[] {
  const window = dueWindow(filters, tz);
  const exact = priorityValue(filters.priority);
  const least = priorityValue(filters.priority_at_least);
  const tags = filters.categories?.map((c) => c.trim().toLowerCase());
  const q = filters.search?.trim().toLowerCase();
  return all.filter((r) => {
    // Without `status` only the open ones are wanted.
    if ((filters.status ?? "open") === "open" && r.status === "completed") return false;
    if (filters.status === "completed" && r.status !== "completed") return false;
    if (r.due) {
      const group = dueGroup(r.due, now, tz);
      if (filters.overdue === true && group !== "overdue") return false;
      if (filters.overdue === false && group === "overdue") return false;
      const day = dueDayOf(r.due, tz);
      if (window && (day < window.first || day > window.last)) return false;
    } else if (filters.overdue === true || window) {
      // Without a due date it is neither overdue nor inside a window.
      return false;
    }
    if (exact !== undefined && r.priority !== exact) return false;
    // The more important a reminder, the smaller its number.
    if (least !== undefined && least > 0 && !(r.priority > 0 && r.priority <= least)) return false;
    if (tags?.length && !r.categories.some((c) => tags.includes(c.trim().toLowerCase()))) return false;
    if (q && ![r.title, r.description ?? ""].some((s) => s.toLowerCase().includes(q))) return false;
    return true;
  });
}
