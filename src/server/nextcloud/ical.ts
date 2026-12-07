/**
 * iCalendar values on ical.js: times, alarms and recurrence rules.
 *
 * Rules learned the hard way (each was a production bug in the previous server):
 *  - A time with neither TZID nor Z is "floating": a wall-clock time in the user's zone. It must
 *    never be converted through the system zone (which is what ICAL.Time.toJSDate() does).
 *  - A TZID that ical.js cannot resolve (no VTIMEZONE next to it, as Nextcloud stores events) also
 *    comes out as floating. So the TZID parameter decides, and its zone is looked up through Intl.
 *  - DTSTAMP, CREATED and COMPLETED must be UTC; the dates of a reminder are written in UTC.
 */
import ICAL from "ical.js";
import { dayIn, isValidZone, toZonedIso, wallClock, zonedToUtcMs } from "../domain/dates.js";
import { NextcloudError } from "./dav.js";
import type { AlarmAction, AlarmInput, NcAlarm } from "./types.js";

export const PRODID = "-//nextcloud-mcp-apps//EN";

/** How a time is written to iCalendar (and was read from it). */
export type TimeForm = { kind: "date" } | { kind: "utc" } | { kind: "floating" } | { kind: "tzid"; tzid: string; zone: string };

/** A time read from a property: a whole day, or an instant. */
export interface ReadTime {
  form: TimeForm;
  day: string | null;
  ms: number | null;
}

/** The form for new timed events: the user's zone, so a repeating event keeps its local hour across DST. */
export function timedForm(userTz: string): TimeForm {
  return isValidZone(userTz) ? { kind: "tzid", tzid: userTz, zone: userTz } : { kind: "utc" };
}

/** Nine in the morning: the moment a day without a time stands for, e.g. for an alarm. */
export const DAY_HOUR = 9;

// ---------------------------------------------------------------- values

const icaltype = (v: unknown): unknown => (v && typeof v === "object" ? (v as { icaltype?: unknown }).icaltype : undefined);
export const isTime = (v: unknown): v is ICAL.Time => icaltype(v) === "date-time" || icaltype(v) === "date";
export const isDuration = (v: unknown): v is ICAL.Duration => icaltype(v) === "duration";

/**
 * A zone ical.js resolved from a VTIMEZONE in the data (or its zone service), as opposed to UTC
 * or floating. A TZID it could not resolve comes out as floating, whatever the TZID said.
 */
export function hasRules(zone: ICAL.Timezone | undefined | null): boolean {
  return Boolean(zone) && zone !== ICAL.Timezone.utcTimezone && zone!.tzid !== "floating";
}

export function parseCalendar(data: string, what: string): ICAL.Component {
  try {
    return new ICAL.Component(ICAL.parse(data));
  } catch (err) {
    throw new NextcloudError(`The ${what} stored in Nextcloud could not be read as iCalendar.`, "invalid_response", undefined, (err as Error).message);
  }
}

/** Text of a property, or null when it is empty or missing. Escapes and line breaks are already resolved. */
export function textOf(component: ICAL.Component, name: string): string | null {
  const value = component.getFirstPropertyValue(name);
  return typeof value === "string" && value.trim() ? value : null;
}

/** Sets a text property, or removes it when the value is empty. */
export function setText(component: ICAL.Component, name: string, value: string | null | undefined): void {
  component.removeAllProperties(name);
  if (value) component.addPropertyWithValue(name, value);
}

export const numberOr = (component: ICAL.Component, name: string, fallback: number): number => {
  const value = Number(component.getFirstPropertyValue(name));
  return Number.isFinite(value) ? value : fallback;
};

/** All values of a text property that may repeat or hold a list (CATEGORIES). */
export function listText(component: ICAL.Component, name: string): string[] {
  return component
    .getAllProperties(name)
    .flatMap((p) => p.getValues())
    .map((v) => String(v).trim())
    .filter(Boolean);
}

export const utcNow = () => ICAL.Time.fromJSDate(new Date(), true);

/** A VCALENDAR with one empty component and the headers every object needs. */
export function newCalendar(kind: "vevent" | "vtodo"): ICAL.Component {
  const calendar = new ICAL.Component(["vcalendar", [], []]);
  calendar.updatePropertyWithValue("version", "2.0");
  calendar.updatePropertyWithValue("prodid", PRODID);
  calendar.addSubcomponent(new ICAL.Component(kind));
  return calendar;
}

/** Stamps a component as changed now and moves it to the next revision. */
export function touch(component: ICAL.Component): void {
  const now = utcNow();
  component.updatePropertyWithValue("dtstamp", now);
  component.updatePropertyWithValue("last-modified", now);
  component.updatePropertyWithValue("sequence", numberOr(component, "sequence", 0) + 1);
}

// ---------------------------------------------------------------- zones and times

