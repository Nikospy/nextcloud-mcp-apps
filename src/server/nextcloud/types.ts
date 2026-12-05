/** What the Nextcloud client returns: calendars, events (expanded into occurrences) and reminders. */

export type CalendarComponent = "VEVENT" | "VTODO" | "VJOURNAL";

/**
 * A calendar or reminder list: a CalDAV collection under the user's calendar home.
 * `id` is its DAV name (the last path segment), which is what the tools take; the display title
 * is what people say.
 */
export interface NcCalendar {
  id: string;
  title: string;
  description: string | null;
  /** "#rrggbb", or null when the calendar has no color. */
  color: string | null;
  /** Component types the collection accepts. A calendar takes events (VEVENT), a reminder list reminders (VTODO). */
  components: CalendarComponent[];
  /** false when the account may only read it (a calendar shared with the user, Contact birthdays). */
  writable: boolean;
  /** The user owns this calendar (it is not only shared with them). */
  owned: boolean;
  /** Absolute path of the collection, e.g. /remote.php/dav/calendars/demo/personal/. */
  href: string;
}

/** Alarm of an event or reminder, as the tools show it. */
export interface NcAlarm {
  action: "DISPLAY" | "EMAIL" | "AUDIO";
  /** Minutes before the event start (or the reminder due date). Negative = after. */
  minutesBefore: number | null;
  /** Absolute alarm time (ISO 8601 in the user's timezone) when the alarm has a fixed date-time. */
  at: string | null;
}
