/**
 * Events: reading a calendar object, expanding a recurring series into occurrences, and changing
 * one event, a whole series or a single occurrence.
 *
 *  - event.iterator() is called without a start time: a start would replace DTSTART as the base
 *    of the series and the occurrences would come out wrong.
 *  - Occurrences changed on their own (VEVENTs with a RECURRENCE-ID) are related to the series by
 *    hand and matched by the moment they have in the series, so the timezone they were written in
 *    does not matter.
 *  - Times keep the form they were written in (UTC, a TZID, floating) unless the caller sets them.
 */
import ICAL from "ical.js";
import { addDays, dayIn, daysBetween, isValidZone, startOfDay, zonedToUtcMs } from "../domain/dates.js";
import { NextcloudError } from "./dav.js";
import {
  parseRRule,
  dayOfTime,
  displayTime,
  hasRules,
  isTime,
  newCalendar,
  parseCalendar,
  readAlarms,
  type ReadTime,
  readTime,
  setText,
  setTime,
  textOf,
  timedForm,
  touch,
  utcNow,
  writeEventAlarms,
  type TimeForm,
} from "./ical.js";
import type { EventInput, EventPatch, NcEvent, NcEventBase, NcOccurrence, ObjectRef, TimeValue } from "./types.js";

/** A calendar object is expanded at most this many steps, whatever its rule says. */
const MAX_ITERATIONS = 100_000;

/** One calendar object holding an event: the series (its first VEVENT) and the occurrences changed on their own. */
export interface EventResource extends ObjectRef {
  uid: string;
  /** The VCALENDAR component. */
  calendar: ICAL.Component;
  /** The VEVENT that carries the recurrence rule. */
  master: ICAL.Component;
  /** VEVENTs with a RECURRENCE-ID. */
  exceptions: ICAL.Component[];
}

export function readEventResource(ref: ObjectRef, data: string): EventResource {
  const calendar = parseCalendar(data, "event");
  const vevents = calendar.getAllSubcomponents("vevent");
  if (!vevents.length) throw new NextcloudError("The event stored in Nextcloud has no VEVENT.", "invalid_response");
  const master = vevents.find((v) => !v.hasProperty("recurrence-id")) ?? vevents[0];
  return {
    ...ref,
    uid: String(master.getFirstPropertyValue("uid") ?? ""),
    calendar,
    master,
    exceptions: vevents.filter((v) => v !== master && v.hasProperty("recurrence-id")),
  };
}

// ---------------------------------------------------------------- reading

/** End of a VEVENT: DTEND, else DTSTART + DURATION, else (all-day) the next day, else DTSTART. */
function endOfEvent(vevent: ICAL.Component, start: ReadTime, userTz: string): ReadTime {
  const explicit = readTime(vevent.getFirstProperty("dtend"), userTz);
  if (explicit) return explicit;
  const duration = vevent.getFirstPropertyValue("duration") as ICAL.Duration | null | undefined;
  if (duration && typeof duration === "object" && typeof duration.toSeconds === "function") {
    const seconds = duration.toSeconds();
    if (start.day) return { form: start.form, day: addDays(start.day, Math.max(1, Math.round(seconds / 86400))), ms: null };
    return { form: start.form, day: null, ms: start.ms! + seconds * 1000 };
  }
  if (start.day) return { form: start.form, day: addDays(start.day, 1), ms: null };
  return start;
}

function eventBase(vevent: ICAL.Component, res: EventResource, userTz: string, start: ReadTime, end: ReadTime): NcEventBase {
  return {
    uid: res.uid,
    calendarId: res.calendarId,
    title: textOf(vevent, "summary") ?? "",
    description: textOf(vevent, "description"),
    location: textOf(vevent, "location"),
    url: textOf(vevent, "url"),
    status: textOf(vevent, "status")?.toUpperCase() ?? null,
    allDay: Boolean(start.day),
    start: displayTime(start, userTz)!,
    end: displayTime(end, userTz)!,
    alarms: readAlarms(vevent, userTz, start.ms),
    href: res.href,
    etag: res.etag,
  };
}

/** The RRULE as stored, when the event repeats. */
export function rruleOf(vevent: ICAL.Component): string | null {
  const value = vevent.getFirstPropertyValue("rrule") as ICAL.Recur | string | null;
  if (value && typeof value === "object") return value.toString();
  return typeof value === "string" && value ? value : null;
}

export const isRecurring = (vevent: ICAL.Component) => vevent.hasProperty("rrule") || vevent.hasProperty("rdate");

