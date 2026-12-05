/**
 * Dates and times in the host's locale and the user's timezone.
 *
 * The server writes times in the user's timezone with their offset ("2026-03-01T14:30:00+01:00"),
 * so what the text of such a time shows is the local wall-clock: it is read straight from the
 * text. The other way round, a local wall-clock is turned into an instant through Intl.
 */

let locale = "en-US";
let timeZone = "UTC";
let today_ = "";

export function setLocale(l: string, tz?: string) {
  locale = l || "en-US";
  if (tz) timeZone = tz;
}

export function setTimeZone(tz: string) {
  timeZone = tz;
}

/** The day the view was built, as the server has it: what "today" means to the view. */
export function setToday(day: string) {
  today_ = day;
}

export function getTimeZone() {
  return timeZone;
}

/** A day alone ("2026-03-05"), as opposed to a time. */
export const isDay = (value: string) => value.length === 10;

/** YYYY-MM-DD of an instant in the active timezone; a day alone is itself. */
export function dayOf(date: Date | string): string {
  if (typeof date === "string" && isDay(date)) return date;
  const d = typeof date === "string" ? new Date(date) : date;
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export function today(): string {
  return today_ || dayOf(new Date());
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The same day n months away, or the month's last day when it has fewer. */
export function addMonths(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
}

/** Monday of the week containing the day (ISO weeks). */
export function startOfWeek(day: string): string {
  return addDays(day, -weekdayOf(day));
}

/** 0 = Monday … 6 = Sunday. */
export function weekdayOf(day: string): number {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

export function daysInMonth(day: string): number {
  const [y, m] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The local wall-clock of a time, as its text shows it: "14:30". "" for a day. */
export const timeOf = (iso: string) => (isDay(iso) ? "" : iso.slice(11, 16));

/** Minutes since local midnight of a time, as its text shows it. */
export const minutesOf = (iso: string) => Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));

const pad2 = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM-DDTHH:mm": a local wall-clock, which is what the update tools take. */
export function localTime(day: string, minutes: number): string {
  return `${day}T${pad2(Math.floor(minutes / 60) % 24)}:${pad2(minutes % 60)}`;
}

function partsIn(utcMs: number) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** Offset of the active zone from UTC, in minutes, at an instant. */
function offsetMinutes(utcMs: number): number {
  const p = partsIn(utcMs);
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000) / 60000);
}

/** A local wall-clock as ISO 8601 with the zone's offset, the way the server writes times (handles DST by re-checking). */
export function zonedIso(day: string, minutes: number): string {
  const guess = Date.parse(localTime(day, minutes) + ":00Z");
  const first = offsetMinutes(guess);
  const second = offsetMinutes(guess - first * 60000);
  return `${localTime(day, minutes)}:00${offsetText(second === first ? first : second)}`;
}

function offsetText(offset: number): string {
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

const atNoon = (day: string) => new Date(`${day}T12:00:00Z`);

const rtf = () => new Intl.RelativeTimeFormat(locale, { numeric: "auto" });

/** "Today", "Tomorrow", "Mon", "Dec 9", "Dec 9, 2027". */
export function shortDay(day: string): string {
  const t = today();
  const diff = diffDays(t, day);
  if (diff >= -1 && diff <= 1) return capitalize(rtf().format(diff, "day"));
  if (diff > 1 && diff < 7) return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(atNoon(day));
  const sameYear = day.slice(0, 4) === t.slice(0, 4);
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" }).format(atNoon(day));
}

export function longDay(day: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }).format(atNoon(day));
}

export function monthLabel(day: string): string {
  return new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(atNoon(day));
}

export function monthShort(day: string): string {
  return new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" }).format(atNoon(day));
}

export function dayNumber(day: string): string {
  return String(Number(day.slice(8, 10)));
}

export function weekdayLong(day: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(atNoon(day));
}

export function weekdayShort(day: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(atNoon(day));
}

/** "Sat 5 Dec" / "Sat 5 Dec 2027"; with a time: "Sat 5 Dec, 14:30". */
export function dayTime(value: string): string {
  const day = value.slice(0, 10);
  const sameYear = day.slice(0, 4) === today().slice(0, 4);
  const text = new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" }).format(atNoon(day));
  return isDay(value) ? text : `${text}, ${timeOf(value)}`;
}

export function dateRange(a: string, b: string): string {
  const fmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  return fmt.formatRange(atNoon(a), atNoon(b));
}

/** "3 events" with correct plural forms for the locale. */
export function count(n: number, one: string, other: string): string {
  return `${new Intl.NumberFormat(locale).format(n)} ${new Intl.PluralRules("en").select(n) === "one" ? one : other}`;
}

function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface DueInfo {
  label: string;
  tone: "danger" | "warning" | "normal" | "muted";
}

/** When a due date lies: "Today", "3d overdue", "Tomorrow", "Dec 9"; muted once it is done. */
export function dueInfo(due: string | null, done: boolean): DueInfo | null {
  if (!due) return null;
  const day = due.slice(0, 10);
  const diff = diffDays(today(), day);
  if (done) return { label: shortDay(day), tone: "muted" };
  if (diff < 0) return { label: diff === -1 ? "Yesterday" : `${-diff}d overdue`, tone: "danger" };
  if (diff === 0) return { label: isDay(due) ? "Today" : `Today, ${timeOf(due)}`, tone: "warning" };
  return { label: shortDay(day), tone: "normal" };
}

/** An hour of the grid: "09:00", "14:30". */
export function clock(minutes: number): string {
  return `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
}
