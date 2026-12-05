/**
 * Data contract between the server's show_* tools (structuredContent) and the UI.
 * Shared by both builds: keep it free of runtime imports.
 *
 * Times are ISO 8601 with their offset in the user's timezone ("2026-03-01T14:30:00+01:00"), or a
 * day alone ("2026-03-01") for something that takes whole days: an all-day event, a reminder due
 * that day. The end of an all-day event is its last day, included.
 */

/** A calendar (events) or a reminder list, as the views name and color it. */
export interface CalendarRef {
  id: string;
  title: string;
  /** "#rrggbb", or null when it has no color. */
  color: string | null;
  /** false when this account may only read it: its events cannot be moved in the view. */
  writable: boolean;
}

/** One event, or one happening of a repeating event. */
export interface EventCard {
  /** Stable key for rendering: the uid and, for a repeating event, the happening's place in its series. */
  key: string;
  uid: string;
  /** For a happening of a repeating event: its recurrence_id, which the tools take as `occurrence`. Null otherwise. */
  occurrence: string | null;
  /** "Every week on Monday and Wednesday, until 30 June 2027." */
  repeats: string | null;
  /** This happening was changed on its own, so it differs from the rest of the series. */
  changed: boolean;
  calendarId: string;
  calendarTitle: string;
  calendarColor: string | null;
  /** false when the calendar may only be read. */
  writable: boolean;
  title: string;
  description: string | null;
  location: string | null;
  url: string | null;
  /** CONFIRMED, TENTATIVE or CANCELLED, when set. */
  status: string | null;
  /** The event takes whole days: `start` and `end` are days. */
  allDay: boolean;
  start: string;
  /** For an all-day event its last day, included. */
  end: string;
}

export interface ReminderCard {
  uid: string;
  listId: string;
  listTitle: string;
  listColor: string | null;
  title: string;
  description: string | null;
  location: string | null;
  completed: boolean;
  completedAt: string | null;
  /** 0 none, 1-4 high, 5 medium, 6-9 low: the smaller, the more important (the scale of the Nextcloud Tasks app). */
  priority: number;
  /** 0-100. */
  percent: number;
  /** When it is due; null when it has no due date. */
  due: string | null;
  start: string | null;
  categories: string[];
}

interface ViewBase {
  timezone: string;
  /** "YYYY-MM-DD" in that timezone. */
  today: string;
  /** ISO 8601 with its offset. */
  now: string;
  generatedAt: string;
  /** The calendars that take events, and the reminder lists, this account can read. */
  calendars: CalendarRef[];
  lists: CalendarRef[];
  /** The user's Nextcloud Calendar and Tasks apps, to open an item there. */
  links: { calendar: string; tasks: string };
  /** Arguments that reproduce this view, so the UI can refresh it with the same tool. */
  source: { tool: string; args: Record<string, unknown> };
}

export interface AgendaDay {
  day: string;
  /** Whole-day events first, then by start. An event that spans days is in each of them. */
  events: EventCard[];
  /** Open reminders due this day. */
  reminders: ReminderCard[];
}

export interface AgendaView extends ViewBase {
  view: "agenda";
  /** Today first, then the following days. */
  days: AgendaDay[];
  /** Open reminders due before today. */
  overdue: ReminderCard[];
  /** Open reminders without a due date: not on the agenda, counted so that nothing is forgotten. */
  undated: number;
  counts: { events: number; reminders: number; overdue: number };
  notes: string[];
}

export interface CalendarView extends ViewBase {
  view: "calendar";
  mode: "week" | "month";
  /** The day the view is centred on. */
  anchor: string;
  /** First and last day of the events loaded around it. The UI loads more when the user moves beyond them. */
  from: string;
  to: string;
  /** null: every calendar this account can read. */
  calendarId: string | null;
  calendarTitle: string | null;
  events: EventCard[];
  notes: string[];
}

/** "due": overdue, today, the next 7 days, later, without a date. "list" or "priority": by that. */
export type ReminderGrouping = "due" | "list" | "priority";

export interface RemindersView extends ViewBase {
  view: "reminders";
  grouping: ReminderGrouping;
  reminders: ReminderCard[];
  truncated: boolean;
  notes: string[];
}

export type AnyView = AgendaView | CalendarView | RemindersView;

/** Priority as the views name it: the number iCalendar gives it. */
export const PRIORITY_LEVELS = [
  { value: 0, label: "None" },
  { value: 1, label: "High" },
  { value: 5, label: "Medium" },
  { value: 9, label: "Low" },
] as const;
