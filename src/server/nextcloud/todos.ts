/**
 * Reminders are VTODOs in a reminder list (a calendar that accepts VTODO), the same store the
 * Nextcloud Tasks app uses.
 *
 *  - Date-times are written in UTC; a day without a time stays a DATE value.
 *  - STATUS, COMPLETED and PERCENT-COMPLETE follow the Tasks app: NEEDS-ACTION at 0%, IN-PROCESS
 *    between, COMPLETED at 100%.
 *  - Alarms are stored with an absolute time (see writeReminderAlarms) and move along when the
 *    due date does (see shiftReminderAlarms).
 *  - Sabre refuses a DUE that is not after DTSTART, so that is checked before anything is sent.
 */
import ICAL from "ical.js";
import { addDays, startOfDay, toZonedIso } from "../domain/dates.js";
import { NextcloudError } from "./dav.js";
import {
  anchorMs,
  displayTime,
  listText,
  newCalendar,
  numberOr,
  parseCalendar,
  readAlarms,
  readTime,
  setText,
  setTextList,
  shiftReminderAlarms,
  textOf,
  touch,
  utcNow,
  writeReminderAlarms,
} from "./ical.js";
import type { NcReminder, ObjectRef, ReminderInput, ReminderPatch, TimeValue } from "./types.js";

export interface TodoResource extends ObjectRef {
  uid: string;
  /** The VCALENDAR component. */
  calendar: ICAL.Component;
  /** Its one VTODO. */
  todo: ICAL.Component;
}

export function readTodoResource(ref: ObjectRef, data: string): TodoResource {
  const calendar = parseCalendar(data, "reminder");
  const todo = calendar.getFirstSubcomponent("vtodo");
  if (!todo) throw new NextcloudError("The reminder stored in Nextcloud has no VTODO.", "invalid_response");
  return { ...ref, uid: String(todo.getFirstPropertyValue("uid") ?? ""), calendar, todo };
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));

// ---------------------------------------------------------------- reading

export function readTodo(res: TodoResource, userTz: string): NcReminder {
  const { todo } = res;
  const start = readTime(todo.getFirstProperty("dtstart"), userTz);
  const due = readTime(todo.getFirstProperty("due"), userTz);
  const completedAt = readTime(todo.getFirstProperty("completed"), userTz)?.ms ?? null;
  const createdAt = readTime(todo.getFirstProperty("created"), userTz)?.ms ?? null;
  const status = (textOf(todo, "status") ?? "").toUpperCase();
  return {
    uid: res.uid,
    listId: res.calendarId,
    title: textOf(todo, "summary") ?? "",
    description: textOf(todo, "description"),
    location: textOf(todo, "location"),
    url: textOf(todo, "url"),
    status: status === "COMPLETED" ? "completed" : status === "IN-PROCESS" ? "in-process" : "needs-action",
    completedAt: completedAt !== null ? toZonedIso(completedAt, userTz) : null,
    priority: clamp(numberOr(todo, "priority", 0), 0, 9),
    percent: clamp(numberOr(todo, "percent-complete", 0), 0, 100),
    start: displayTime(start, userTz),
    due: displayTime(due, userTz),
    categories: listText(todo, "categories"),
    // An alarm on a reminder counts from the due date, else from the start; all are stored with a fixed time.
    alarms: readAlarms(todo, userTz, anchorMs(due ?? start, userTz), true),
    created: createdAt !== null ? toZonedIso(createdAt, userTz) : null,
    href: res.href,
    etag: res.etag,
  };
}

// ---------------------------------------------------------------- writing

/** Sets a date property: a day stays a DATE value, a time is written in UTC; null removes it. */
function setDate(todo: ICAL.Component, name: string, value: TimeValue | null): void {
  todo.removeAllProperties(name);
  if (!value) return;
  todo.addPropertyWithValue(name, "day" in value ? ICAL.Time.fromDateString(value.day) : ICAL.Time.fromJSDate(new Date(value.ms), true));
}

