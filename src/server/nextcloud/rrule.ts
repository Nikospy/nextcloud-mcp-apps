/**
 * Recurrence rules (RRULE) in two directions: built from the words people and models use
 * ("every 2 weeks on Monday", "on the first Friday of each month"), and described in such words
 * when read. A tool also takes a raw RRULE for anything the words cannot say.
 */
import ICAL from "ical.js";
import { addDays, dayIn, isRealDay, startOfDay, toCalDavUtc, weekdayOf } from "../domain/dates.js";
import { NextcloudError } from "./dav.js";

export const WEEKDAYS = ["mo", "tu", "we", "th", "fr", "sa", "su"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const DAY_CODES: Record<Weekday, string> = { mo: "MO", tu: "TU", we: "WE", th: "TH", fr: "FR", sa: "SA", su: "SU" };
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const POSITIONS = ["first", "second", "third", "fourth", "last"] as const;
const POSITION_NUMBERS: Record<(typeof POSITIONS)[number], number> = { first: 1, second: 2, third: 3, fourth: 4, last: -1 };

/** A rule in words: what the tools take in their `repeat` parameter. */
export interface RepeatInput {
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  /** Every n days, weeks, months or years. Default 1. */
  every?: number;
  /** Weekly: the days of the week. Default: the day the event starts on. */
  on?: Weekday[];
  /** Monthly: the day of the month (1-31). Default: the day the event starts on. */
  day_of_month?: number;
  /** Monthly, with `weekday`: "the first Friday", "the last Monday". */
  position?: (typeof POSITIONS)[number];
  weekday?: Weekday;
  /** The last day the rule repeats on, inclusive. */
  until?: string;
  /** How many times it repeats, the first time included. */
  count?: number;
}

/** Every call throws; the annotation lets TypeScript know the branch after it is unreachable. */
const invalid: (message: string) => never = (message) => {
  throw new NextcloudError(message, "invalid_input");
};

/**
 * An RRULE from a rule in words. `start` decides what is left unsaid (the day of the week or month)
 * and in which form UNTIL is written: RFC 5545 wants it as a date for an all-day event, as UTC
 * for a timed one.
 */
export function buildRRule(repeat: RepeatInput, start: { day: string } | { ms: number }, userTz: string): string {
  const { frequency } = repeat;
  const every = repeat.every ?? 1;
  if (!Number.isInteger(every) || every < 1 || every > 1000) invalid(`repeat.every must be a whole number from 1 to 1000, not "${repeat.every}".`);
  if (repeat.count !== undefined && (!Number.isInteger(repeat.count) || repeat.count < 1 || repeat.count > 1000)) invalid(`repeat.count must be a whole number from 1 to 1000, not "${repeat.count}".`);
  if (repeat.until !== undefined && repeat.count !== undefined) invalid("Give either repeat.until or repeat.count, not both.");

  const startDay = "day" in start ? start.day : dayIn(userTz, new Date(start.ms));
  const parts: string[] = [];
  const on = (repeat.on ?? []).map((d) => {
    if (!WEEKDAYS.includes(d)) invalid(`"${d}" is not a day of the week. Use ${WEEKDAYS.join(", ")}.`);
    return DAY_CODES[d];
  });

  if (frequency === "weekly") {
    parts.push(on.length ? `BYDAY=${[...new Set(on)].join(",")}` : `BYDAY=${DAY_CODES[WEEKDAYS[weekdayOf(startDay)]!]}`);
  } else if (frequency === "monthly") {
    const byPosition = repeat.position !== undefined || repeat.weekday !== undefined;
    if (byPosition && repeat.day_of_month !== undefined) invalid("For a monthly rule give either repeat.day_of_month or repeat.position with repeat.weekday, not both.");
    if (byPosition) {
      if (!repeat.position || !repeat.weekday) invalid("A monthly rule by weekday needs both repeat.position (first, second, third, fourth, last) and repeat.weekday.");
      parts.push(`BYDAY=${POSITION_NUMBERS[repeat.position]}${DAY_CODES[repeat.weekday]}`);
    } else if (repeat.day_of_month !== undefined) {
      if (!Number.isInteger(repeat.day_of_month) || repeat.day_of_month < 1 || repeat.day_of_month > 31) invalid(`repeat.day_of_month must be a day of the month (1-31), not "${repeat.day_of_month}".`);
      parts.push(`BYMONTHDAY=${repeat.day_of_month}`);
    }
    // Without either, the rule repeats on the day of the month the event starts on.
  }

  if (repeat.until !== undefined) {
    if (!isRealDay(repeat.until)) invalid(`repeat.until must be a real day (YYYY-MM-DD), not "${repeat.until}".`);
    const lastDay = repeat.until;
    if (lastDay < startDay) invalid(`repeat.until (${lastDay}) lies before the first occurrence (${startDay}).`);
    // RFC 5545: UNTIL is a date for an all-day event, and UTC for a timed one. A last day lasts until it is over.
    parts.push("day" in start ? `UNTIL=${lastDay.replace(/-/g, "")}` : `UNTIL=${toCalDavUtc(startOfDay(addDays(lastDay, 1), userTz).getTime() - 1000)}`);
  }
  if (repeat.count !== undefined) parts.push(`COUNT=${repeat.count}`);
  if (every > 1) parts.push(`INTERVAL=${every}`);

  // ical.js writes the parts in its own order: return them as it does, so that the rule built here
  // is the rule that is stored and read back.
  return ICAL.Recur.fromString([`FREQ=${frequency.toUpperCase()}`, ...parts].join(";")).toString();
}

/** "Monday, Wednesday and Friday" */
function listNames(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const codeToName = (code: string): string => DAY_NAMES[["MO", "TU", "WE", "TH", "FR", "SA", "SU"].indexOf(code.slice(-2))] ?? code;
/** BYDAY positions run from 1 (the first) to 5 (the last possible); -1 is the last. */
const positionWord = (n: number): string => (n < 0 ? "last" : ["", "first", "second", "third", "fourth", "fifth"][n] ?? String(n));

/** A rule in words, e.g. "Every 2 weeks on Monday and Wednesday until 24 December 2026". The rule itself when it cannot be read. */
export function describeRRule(rrule: string, userTz: string): string {
  let rule: ICAL.Recur;
  try {
    rule = ICAL.Recur.fromString(rrule);
  } catch {
    return rrule;
  }
  const part = (name: string): string[] => {
    const value = (rule.parts as unknown as Record<string, unknown>)[name] ?? (rule as unknown as Record<string, unknown>)[name.toLowerCase()];
    return Array.isArray(value) ? value.map(String) : [];
  };
  const numbers = (name: string): number[] => part(name).map(Number).filter((n) => !Number.isNaN(n));
  const unit = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" }[rule.freq] ?? String(rule.freq).toLowerCase();
  const every = rule.interval > 1 ? rule.interval : 1;
  const words = [every === 1 ? `Every ${unit}` : `Every ${every} ${unit}s`];

  const byday = part("BYDAY");
  const dayName = (code: string) => codeToName(code);
  const positioned = byday.filter((code) => /^-?\d/.test(code));
  const plain = byday.filter((code) => !/^-?\d/.test(code)).map(dayName);
  const monthDay = numbers("BYMONTHDAY").filter((n) => n > 0);
  const lastMonthDay = numbers("BYMONTHDAY").includes(-1);
  const months = numbers("BYMONTH");

  if (rule.freq === "WEEKLY" && plain.length) words.push(`on ${listNames(plain)}`);
  if (rule.freq === "MONTHLY") {
    if (positioned.length === 1) words.push(`on the ${positionWord(Number(positioned[0]!.slice(0, -2)))} ${dayName(positioned[0]!)}`);
    else if (plain.length) words.push(`on ${listNames(plain)}`);
    else if (lastMonthDay) words.push("on the last day");
    else if (monthDay.length) words.push(`on day ${listNames(monthDay.map(String))}`);
  }
  if (rule.freq === "YEARLY") {
    if (months.length) words.push(`in ${listNames(months.map((m) => MONTH_NAMES[m - 1] ?? String(m)))}`);
    if (positioned.length === 1) words.push(`on the ${positionWord(Number(positioned[0]!.slice(0, -2)))} ${dayName(positioned[0]!)}`);
    else if (monthDay.length) words.push(`on day ${listNames(monthDay.map(String))}`);
  }

  let ending = "";
  if (rule.until) {
    const day = rule.until.isDate ? `${rule.until.year}-${String(rule.until.month).padStart(2, "0")}-${String(rule.until.day).padStart(2, "0")}` : dayIn(userTz, rule.until.toJSDate());
    ending = `, until ${longDay(day)}`;
  } else if (rule.count) ending = `, ${rule.count} times`;
  return `${words.join(" ")}${ending}.`;
}

/** "24 December 2026" */
export function longDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTH_NAMES[m! - 1]} ${y}`;
}