/** A TZID as other clients write it → a zone name Intl knows, or null. */
export function zoneFromTzid(tzid: string): string | null {
  const clean = tzid.replace(/^"|"$/g, "").replace(/^\/+/, "");
  // "/mozilla.org/20070129_1/Europe/Berlin" is the Berlin zone.
  const candidates = clean.includes("/") ? [clean, clean.split("/").slice(-2).join("/")] : [clean];
  return candidates.find((c) => isValidZone(c)) ?? null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
export const dayOfTime = (t: ICAL.Time) => `${t.year}-${pad2(t.month)}-${pad2(t.day)}`;

const zonedMs = (t: ICAL.Time, zone: string) => zonedToUtcMs(t.year, t.month, t.day, t.hour, t.minute, t.second, zone);

/**
 * Reads a DATE or DATE-TIME property.
 *  - DATE → the day.
 *  - a value ending in Z → that instant.
 *  - with TZID → the wall-clock in that zone.
 *  - floating (neither) → the wall-clock in the user's timezone.
 */
export function readTime(prop: ICAL.Property | null | undefined, userTz: string): ReadTime | null {
  if (!prop) return null;
  const value = prop.getFirstValue();
  if (!isTime(value)) return null;
  if (value.isDate) return { form: { kind: "date" }, day: dayOfTime(value), ms: null };
  if (value.zone === ICAL.Timezone.utcTimezone) return { form: { kind: "utc" }, day: null, ms: value.toUnixTime() * 1000 };
  const tzid = prop.getParameter("tzid");
  if (tzid) {
    const zone = zoneFromTzid(String(tzid));
    if (zone) return { form: { kind: "tzid", tzid: String(tzid), zone }, day: null, ms: zonedMs(value, zone) };
    if (hasRules(value.zone)) return { form: { kind: "tzid", tzid: value.zone.tzid, zone: value.zone.tzid }, day: null, ms: value.toUnixTime() * 1000 };
    // A zone nobody knows: the best guess is the user's own.
    return { form: { kind: "floating" }, day: null, ms: zonedMs(value, userTz) };
  }
  return { form: { kind: "floating" }, day: null, ms: zonedMs(value, userTz) };
}

/** The time as the tools show it: a calendar date, or ISO 8601 in the user's timezone. */
export function displayTime(t: ReadTime | null, userTz: string): string | null {
  if (!t) return null;
  return t.day ?? toZonedIso(t.ms!, userTz);
}

/** The moment a time stands for: itself, or nine in the morning of that day. */
export function anchorMs(t: ReadTime | null, userTz: string): number | null {
  if (!t) return null;
  if (t.day) {
    const [y, m, d] = t.day.split("-").map(Number);
    return zonedToUtcMs(y, m, d, DAY_HOUR, 0, 0, userTz);
  }
  return t.ms;
}

/** Adds a DATE or DATE-TIME property in the given form and returns it. */
export function addTime(component: ICAL.Component, name: string, value: { day: string } | { ms: number }, form: TimeForm, userTz: string): ICAL.Property {
  let time: ICAL.Time;
  if ("day" in value) time = ICAL.Time.fromDateString(value.day);
  else if (form.kind === "date") time = ICAL.Time.fromDateString(dayIn(userTz, new Date(value.ms)));
  else if (form.kind === "utc") time = ICAL.Time.fromJSDate(new Date(value.ms), true);
  else {
    // Floating and TZID times are wall-clock readings; a TZID parameter names the zone.
    const w = wallClock(value.ms, form.kind === "tzid" ? form.zone : userTz);
    time = ICAL.Time.fromData({ year: w.year, month: w.month, day: w.day, hour: w.hour, minute: w.minute, second: w.second });
  }
  const prop = component.addPropertyWithValue(name, time);
  if (!time.isDate && form.kind === "tzid") prop.setParameter("tzid", form.tzid);
  return prop;
}

/** Replaces a DATE or DATE-TIME property. */
export function setTime(component: ICAL.Component, name: string, value: { day: string } | { ms: number }, form: TimeForm, userTz: string): ICAL.Property {
  component.removeAllProperties(name);
  return addTime(component, name, value, form, userTz);
}

/**
 * An RRULE value as ical.js writes it. It throws when the rule cannot be read.
 * A rule must be set as a Recur object: given as text, ical.js would serialize it as a list.
 */
export function parseRRule(rrule: string): ICAL.Recur {
  try {
    return ICAL.Recur.fromString(rrule);
  } catch (err) {
    throw new NextcloudError(`"${rrule}" is not a valid recurrence rule (RRULE).`, "invalid_input", undefined, (err as Error).message);
  }
}

/** Replaces a property that holds a list of texts (CATEGORIES). */
export function setTextList(component: ICAL.Component, name: string, values: string[]): void {
  component.removeAllProperties(name);
  if (!values.length) return;
  const prop = component.addPropertyWithValue(name, values[0]);
  if (values.length > 1) prop.setValues(values);
}

// ---------------------------------------------------------------- alarms

/**
 * Reads the VALARMs of an event or reminder. `base` is the moment a relative alarm counts from
 * (the start of an event; the due date, else the start, of a reminder).
 * `fixedAsOffset`: the alarms of a reminder are all stored with a fixed time (writeReminderAlarms),
 * and what was meant is "so many minutes before" — so a fixed time is read as that. For an event a
 * fixed time stays a fixed time: it does not move when the event does.
 */
export function readAlarms(component: ICAL.Component, userTz: string, base: number | null, fixedAsOffset = false): NcAlarm[] {
  const out: NcAlarm[] = [];
  for (const valarm of component.getAllSubcomponents("valarm")) {
    const action = (String(valarm.getFirstPropertyValue("action") ?? "DISPLAY").toUpperCase() || "DISPLAY") as AlarmAction;
    const trigger = valarm.getFirstProperty("trigger");
    const value = trigger?.getFirstValue();
    const related = String(trigger?.getParameter("related") ?? "").toUpperCase() === "END" ? "end" : "start";
    if (isDuration(value)) {
      out.push({ action, related, minutesBefore: -Math.round(value.toSeconds() / 60), at: null });
    } else if (isTime(value)) {
      const at = readTime(trigger, userTz)?.ms ?? null;
      const minutesBefore = fixedAsOffset && at !== null && base !== null ? Math.round((base - at) / 60000) : null;
      out.push({ action, related: "start", minutesBefore, at: at !== null ? toZonedIso(at, userTz) : null });
    }
  }
  return out;
}

function newAlarm(action: AlarmAction | undefined, description: string | null): ICAL.Component {
  const valarm = new ICAL.Component("valarm");
  const kind: AlarmAction = action ?? "DISPLAY";
  valarm.addPropertyWithValue("action", kind);
  // DISPLAY and EMAIL alarms need a description; it is what the notification shows.
  if (kind !== "AUDIO") valarm.addPropertyWithValue("description", description ?? "");
  return valarm;
}

/** Replaces the alarms of an event. Relative alarms count from its start, as calendar apps expect. */
export function writeEventAlarms(vevent: ICAL.Component, alarms: AlarmInput[] | undefined, userTz: string): void {
  for (const valarm of vevent.getAllSubcomponents("valarm")) vevent.removeSubcomponent(valarm);
  const summary = textOf(vevent, "summary");
  for (const alarm of alarms ?? []) {
    const valarm = newAlarm(alarm.action, summary);
    if ("minutesBefore" in alarm) {
      const trigger = valarm.addPropertyWithValue("trigger", ICAL.Duration.fromSeconds(-Math.round(alarm.minutesBefore * 60)));
      trigger.setParameter("related", "START");
    } else addTime(valarm, "trigger", { ms: alarm.at }, { kind: "utc" }, userTz);
    vevent.addSubcomponent(valarm);
  }
}

/**
 * Replaces the alarms of a reminder with absolute times (TRIGGER;VALUE=DATE-TIME): that is how
 * Apple Reminders stores them, so phones synced over CalDAV notify at exactly that moment.
 * A relative alarm counts from the due date, else the start.
 */

export function writeReminderAlarms(vtodo: ICAL.Component, alarms: AlarmInput[] | undefined, userTz: string, anchor: ReadTime | null): void {
  for (const valarm of vtodo.getAllSubcomponents("valarm")) vtodo.removeSubcomponent(valarm);
  for (const alarm of alarms ?? []) {
    let ms: number;
    if ("minutesBefore" in alarm) {
      const base = anchorMs(anchor, userTz);
      if (base === null) throw new NextcloudError("A relative alarm needs a due date (or a start) to count from.", "alarm_requires_due");
      ms = base - Math.round(alarm.minutesBefore * 60000);
    } else ms = alarm.at;
    const valarm = newAlarm(alarm.action, textOf(vtodo, "summary"));
    addTime(valarm, "trigger", { ms }, { kind: "utc" }, userTz);
    vtodo.addSubcomponent(valarm);
  }
}

/**
 * The alarms a reminder has keep their distance to what they count from when that moves: a new
 * due date, or the start once there is no due date. An absolute time does not move by itself,
 * so it is written again; an alarm another app stored relative to the due date already follows it.
 */
export function shiftReminderAlarms(vtodo: ICAL.Component, userTz: string, before: ReadTime | null, after: ReadTime | null): void {
  const from = anchorMs(before, userTz);
  const to = anchorMs(after, userTz);
  if (from === null || to === null || from === to) return;
  const valarms = vtodo.getAllSubcomponents("valarm");
  readAlarms(vtodo, userTz, from, true).forEach((alarm, i) => {
    if (alarm.at === null || alarm.minutesBefore === null) return;
    const valarm = valarms[i]!;
    valarm.removeAllProperties("trigger");
    addTime(valarm, "trigger", { ms: to - Math.round(alarm.minutesBefore * 60000) }, { kind: "utc" }, userTz);
  });
}