/** DUE must come after DTSTART. With two days they must differ (Sabre refuses equal DATE values). */
function assertDueAfterStart(todo: ICAL.Component, userTz: string): void {
  const start = readTime(todo.getFirstProperty("dtstart"), userTz);
  const due = readTime(todo.getFirstProperty("due"), userTz);
  if (!start || !due) return;
  const ok =
    start.day && due.day
      ? start.day < due.day
      : // A day as the due date lasts until that day is over; a day as the start begins at its beginning.
        (due.day ? startOfDay(addDays(due.day, 1), userTz).getTime() : due.ms!) > (start.day ? startOfDay(start.day, userTz).getTime() : start.ms!);
  if (!ok) throw new NextcloudError("The due date must be after the start.", "invalid_input");
}

function complete(todo: ICAL.Component): void {
  if (!todo.hasProperty("completed")) todo.updatePropertyWithValue("completed", utcNow());
  todo.updatePropertyWithValue("status", "COMPLETED");
}

function statusOf(todo: ICAL.Component): string {
  return (textOf(todo, "status") ?? "").toUpperCase();
}

/** Marks the reminder open again; the progress it had decides between "to do" and "in progress". */
function reopen(todo: ICAL.Component): void {
  todo.removeProperty("completed");
  todo.updatePropertyWithValue("status", numberOr(todo, "percent-complete", 0) > 0 ? "IN-PROCESS" : "NEEDS-ACTION");
}

/** Applies the fields a create and an update share. Fields that are undefined stay as they are. */
function applyFields(todo: ICAL.Component, patch: ReminderPatch, userTz: string): void {
  const anchor = () => readTime(todo.getFirstProperty("due"), userTz) ?? readTime(todo.getFirstProperty("dtstart"), userTz);
  const anchorBefore = anchor();
  if (patch.start !== undefined) setDate(todo, "dtstart", patch.start);
  if (patch.due !== undefined) setDate(todo, "due", patch.due);
  if (patch.start !== undefined || patch.due !== undefined) assertDueAfterStart(todo, userTz);

  if (patch.priority !== undefined) todo.updatePropertyWithValue("priority", clamp(patch.priority, 0, 9));
  const percent = patch.percent !== undefined ? clamp(patch.percent, 0, 100) : undefined;
  if (patch.completed === true) {
    todo.updatePropertyWithValue("percent-complete", 100);
    complete(todo);
  } else if (patch.completed === false) {
    todo.updatePropertyWithValue("percent-complete", percent ?? 0);
    reopen(todo);
  } else if (percent !== undefined) {
    todo.updatePropertyWithValue("percent-complete", percent);
    if (percent >= 100) complete(todo);
    else if (statusOf(todo) === "COMPLETED" || percent > 0) reopen(todo);
    else todo.updatePropertyWithValue("status", "NEEDS-ACTION");
  }

  if (patch.categories !== undefined) setTextList(todo, "categories", patch.categories.map((c) => c.trim()).filter(Boolean));
  if (patch.alarms !== undefined) writeReminderAlarms(todo, patch.alarms, userTz, anchor());
  else shiftReminderAlarms(todo, userTz, anchorBefore, anchor());
}

/** A new reminder as a VCALENDAR. */
export function buildTodo(input: ReminderInput, uid: string, userTz: string): ICAL.Component {
  const calendar = newCalendar("vtodo");
  const todo = calendar.getFirstSubcomponent("vtodo")!;
  const now = utcNow();
  todo.updatePropertyWithValue("uid", uid);
  todo.updatePropertyWithValue("dtstamp", now);
  todo.updatePropertyWithValue("created", now);
  todo.updatePropertyWithValue("last-modified", now);
  todo.updatePropertyWithValue("summary", input.title);
  todo.updatePropertyWithValue("status", "NEEDS-ACTION");
  setText(todo, "description", input.description);
  setText(todo, "location", input.location);
  setText(todo, "url", input.url);
  applyFields(todo, input, userTz);
  if (!todo.hasProperty("percent-complete")) todo.updatePropertyWithValue("percent-complete", 0);
  return calendar;
}

/** Applies a partial update to the reminder. Fields not in the patch stay as they are. */
export function patchTodo(res: TodoResource, patch: ReminderPatch, userTz: string): void {
  const { todo } = res;
  if (patch.title !== undefined) todo.updatePropertyWithValue("summary", patch.title);
  if (patch.description !== undefined) setText(todo, "description", patch.description);
  if (patch.location !== undefined) setText(todo, "location", patch.location);
  if (patch.url !== undefined) setText(todo, "url", patch.url);
  applyFields(todo, patch, userTz);
  touch(todo);
}
