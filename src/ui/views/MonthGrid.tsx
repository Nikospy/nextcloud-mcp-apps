/**
 * The month view: six weeks of day cells, Monday first. Events are chips; one is dragged to
 * another day to move it there. A crowded day folds what does not fit behind "more".
 */
import { useState } from "react";
import type { CalendarView } from "../../shared/views";
import { segmentOnDay } from "../lib/calendar";
import { addDays, dayNumber, monthShort, startOfWeek, weekdayShort } from "../lib/format";
import { eventRef, refKey } from "../lib/model";
import { useStore } from "../store";
import { EvChip, useDrag } from "./calendar/drag";

/** The grid always has six rows, so that a month keeps its height from one to the next. */
export const ROWS = 6;
const DAYS = 7 * ROWS;
/** Chips a day shows before folding the rest. */
const FIT = 4;

const isWeekend = (day: string) => [5, 6].includes((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7);

export function MonthGrid({ view, hidden }: { view: CalendarView; hidden: Set<string> }) {
  const store = useStore();
  const drag = useDrag();
  const [expanded, setExpanded] = useState<string | null>(null);
  const month = view.anchor.slice(0, 7);
  const today = view.today;
  const days = Array.from({ length: DAYS }, (_, i) => addDays(startOfWeek(`${month}-01`), i));
  // Calendars the user hid with the legend are not drawn.
  const byKey = new Map(view.events.filter((e) => !hidden.has(e.calendarId)).map((e) => [e.key, e]));

  return (
    <div className="cal-month" aria-label="Month view. Events can be dragged to another day.">
      <div className="cal-month-head" aria-hidden="true">
        {days.slice(0, 7).map((d) => (
          <span key={d}>{weekdayShort(d)}</span>
        ))}
      </div>
      <div className="cal-month-grid">
        {days.map((day) => {
          const items: { key: string; timed: boolean }[] = [];
          for (const original of view.events) {
            // An event being dragged is drawn where the draft puts it.
            const segment = segmentOnDay(drag.shown(original), day);
            if (segment) items.push({ key: original.key, timed: segment.kind === "timed" });
          }
          const shown = expanded === day ? items.length : FIT;
          return (
            <div key={day} className={`cal-cell${day.slice(0, 7) !== month ? " is-outside" : ""}${day === today ? " is-today" : ""}${isWeekend(day) ? " is-weekend" : ""}`} data-day={day}>
              <div className="cal-cell-head">
                <span className="cal-weekday">{weekdayShort(day)}</span>
                <span className="cal-day-num num">{dayNumber(day)}</span>
                {day.slice(8, 10) === "01" ? <span className="cal-day-month">{monthShort(day)}</span> : null}
              </div>
              <div className="cal-cell-items">
                {items.slice(0, shown).map(({ key, timed }) => {
                  const event = byKey.get(key)!;
                  const itemKey = refKey(eventRef(key))!;
                  return <EvChip key={key} event={drag.shown(event)} timed={timed} drag={drag} step="month" selected={store.selected !== null && refKey(store.selected) === itemKey} highlighted={store.highlight.has(itemKey)} />;
                })}
                {items.length > shown ? (
                  <button type="button" className="cal-more" onClick={() => setExpanded(day)} aria-label={`Show ${items.length - shown} more on ${day}`}>
                    +{items.length - shown} more
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
