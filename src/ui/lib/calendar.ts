/**
 * Where an event goes on a calendar grid: how it spreads over days, and how overlaps in one day
 * are put side by side. Pure geometry over the view's cards, in the minutes of a day.
 */
import type { EventCard } from "../../shared/views";
import { addDays, diffDays, minutesOf, zonedIso } from "./format";

export const DAY_MINUTES = 1440;

/** An event on one day of a grid. */
export type Segment = { kind: "allday" } | { kind: "timed"; from: number; to: number };

/** How an event appears on a day: not at all, as a whole-day item, or as a stretch of the day's minutes. */
export function segmentOnDay(e: EventCard, day: string): Segment | null {
  // The times are written in the user's zone, so their text names the local day and minute.
  const first = e.start.slice(0, 10);
  const last = e.end.slice(0, 10);
  if (day < first || day > last) return null;
  if (e.allDay) return { kind: "allday" };
  const from = day === first ? minutesOf(e.start) : 0;
  const to = day === last ? minutesOf(e.end) : DAY_MINUTES;
  // One that fills the day is a whole-day item; one that ends at midnight does not touch this day.
  if (from === 0 && to === DAY_MINUTES) return { kind: "allday" };
  if (to <= from) return to === 0 ? null : { kind: "timed", from, to: from + 15 };
  return { kind: "timed", from, to };
}

export interface Placed {
  key: string;
  from: number;
  to: number;
  /** Lane among the `lanes` its overlap group needs: 0 = leftmost. */
  lane: number;
  lanes: number;
}

/** Puts stretches that overlap side by side: each takes a lane among the ones its overlap group needs. */
export function placeSegments(stretches: { key: string; from: number; to: number }[]): Placed[] {
  const sorted = [...stretches].sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Placed[] = [];
  const flush = (group: { key: string; from: number; to: number }[]) => {
    // The minute at which each lane is free again.
    const freeAt: number[] = [];
    const start = out.length;
    for (const s of group) {
      let lane = freeAt.findIndex((free) => free <= s.from);
      if (lane === -1) {
        lane = freeAt.length;
        freeAt.push(s.to);
      } else freeAt[lane] = s.to;
      out.push({ key: s.key, from: s.from, to: s.to, lane, lanes: 0 });
    }
    for (const p of out.slice(start)) p.lanes = freeAt.length;
  };
  let group: { key: string; from: number; to: number }[] = [];
  let groupEnd = -1;
  for (const s of sorted) {
    if (group.length && s.from >= groupEnd) {
      flush(group);
      group = [];
    }
    groupEnd = group.length === 0 ? s.to : Math.max(groupEnd, s.to);
    group.push(s);
  }
  flush(group);
  return out;
}

/** The minutes a drag of the pointer means, in steps of 15. */
export function snapMinutes(minutes: number): number {
  return Math.round(minutes / 15) * 15;
}

/** An event's time on another day, at the same wall-clock: "2026-12-05T13:00:00+01:00" two days later. */
export function shiftDays(iso: string, days: number): string {
  return days ? addDays(iso.slice(0, 10), days) + iso.slice(10) : iso;
}

/** How long an event is, in the minutes its texts show (a whole day for an all-day one). */
export function lengthMinutes(start: string, end: string, allDay: boolean): number {
  return allDay ? diffDays(start, end) * DAY_MINUTES + DAY_MINUTES : diffDays(start.slice(0, 10), end.slice(0, 10)) * DAY_MINUTES + minutesOf(end) - minutesOf(start);
}

/** The event moved and stretched as a drag means it: its start at `startMinutes` of that day, with its length kept unless `endMinutes` is given. */
export function dragged(e: EventCard, day: string, startMinutes: number, endMinutes?: number): { start: string; end: string } {
  const length = lengthMinutes(e.start, e.end, e.allDay);
  const to = (minutes: number) => zonedIso(addDays(day, Math.floor(minutes / DAY_MINUTES)), ((minutes % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES);
  return { start: to(startMinutes), end: to(endMinutes ?? startMinutes + length) };
}