/** The event as one object: the series, for a repeating one. */
export function readEvent(res: EventResource, userTz: string): NcEvent {
  const start = readTime(res.master.getFirstProperty("dtstart"), userTz);
  if (!start) throw new NextcloudError("The event stored in Nextcloud has no start.", "invalid_response");
  return {
    ...eventBase(res.master, res, userTz, start, endOfEvent(res.master, start, userTz)),
    rrule: rruleOf(res.master),
    exceptions: res.exceptions.length,
  };
}

// ---------------------------------------------------------------- expansion

/** How an occurrence is addressed: the day ("date:2026-12-21") or the instant ("176...") it has in the series. */
export const occurrenceKey = (t: ReadTime | null | undefined): string => (t?.day ? `date:${t.day}` : t?.ms != null ? String(t.ms) : "");

/** How to turn an occurrence (an ICAL.Time in the series' own form) into an instant. */
function occurrenceReader(start: ReadTime, userTz: string): (t: ICAL.Time) => number {
  const wall = (t: ICAL.Time, zone: string) => zonedToUtcMs(t.year, t.month, t.day, t.hour, t.minute, t.second, zone);
  const zone = start.form.kind === "tzid" && isValidZone(start.form.zone) ? start.form.zone : null;
  if (start.form.kind === "utc") return (t) => t.toUnixTime() * 1000;
  if (zone) return (t) => wall(t, zone);
  if (start.form.kind === "tzid") return (t) => (hasRules(t.zone) ? t.toUnixTime() * 1000 : wall(t, userTz));
  return (t) => wall(t, userTz); // floating
}

/**
 * The happenings of an event inside the window [from, to), a recurring one expanded step by step.
 * Occurrences changed on their own replace the ones from the rule; cancelled ones are left out.
 */
export function expandEvent(res: EventResource, window: { from: number; to: number }, userTz: string): NcOccurrence[] {
  const start = readTime(res.master.getFirstProperty("dtstart"), userTz);
  if (!start) return [];
  const allDay = Boolean(start.day);
  const recurring = isRecurring(res.master);
  const rrule = rruleOf(res.master);
  const event = new ICAL.Event(res.master);
  for (const ex of res.exceptions) event.relateException(ex);
  const overrides = new Map(res.exceptions.map((ex) => [occurrenceKey(readTime(ex.getFirstProperty("recurrence-id"), userTz)), ex] as const));
  const toMs = occurrenceReader(start, userTz);
  const asTime = (t: ICAL.Time): ReadTime =>
    allDay ? { form: start.form, day: dayOfTime(t), ms: null } : { form: start.form, day: null, ms: hasRules(t.zone) ? t.toUnixTime() * 1000 : toMs(t) };

  // The window as days in the user's timezone, for all-day events. `until` is the first day after it.
  const fromDay = dayIn(userTz, new Date(window.from));
  const until = addDays(dayIn(userTz, new Date(window.to - 1)), 1);
  const endsAfterWindow = (s: ReadTime) => (s.day ? s.day >= until : s.ms! >= window.to);

  // An occurrence of the rule lasts as long as the series' first one.
  const seriesEnd = endOfEvent(res.master, start, userTz);
  const lengthMs = start.ms !== null && seriesEnd.ms !== null ? seriesEnd.ms - start.ms : 0;
  const lengthDays = start.day && seriesEnd.day ? Math.max(1, daysBetween(start.day, seriesEnd.day)) : 1;
  const seriesEndOf = (s: ReadTime): ReadTime => (s.day ? { form: s.form, day: addDays(s.day, lengthDays), ms: null } : { form: s.form, day: null, ms: s.ms! + lengthMs });

  const out: NcOccurrence[] = [];
  const used = new Set<ICAL.Component>();
  const emit = (vevent: ICAL.Component, s: ReadTime, e: ReadTime, original: ReadTime, exception: boolean) => {
    // A cancelled occurrence is one that was deleted on its own.
    if (textOf(vevent, "status")?.toUpperCase() === "CANCELLED") return;
    const inWindow = s.day ? s.day < until && (e.day ?? addDays(s.day, 1)) > fromDay : s.ms! < window.to && e.ms! > window.from;
    if (!inWindow) return;
    if (exception) used.add(vevent);
    out.push({
      ...eventBase(vevent, res, userTz, s, e),
      rrule,
      recurring,
      recurrenceId: recurring ? displayTime(original, userTz) : null,
      exception,
    });
  };

  try {
    const iterator = event.iterator();
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const t = iterator.next();
      if (!t) break;
      const s = asTime(t);
      const override = overrides.get(occurrenceKey(s));
      if (override) {
        const os = readTime(override.getFirstProperty("dtstart"), userTz);
        if (os) emit(override, os, endOfEvent(override, os, userTz), s, true);
      } else if (endsAfterWindow(s)) {
        // Occurrences come in order: once one starts after the window, the rest do too.
        break;
      } else {
        const details = event.getOccurrenceDetails(t);
        if (details.item !== event) {
          // RANGE=THISANDFUTURE: the exception shifts this occurrence and the ones after it.
          emit(details.item.component, asTime(details.startDate), asTime(details.endDate), s, true);
        } else {
          emit(res.master, s, seriesEndOf(s), s, false);
        }
      }
      if (!recurring) break;
    }
  } catch {
    // A rule ical.js cannot iterate: the occurrences found so far stand.
  }
  // An occurrence moved onto a day the rule never reaches, or beyond the cap, is still an event.
  for (const ex of res.exceptions) {
    if (used.has(ex)) continue;
    const os = readTime(ex.getFirstProperty("dtstart"), userTz);
    const original = readTime(ex.getFirstProperty("recurrence-id"), userTz);
    if (os) emit(ex, os, endOfEvent(ex, os, userTz), original ?? os, true);
  }
  out.sort((a, b) => a.start.localeCompare(b.start));
  return out;
}

