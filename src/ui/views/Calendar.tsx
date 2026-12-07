/**
 * The calendar: a week grid with the hours of the day, or a month grid. The user drags an event
 * to move it (an edge to stretch it), which changes it in Nextcloud, with Undo. The week view
 * scrolls on through the weeks and grows as far as the user goes.
 *
 * A legend names the calendars in their colors; a calendar is hidden or shown by clicking its name.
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
  /** Calendars the user hid with the legend. */
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const week = view.mode === "week";
  const month = `${view.anchor.slice(0, 7)}-01`;
  const title = week ? `Week of ${dateRange(visibleWeek, addDays(visibleWeek, 6))}` : monthLabel(view.anchor);
  // The model can ask what the user is looking at: the week in view, or the month.
  useEffect(() => store.setFocus(week ? visibleWeek : month), [store, week, visibleWeek, month]);
  const byWeek = (weeks: number) => setTarget({ day: addDays(visibleWeek, 7 * weeks), nonce: Date.now() });
  const byMonth = (months: number) => void store.navigate({ mode: "month", date: addMonths(month, months) });
  const toToday = () => (week ? setTarget({ day: view.today, nonce: Date.now() }) : void store.navigate({ mode: "month", date: view.today }));
  // Switching grids keeps the user's place: the month of the week in view, the week of the month in view.
  const other = () => void store.navigate({ mode: week ? "month" : "week", date: week ? visibleWeek : view.anchor });
  const toggle = (id: string) =>
    setHidden((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // With one calendar asked for, the legend is that one.
  const calendars = view.calendarId ? view.calendars.filter((c) => c.id === view.calendarId) : view.calendars;

  return (
    <>
      <Header title={title} context={week ? "Scroll sideways for more weeks" : undefined}>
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
      {calendars.length ? (
        <div className="cal-legend" role="group" aria-label="Calendars">
          {calendars.map((c) => {
            const off = hidden.has(c.id);
            return (
              <button key={c.id} type="button" className={`cal-legend-item${off ? " is-off" : ""}`} aria-pressed={!off} title={off ? `Show ${c.title}` : `Hide ${c.title}`} onClick={() => toggle(c.id)}>
                <span className="dot" style={{ background: c.color ?? "var(--text-3)" }} aria-hidden="true" />
                {c.title}
              </button>
            );
          })}
        </div>
      ) : null}
      <Notes notes={view.notes} />
      {/* A fresh view (another month, a refresh) starts the grids over. */}
      {week ? <WeekGrid key={view.generatedAt} view={view} target={target} hidden={hidden} onVisibleWeek={setVisibleWeek} /> : <MonthGrid key={view.generatedAt} view={view} hidden={hidden} />}
      <p className="hint cal-help">Drag an event to move it, or its bottom edge to stretch it. With the keyboard: focus an event and use the arrow keys; hold Shift to change the end.</p>
    </>
  );
}
