/**
 * What the Nextcloud client returns: calendars, events (a series expanded into occurrences) and
 * reminders. The tools and the view builders work with these shapes.
 *
 * Times are either ISO 8601 in the user's timezone ("2026-03-01T14:30:00+01:00") or, for things
 * that take a whole day, a calendar date ("2026-03-01"). `end` is exclusive, as in iCalendar.
 */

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

/** A moment (UTC milliseconds) or a whole day. */
export type TimeValue = { ms: number } | { day: string };

export type AlarmAction = "DISPLAY" | "EMAIL" | "AUDIO";

/** An alarm as the tools show it. */
export interface NcAlarm {
  action: AlarmAction;
  /** A relative alarm counts from the start of the event or reminder (rarely: from its end). */
  related: "start" | "end";
  /** Minutes before what the alarm relates to. Negative = after. Null for an alarm with a fixed time. */
  minutesBefore: number | null;
  /** Fixed alarm time, ISO 8601 in the user's timezone. */
  at: string | null;
}

export type AlarmInput = { action?: AlarmAction; minutesBefore: number } | { action?: AlarmAction; at: number };

/** Where a calendar object lives: the client's own bookkeeping. */
export interface ObjectRef {
  calendarId: string;
  href: string;
  etag: string | null;
}

export interface NcEventBase {
  /** The iCal UID: the one identifier of the event in a session. */
  uid: string;
  calendarId: string;
  title: string;
  description: string | null;
  location: string | null;
  url: string | null;
  /** CONFIRMED, TENTATIVE or CANCELLED, when set. */
  status: string | null;
  allDay: boolean;
  start: string;
  /** Exclusive. */
  end: string;
  alarms: NcAlarm[];
  /** Where the object lives, for the client's own use. */
  href: string;
  etag: string | null;
}

/** A calendar object: one event, or the whole recurring series. */
export interface NcEvent extends NcEventBase {
  /** The RRULE as stored, when the event repeats. */
  rrule: string | null;
  /** Number of occurrences of the series that were changed on their own. */
  exceptions: number;
}

/** One happening of an event inside a time range. */
export interface NcOccurrence extends NcEventBase {
  /** Set when this is one of a recurring series. */
  rrule: string | null;
  recurring: boolean;
  /**
   * For a recurring event: the start this occurrence has in the series (its RECURRENCE-ID), which
   * is how a tool addresses "this occurrence". Null for an event that does not repeat.
   */
  recurrenceId: string | null;
  /** This occurrence was changed on its own, so it differs from the series. */
  exception: boolean;
}

export interface EventInput {
  title: string;
  description?: string | null;
  location?: string | null;
  url?: string | null;
  start: TimeValue;
  /** Exclusive, as in iCalendar: for an all-day event the day after its last one. Default: one day, or one hour. */
  end?: TimeValue;
  /** An RRULE value such as "FREQ=WEEKLY;BYDAY=MO,WE". Null or "" turns repetition off. */
  rrule?: string | null;
  /** Replaces the alarms. */
  alarms?: AlarmInput[];
  status?: string | null;
}

export type EventPatch = Partial<EventInput>;

export type ReminderStatus = "needs-action" | "in-process" | "completed";

export interface NcReminder {
  uid: string;
  listId: string;
  title: string;
  description: string | null;
  location: string | null;
  url: string | null;
  status: ReminderStatus;
  completedAt: string | null;
  /** 0 = none, 1-4 high, 5 medium, 6-9 low: RFC 5545's scale, as the Nextcloud Tasks app shows it (the smaller, the more important). */
  priority: number;
  /** 0-100. */
  percent: number;
  start: string | null;
  /** The deadline. */
  due: string | null;
  categories: string[];
  alarms: NcAlarm[];
  created: string | null;
  href: string;
  etag: string | null;
}

export interface ReminderInput {
  title: string;
  description?: string | null;
  location?: string | null;
  url?: string | null;
  start?: TimeValue | null;
  due?: TimeValue | null;
  priority?: number;
  percent?: number;
  completed?: boolean;
  categories?: string[];
  /** Replaces the alarms. A relative alarm counts from the due date (else the start). */
  alarms?: AlarmInput[];
}

export type ReminderPatch = Partial<ReminderInput>;

export interface CalendarInput {
  /** DAV name. Default: a slug of the title. */
  id?: string;
  title: string;
  description?: string | null;
  /** "#rrggbb". */
  color?: string | null;
  kind: "events" | "reminders";
}