/** The ICAL.Time of the occurrence a tool named by its place in the series, in the series' own form. */
export function findOccurrenceTime(res: EventResource, key: string, userTz: string): ICAL.Time | null {
  const start = readTime(res.master.getFirstProperty("dtstart"), userTz);
  if (!start) return null;
  const allDay = Boolean(start.day);
  const toMs = occurrenceReader(start, userTz);
  const wantedDay = key.slice(5);
  const wantedMs = Number(key);
  try {
    const iterator = new ICAL.Event(res.master).iterator();
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const t = iterator.next();
      if (!t) break;
      if (allDay ? dayOfTime(t) === wantedDay : toMs(t) === wantedMs) return t;
      if (allDay ? dayOfTime(t) > wantedDay : toMs(t) > wantedMs) break;
    }
  } catch {
    // not part of the series
  }
  return null;
}

/**
 * The happening a tool named by its place in the series (occurrenceKey), wherever it was moved
 * to: one changed on its own is looked up by its RECURRENCE-ID and found where it now starts,
 * the others where the rule puts them.
 */
export function findOccurrence(res: EventResource, key: string, userTz: string): NcOccurrence | null {
  const isWanted = (recurrenceId: string | null) =>
    key.startsWith("date:") ? recurrenceId === key.slice(5) : recurrenceId !== null && Date.parse(recurrenceId) === Number(key);
  const day = key.slice(5);
  const moved = res.exceptions.find((ex) => isWanted(displayTime(readTime(ex.getFirstProperty("recurrence-id"), userTz), userTz)));
  const now = moved ? readTime(moved.getFirstProperty("dtstart"), userTz) : null;
  // A window of the day or the instant in question.
  const window = now?.day
    ? { from: startOfDay(now.day, userTz).getTime(), to: startOfDay(addDays(now.day, 1), userTz).getTime() }
    : now
      ? { from: now.ms! - 1, to: now.ms! + 1 }
      : key.startsWith("date:")
        ? { from: startOfDay(day, userTz).getTime(), to: startOfDay(addDays(day, 1), userTz).getTime() }
        : { from: Number(key) - 1, to: Number(key) + 1 };
  return expandEvent(res, window, userTz).find((o) => isWanted(o.recurrenceId)) ?? null;
}

// ---------------------------------------------------------------- writing

const valueOf = (t: ReadTime): TimeValue => (t.day ? { day: t.day } : { ms: t.ms! });

/** The form to write a time in when the caller leaves it alone: the one the event already uses. */
function keepForm(form: TimeForm, userTz: string): TimeForm {
  if (form.kind === "tzid") return isValidZone(form.zone) ? form : timedForm(userTz);
  if (form.kind === "utc" || form.kind === "floating") return form;
  return timedForm(userTz);
}

function assertOrdered(start: TimeValue, end: TimeValue): void {
  const ok = "day" in start ? "day" in end && start.day < end.day : !("day" in end) && start.ms < end.ms;
  if (!ok) throw new NextcloudError("The event would end before it starts.", "invalid_input");
}

