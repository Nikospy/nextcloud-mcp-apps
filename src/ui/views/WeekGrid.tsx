/**
 * The week view: the hours of each day, in a strip of weeks side by side. Scrolled up to either
 * end, the strip grows by a week and loads what is on it, as far as the user goes. The view keeps
 * its place when a week is added on the left.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CalendarView, EventCard } from "../../shared/views";
import { DAY_MINUTES, placeSegments, segmentOnDay } from "../lib/calendar";
import { addDays, clock, dateRange, dayNumber, diffDays, minutesOf, monthShort, startOfWeek, weekdayOf, weekdayShort } from "../lib/format";
import { eventRef, refKey } from "../lib/model";
import { useStore } from "../store";
import { Drag, EvBlock, EvChip, useDrag } from "./calendar/drag";

/** Pixels per hour of the day. */
export const HOUR_PX = 48;
const BODY_PX = 24 * HOUR_PX;
/** The hour the view opens on. */
const START_HOUR = 8;
/** A week is never narrower: a day keeps a column one can read. */
const MIN_WEEK_PX = 7 * 84;
/** The least width of a day's column, and of each lane of overlapping events in it: a week grows wider rather than squeezing text. */
const DAY_MIN_PX = 84;
const LANE_MIN_PX = 76;
/** Weeks beside the one asked for at first, and the most the strip holds (it gives up the far end beyond that). */
const WEEKS_BEFORE = 2;
const WEEKS_AFTER = 3;
const MAX_WEEKS = 30;
const HOURS = Array.from({ length: 24 }, (_, h) => h);

interface Range {
  /** Mondays. */
  first: string;
  last: string;
}

