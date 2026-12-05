/**
 * The calendar: a week grid with the hours of the day, or a month grid. The user drags an event
 * to move it (an edge to stretch it), which changes it in Nextcloud, with Undo. The week view
 * scrolls on through the weeks and grows as far as the user goes.
 */
import { useEffect, useState } from "react";
import type { CalendarView } from "../../shared/views";
import { Icon, Notes } from "../components/bits";
import { Header } from "../components/Header";
import { addDays, addMonths, dateRange, monthLabel, startOfWeek } from "../lib/format";
import { useStore } from "../store";
import { MonthGrid } from "./MonthGrid";
import { WeekGrid } from "./WeekGrid";

export function Calendar({ view }: { view: CalendarView }) {
  const store = useStore();
  const [visibleWeek, setVisibleWeek] = useState(() => startOfWeek(view.anchor));
  /** The week ‹, › or Today asked for; the nonce makes the same week asked for twice count twice. */
  const [target, setTarget] = useState<{ day: string; nonce: number } | null>(null);
  const week = view.mode === "week";
  const month = `${view.anchor.slice(0, 7)}-01`;
  const title = week ? `Week of ${dateRange(visibleWeek, addDays(visibleWeek, 6))}` : monthLabel(view.anchor);
  // The model can ask what the user is looking at: the week in view, or the month.
  useEffect(() => store.setFocus(week ? visibleWeek : month), [store, week, visibleWeek, month]);
  const byWeek = (weeks: number) => setTarget({ day: addDays(visibleWeek, 7 * weeks), nonce: Date.now() });
  const byMonth = (months: number) => void store.navigate({ mode: "month", date: addMonths(month, months) });
  const toToday = () => (week ? setTarget({ day: view.today, nonce: Date.now() }) : void store.navigate({ mode: "month", date: view.today }));
  const other = () => void store.navigate({ mode: week ? "month" : "week", date: view.anchor });

  return (
    <>
      <Header title={title} context={view.calendarTitle ?? (week ? "Scroll sideways for more weeks" : "Every calendar")}>
        <div className="cal-nav">
          <button type="button" className="icon-btn" aria-label={week ? "Previous week" : "Previous month"} title={week ? "Previous week" : "Previous month"} onClick={() => (week ? byWeek(-1) : byMonth(-1))}>
            <Icon name="chevronLeft" />
          </button>
          <button type="button" className="btn btn-quiet cal-today" onClick={toToday}>
            Today
          </button>
          <button type="button" className="icon-btn" aria-label={week ? "Next week" : "Next month"} title={week ? "Next week" : "Next month"} onClick={() => (week ? byWeek(1) : byMonth(1))}>
            <Icon name="chevronRight" />
          </button>
        </div>
        <div className="seg" role="group" aria-label="View">
          <button type="button" aria-pressed={week} onClick={() => !week && other()}>
            Week
          </button>
          <button type="button" aria-pressed={!week} onClick={() => week && other()}>
            Month
          </button>
        </div>
      </Header>
      <Notes notes={view.notes} />
      {/* A fresh view (another month, a refresh) starts the grids over. */}
      {week ? <WeekGrid key={view.generatedAt} view={view} target={target} onVisibleWeek={setVisibleWeek} /> : <MonthGrid key={view.generatedAt} view={view} />}
      <p className="hint cal-help">Drag an event to move it, or its bottom edge to stretch it. With the keyboard: focus an event and use the arrow keys; hold Shift to change the end.</p>
    </>
  );
}