/** Writes DTSTART and DTEND. A day as the start makes an all-day event; anything else is timed. */
function setTimes(vevent: ICAL.Component, start: TimeValue, end: TimeValue, userTz: string, form: TimeForm): void {
  let resolved = end;
  if ("day" in start && !("day" in end)) {
    // An all-day event that is given an end time lasts until that day, or until the next one when the time is not midnight.
    const day = dayIn(userTz, new Date(end.ms));
    resolved = { day: end.ms === startOfDay(day, userTz).getTime() ? day : addDays(day, 1) };
  } else if (!("day" in start) && "day" in end) {
    // Starts at a time and ends on a day: it runs until that day is over.
    resolved = { ms: startOfDay(addDays(end.day, 1), userTz).getTime() - 1000 };
  }
  assertOrdered(start, resolved);
  const f: TimeForm = "day" in start ? { kind: "date" } : form;
  setTime(vevent, "dtstart", start, f, userTz);
  setTime(vevent, "dtend", resolved, f, userTz);
  vevent.removeAllProperties("duration");
}

/** The end that keeps the event's length when only its start moves. */
function shiftedEnd(start: TimeValue, oldStart: ReadTime, oldEnd: ReadTime): TimeValue {
  if (oldStart.day) {
    const days = oldEnd.day ? Math.max(1, daysBetween(oldStart.day, oldEnd.day)) : 1;
    return "day" in start ? { day: addDays(start.day, days) } : { ms: start.ms + days * 864e5 };
  }
  const ms = oldEnd.ms !== null && oldStart.ms !== null ? Math.max(60_000, oldEnd.ms - oldStart.ms) : 3_600_000;
  return "day" in start ? { day: addDays(start.day, Math.max(1, Math.ceil(ms / 864e5))) } : { ms: start.ms + ms };
}

/** A new event as a VCALENDAR. */
export function buildEvent(input: EventInput, uid: string, userTz: string): ICAL.Component {
  const calendar = newCalendar("vevent");
  const vevent = calendar.getFirstSubcomponent("vevent")!;
  const now = utcNow();
  vevent.updatePropertyWithValue("uid", uid);
  vevent.updatePropertyWithValue("dtstamp", now);
  vevent.updatePropertyWithValue("created", now);
  vevent.updatePropertyWithValue("last-modified", now);
  vevent.updatePropertyWithValue("summary", input.title);
  setText(vevent, "description", input.description);
  setText(vevent, "location", input.location);
  setText(vevent, "url", input.url);
  setText(vevent, "status", input.status);
  const end: TimeValue = input.end ?? ("day" in input.start ? { day: addDays(input.start.day, 1) } : { ms: input.start.ms + 3_600_000 });
  setTimes(vevent, input.start, end, userTz, timedForm(userTz));
  if (input.rrule) vevent.addPropertyWithValue("rrule", parseRRule(input.rrule));
  writeEventAlarms(vevent, input.alarms, userTz);
  return calendar;
}

/** Applies a partial update to one VEVENT. Fields not in the patch stay as they are. */
export function patchEvent(vevent: ICAL.Component, patch: EventPatch, userTz: string): void {
  if (patch.title !== undefined) vevent.updatePropertyWithValue("summary", patch.title);
  if (patch.description !== undefined) setText(vevent, "description", patch.description);
  if (patch.location !== undefined) setText(vevent, "location", patch.location);
  if (patch.url !== undefined) setText(vevent, "url", patch.url);
  if (patch.status !== undefined) setText(vevent, "status", patch.status);
  if (patch.start !== undefined || patch.end !== undefined) {
    const currentStart = readTime(vevent.getFirstProperty("dtstart"), userTz);
    if (!currentStart) throw new NextcloudError("The event stored in Nextcloud has no start.", "invalid_response");
    const start = patch.start ?? valueOf(currentStart);
    const end = patch.end ?? shiftedEnd(start, currentStart, endOfEvent(vevent, currentStart, userTz));
    setTimes(vevent, start, end, userTz, keepForm(currentStart.form, userTz));
  }
  if (patch.rrule !== undefined) {
    vevent.removeAllProperties("rrule");
    vevent.removeAllProperties("rdate");
    vevent.removeAllProperties("exdate");
    if (patch.rrule) vevent.addPropertyWithValue("rrule", parseRRule(patch.rrule));
  }
  if (patch.alarms !== undefined) writeEventAlarms(vevent, patch.alarms, userTz);
  touch(vevent);
}