function WeekBlock({ monday, events, drag }: { monday: string; events: EventCard[]; drag: Drag }) {
  const store = useStore();
  const today = store.view.today;
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const keyOf = (e: EventCard) => refKey(eventRef(e.key))!;
  const perDay = days.map((day) => {
    const allday: EventCard[] = [];
    const stretches: { event: EventCard; from: number; to: number }[] = [];
    for (const original of events) {
      // An event being dragged is drawn where the draft puts it.
      const event = drag.shown(original);
      const segment = segmentOnDay(event, day);
      if (!segment) continue;
      if (segment.kind === "allday") allday.push(event);
      else stretches.push({ event, from: segment.from, to: segment.to });
    }
    const byKey = new Map(stretches.map((s) => [s.event.key, s.event]));
    const blocks = placeSegments(stretches.map((s) => ({ key: s.event.key, from: s.from, to: s.to }))).map((p) => ({ ...p, event: byKey.get(p.key)! }));
    return { day, allday, blocks };
  });
  const nowMinutes = minutesOf(store.view.now);
  // A day with several events at once gets a column wide enough for each of them.
  const lanes = perDay.map(({ blocks }) => blocks.reduce((n, b) => Math.max(n, b.lanes), 1));
  const columns = `var(--cal-gutter) ${lanes.map((n) => `minmax(${Math.max(DAY_MIN_PX, n * LANE_MIN_PX)}px, 1fr)`).join(" ")}`;
  const minWidth = `calc(var(--cal-gutter) + ${lanes.reduce((sum, n) => sum + Math.max(DAY_MIN_PX, n * LANE_MIN_PX), 0)}px)`;

  return (
    <section className="cal-week" style={{ minWidth }} aria-label={`Week of ${dateRange(days[0], days[6])}`}>
      <header className="cal-row cal-head" style={{ gridTemplateColumns: columns }}>
        <div className="cal-gutter" />
        {days.map((d) => (
          <div key={d} className={`cal-day-head${d === today ? " is-today" : ""}`}>
            <span className="cal-day-name">{weekdayShort(d)}</span>
            <span className="cal-day-num num">{dayNumber(d)}</span>
            {d.slice(8, 10) === "01" ? <span className="cal-day-month">{monthShort(d)}</span> : null}
          </div>
        ))}
      </header>
      <div className="cal-row cal-allday" style={{ gridTemplateColumns: columns }}>
        <div className="cal-gutter" />
        {perDay.map(({ day, allday }) => (
          <div key={day} className={`cal-allday-cell${isWeekend(day) ? " is-weekend" : ""}`} data-day={day}>
            {allday.slice(0, 3).map((e) => (
              <EvChip key={e.key} event={e} timed={false} drag={drag} step="days" selected={picked(store.selected, keyOf(e))} highlighted={store.highlight.has(keyOf(e))} />
            ))}
            {allday.length > 3 ? <span className="cal-more">+{allday.length - 3}</span> : null}
          </div>
        ))}
      </div>
      <div className="cal-row cal-body" style={{ gridTemplateColumns: columns }}>
        <div className="cal-gutter cal-hours" aria-hidden="true">
          {HOURS.map((h) => (
            <span key={h} className="cal-hour num" style={{ top: h * HOUR_PX }}>
              {clock(h * 60)}
            </span>
          ))}
        </div>
        {perDay.map(({ day, blocks }) => (
          <div key={day} className={`cal-col${isWeekend(day) ? " is-weekend" : ""}${day === today ? " is-today" : ""}`} data-day={day} data-timed="">
            {day === today ? <span className="cal-now" style={{ top: `${(nowMinutes / DAY_MINUTES) * 100}%` }} aria-hidden="true" /> : null}
            {blocks.map((b) => (
              <EvBlock key={b.key} event={b.event} placed={b} drag={drag} selected={picked(store.selected, keyOf(b.event))} highlighted={store.highlight.has(keyOf(b.event))} />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

const isWeekend = (day: string) => [5, 6].includes((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7);

/** Whether the item with this key is the selected one. */
const picked = (selected: ReturnType<typeof useStore>["selected"], key: string) => selected !== null && refKey(selected) === key;

export function WeekGrid({
  view,
  target,
  hidden,
  onVisibleWeek,
}: {
  view: CalendarView;
  target: { day: string; nonce: number } | null;
  /** Calendars the user hid with the legend. */
  hidden: Set<string>;
  onVisibleWeek: (monday: string) => void;
}) {
  const store = useStore();
  const drag = useDrag();
  const shown = useMemo(() => view.events.filter((e) => !hidden.has(e.calendarId)), [view.events, hidden]);
  const scroller = useRef<HTMLDivElement>(null);
  const anchorMonday = startOfWeek(view.anchor);
  const [range, setRange] = useState<Range>(() => ({ first: addDays(anchorMonday, -7 * WEEKS_BEFORE), last: addDays(anchorMonday, 7 * WEEKS_AFTER) }));
  // Read by scroll handlers between renders.
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const [weekW, setWeekW] = useState(0);
  /** Pixels to move the view by after a week was added or dropped on its left. */
  const shift = useRef(0);
  /** The week a navigation asked for, once the strip holds it. */
  const pending = useRef<string | null>(null);
  const ready = useRef(false);
  const lastGrow = useRef(0);
  const visible = useRef(onVisibleWeek);
  visible.current = onVisibleWeek;

  const weeks: string[] = [];
  for (let m = range.first; m <= range.last; m = addDays(m, 7)) weeks.push(m);

  const grow = (side: "before" | "after") => {
    const r = rangeRef.current;
    const w = weekW || MIN_WEEK_PX;
    let next: Range;
    let load: Range;
    if (side === "after") {
      const last = addDays(r.last, 7);
      if (diffDays(r.first, last) / 7 + 1 > MAX_WEEKS) {
        shift.current -= w;
        next = { first: addDays(r.first, 7), last };
      } else next = { first: r.first, last };
      load = { first: last, last: addDays(last, 6) };
    } else {
      const first = addDays(r.first, -7);
      shift.current += w;
      next = { first, last: diffDays(first, r.last) / 7 + 1 > MAX_WEEKS ? addDays(r.last, -7) : r.last };
      load = { first, last: addDays(first, 6) };
    }
    rangeRef.current = next;
    setRange(next);
    void store.ensureLoaded(load.first, load.last);
  };

  const onScroll = () => {
    const el = scroller.current;
    if (!el || !ready.current) return;
    const w = weekW || MIN_WEEK_PX;
    const r = rangeRef.current;
    // Growth is asked for at most every 200 ms: one scroll burst must not add a whole season.
    if (Date.now() - lastGrow.current > 200) {
      const atEnd = el.scrollLeft + el.clientWidth > el.scrollWidth - w * 1.5;
      const atStart = el.scrollLeft < w * 0.5;
      if (atEnd) grow("after");
      else if (atStart) grow("before");
      if (atEnd || atStart) lastGrow.current = Date.now();
    }
    // The week under the middle of the view is the one ‹ and › start from.
    const count = diffDays(r.first, r.last) / 7 + 1;
    visible.current(addDays(r.first, 7 * Math.max(0, Math.min(count - 1, Math.floor((el.scrollLeft + el.clientWidth / 2) / w)))));
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setWeekW(el.querySelector<HTMLElement>(".cal-week")?.getBoundingClientRect().width ?? 0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !weekW) return;
    if (!ready.current) {
      ready.current = true;
      // Opens on the week asked for, with today in view: whole when the week fits, otherwise
      // centred on today's day. It starts at the beginning of the working day, or, late in the
      // day, two hours before now.
      const weekEl = el.querySelectorAll<HTMLElement>(".cal-week")[WEEKS_BEFORE];
      const todayColumn = weekEl?.querySelectorAll<HTMLElement>(".cal-col")[weekdayOf(view.anchor)] ?? null;
      const aligned = (diffDays(range.first, anchorMonday) / 7) * weekW;
      const centred = todayColumn ? todayColumn.offsetLeft + todayColumn.offsetWidth / 2 - el.clientWidth / 2 : aligned;
      // The strip is continuous, so today may sit in the middle even if that shows part of the next week.
      el.scrollLeft = weekW <= el.clientWidth ? aligned : Math.max(0, Math.min(centred, el.scrollWidth - el.clientWidth));
      const nowHour = minutesOf(store.view.now) / 60;
      el.scrollTop = (nowHour >= 20 ? nowHour - 2 : START_HOUR) * HOUR_PX;
    }
    if (shift.current) {
      el.scrollLeft += shift.current;
      shift.current = 0;
    }
  }, [weekW, range.first]);

  // ‹, › and Today: make room for the week, then scroll to it.
  useEffect(() => {
    if (!target) return;
    const monday = startOfWeek(target.day);
    const r = rangeRef.current;
    const next = { first: monday < r.first ? monday : r.first, last: monday > r.last ? monday : r.last };
    rangeRef.current = next;
    setRange(next);
    void store.ensureLoaded(monday, addDays(monday, 6));
    pending.current = monday;
  }, [target]);

  useLayoutEffect(() => {
    const el = scroller.current;
    const monday = pending.current;
    if (!el || !monday || !weekW || !ready.current || monday < range.first || monday > range.last) return;
    pending.current = null;
    el.scrollTo({ left: (diffDays(range.first, monday) / 7) * weekW, behavior: "smooth" });
  }, [range, weekW]);

  return (
    <div
      className="cal"
      ref={scroller}
      onScroll={onScroll}
      style={{ ["--hour-h" as string]: `${HOUR_PX}px`, ["--body-h" as string]: `${BODY_PX}px` }}
      tabIndex={0}
      aria-label="Week view. Events can be dragged to another time or day."
    >
      <div className="cal-strip">
        {weeks.map((monday) => (
          <WeekBlock key={monday} monday={monday} events={shown} drag={drag} />
        ))}
      </div>
    </div>
  );
}
