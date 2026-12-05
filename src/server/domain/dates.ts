/**
 * Calendar math in a named timezone without a date library.
 * A "day" is a YYYY-MM-DD string in the configured zone; an "instant" is UTC milliseconds.
 * Nothing here depends on the timezone of the machine the server runs on.
 */

/** YYYY-MM-DD of an instant in a timezone. */
export function dayIn(timezone: string, date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: safeZone(timezone), year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** True for a zone name Intl knows. */
export function isValidZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function safeZone(tz: string): string {
  return isValidZone(tz) ? tz : "UTC";
}

/** Offset of a timezone from UTC, in minutes east, at the given instant. */
export function tzOffsetMinutes(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeZone(tz),
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
}

/** Wall-clock time in `tz` → UTC milliseconds (handles DST by re-checking the offset). */
export function zonedToUtcMs(year: number, month: number, day: number, hour: number, minute: number, second: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = tzOffsetMinutes(guess, tz);
  let t = guess - first * 60000;
  const second_ = tzOffsetMinutes(t, tz);
  if (second_ !== first) t = guess - second_ * 60000;
  return t;
}

export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The wall-clock reading of an instant in a timezone. */
export function wallClock(utcMs: number, tz: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeZone(tz),
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** ISO 8601 in the timezone: "2026-03-01T14:30:00+01:00". */
export function toZonedIso(utcMs: number, tz: string): string {
  const w = wallClock(utcMs, tz);
  const off = tzOffsetMinutes(utcMs, tz);
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** iCal DATE-TIME in UTC for CalDAV filters: "20260301T133000Z". */
export function toCalDavUtc(utcMs: number): string {
  return new Date(utcMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** The instant a local day starts in a timezone. */
export function startOfDay(day: string, timezone: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(zonedToUtcMs(y, m, d, 0, 0, 0, timezone));
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
}

/** Monday of the week containing `day` (ISO weeks). */
export function startOfWeek(day: string): string {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  return addDays(day, -((dow + 6) % 7));
}

export function weekdayOf(day: string): number {
  // 0 = Monday … 6 = Sunday
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

export function isDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** A real calendar date: 2026-02-31 is not one (Date.UTC would roll it over silently). */
export function isRealDay(value: string): boolean {
  if (!isDay(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

export function daysInMonth(day: string): number {
  const [y, m] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