/**
 * Puts DTSTART and DTEND of a copy of the series onto one occurrence of it. The copy carries the
 * times of the first occurrence; without this, a change of only the title would move the occurrence
 * onto the first one's time. DURATION follows DTSTART by itself and is left alone.
 */
function moveOntoOccurrence(copy: ICAL.Component, series: ICAL.Component, t: ICAL.Time, userTz: string): void {
  const startProp = series.getFirstProperty("dtstart");
  const first = readTime(startProp, userTz)!;
  const end = readTime(series.getFirstProperty("dtend"), userTz);
  const tzid = startProp?.getParameter("tzid");
  const zoned = (prop: ICAL.Property) => {
    if (!t.isDate && tzid) prop.setParameter("tzid", String(tzid));
  };
  copy.removeAllProperties("dtstart");
  zoned(copy.addPropertyWithValue("dtstart", t.clone()));
  if (!isTime(copy.getFirstProperty("dtend")?.getFirstValue())) return;
  copy.removeAllProperties("dtend");
  if (first.day && end?.day) {
    copy.addPropertyWithValue("dtend", ICAL.Time.fromDateString(addDays(dayOfTime(t), Math.max(1, daysBetween(first.day, end.day)))));
    return;
  }
  // The length of the first occurrence, kept in the clock of this one (ical.js cannot subtract DATE values).
  const lengthMs = first.ms !== null && end?.ms != null ? end.ms - first.ms : 3_600_000;
  const movedEnd = t.clone();
  movedEnd.addDuration(ICAL.Duration.fromSeconds(Math.max(1, Math.round(lengthMs / 1000))));
  zoned(copy.addPropertyWithValue("dtend", movedEnd));
}

/**
 * The VEVENT of one occurrence changed on its own, made from the series when it does not exist
 * yet: a copy of the series with the times of that occurrence. Changes to it leave the other
 * occurrences alone.
 */
export function ensureException(res: EventResource, key: string, userTz: string): ICAL.Component {
  const existing = res.exceptions.find((ex) => occurrenceKey(readTime(ex.getFirstProperty("recurrence-id"), userTz)) === key);
  if (existing) return existing;
  const t = findOccurrenceTime(res, key, userTz);
  if (!t) throw new NextcloudError("That occurrence is not part of this event's series.", "not_found");
  const copy = new ICAL.Component(JSON.parse(JSON.stringify(res.master.toJSON())) as never);
  for (const name of ["rrule", "rdate", "exdate", "recurrence-id", "sequence", "created"]) copy.removeAllProperties(name);
  const prop = copy.addPropertyWithValue("recurrence-id", t.clone());
  const tzid = res.master.getFirstProperty("dtstart")?.getParameter("tzid");
  if (!t.isDate && tzid) prop.setParameter("tzid", tzid);
  moveOntoOccurrence(copy, res.master, t, userTz);
  res.calendar.addSubcomponent(copy);
  res.exceptions.push(copy);
  return copy;
}

/**
 * Deletes one occurrence of a series: it is excluded from the rule (EXDATE), and the VEVENT that
 * changed it on its own, if any, is removed. Returns whether such a VEVENT existed.
 */
export function excludeOccurrence(res: EventResource, key: string, userTz: string): boolean {
  const index = res.exceptions.findIndex((ex) => occurrenceKey(readTime(ex.getFirstProperty("recurrence-id"), userTz)) === key);
  if (index >= 0) {
    res.calendar.removeSubcomponent(res.exceptions[index]);
    res.exceptions.splice(index, 1);
  }
  const t = findOccurrenceTime(res, key, userTz);
  if (!t) {
    if (index >= 0) return true;
    throw new NextcloudError("That occurrence is not part of this event's series.", "not_found");
  }
  const isUtc = (v: ICAL.Time) => v.zone === ICAL.Timezone.utcTimezone;
  const sameForm = (v: ICAL.Time) => v.isDate === t.isDate && isUtc(v) === isUtc(t);
  // An EXDATE list must not mix UTC and local times: join a list of the same form, else start one.
  const target = res.master.getAllProperties("exdate").find((p) => {
    const values = p.getValues().filter(isTime);
    return values.length > 0 && values.every(sameForm);
  });
  if (target) target.setValues([...target.getValues().filter(isTime), t.clone()]);
  else {
    const prop = res.master.addPropertyWithValue("exdate", t.clone());
    const tzid = res.master.getFirstProperty("dtstart")?.getParameter("tzid");
    if (!t.isDate && tzid && !isUtc(t)) prop.setParameter("tzid", tzid);
  }
  touch(res.master);
  return index >= 0;
}
