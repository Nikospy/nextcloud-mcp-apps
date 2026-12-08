/**
 * Dragging an event on the calendar, with the pointer or the keyboard, and the two shapes an
 * event takes on a grid: a block in the hours of a day, and a chip for a whole day or a month
 * cell. The change is made in Nextcloud once the drag ends; while it lasts a draft is drawn.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { EventCard } from "../../../shared/views";
import { DAY_MINUTES, dragged, lengthMinutes, shiftDays, snapMinutes, type Placed } from "../../lib/calendar";
import { diffDays, minutesOf, shortDay, timeOf } from "../../lib/format";
import { eventRef } from "../../lib/model";
import { useStore } from "../../store";
interface Draft {
  key: string;
  start: string;
  end: string;
}
/** What lies under the pointer: a day, and in the hours of a day also the minute and the scale. */
function targetAt(x: number, y: number): { day: string; timed?: { pxPerMinute: number } } | null {
  const hit = document.elementFromPoint(x, y) as HTMLElement | null;
  let cell = hit?.closest<HTMLElement>("[data-day]");
  if (!cell?.dataset.day) return null;
  // An event lies under the pointer (the one being dragged, or one it is drawn beside), and events can reach
  // past the edge of their column: the hit then gives the day the event belongs to, not the one it lies in.
  // The day is taken from the column of the same row that lies under the pointer.
  if (hit?.closest(".cal-ev")) {
    const over = (Array.from(cell.parentElement?.children ?? []) as HTMLElement[]).find((c) => {
      const r = c.getBoundingClientRect();
      return x >= r.left && x < r.right;
    });
    if (over?.dataset.day) cell = over;
  }
  const day = cell.dataset.day;
  if (!day) return null;
  if (cell.dataset.timed === undefined) return { day };
  return { day, timed: { pxPerMinute: cell.getBoundingClientRect().height / DAY_MINUTES } };
}
/** Which way the arrow keys move an event: by minutes (the hours of a day), by days (a week's whole-day row), or by days and weeks (a month). */
export type KeyStep = "minutes" | "days" | "month";
/** What the toast says of a change: where the event went, or when it ends now if only the end moved. */
function changeText(event: EventCard, moved: EventCard): string {
  if (moved.start !== event.start) return moved.allDay ? `Moved to ${moved.start}` : `Moved to ${timeOf(moved.start)} on ${shortDay(moved.start.slice(0, 10))}`;
  return `Now ends ${moved.allDay ? moved.end : `${timeOf(moved.end)} on ${shortDay(moved.end.slice(0, 10))}`}`;
}
export function useDrag() {
  const store = useStore();
  const [draft, setDraft] = useState<Draft | null>(null);
  const drag = useRef<{ event: EventCard; mode: "move" | "end"; x: number; y: number; draft: Draft | null } | null>(null);
  const keyTimer = useRef<number | undefined>(undefined);
  const onDown = (e: ReactPointerEvent<HTMLElement>, event: EventCard, mode: "move" | "end") => {
    if (e.button !== 0 || !event.writable) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { event, mode, x: e.clientX, y: e.clientY, draft: null };
    // The grid is followed from the window, not from the event: while the drag lasts the event is redrawn
    // where the pointer is going, and over an empty hour there is no event under the pointer at all.
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };
  const onMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const target = targetAt(e.clientX, e.clientY);
    if (!target) return;
    const { event } = d;
    const startDay = event.start.slice(0, 10);
    const days = diffDays(d.mode === "end" ? event.end.slice(0, 10) : startDay, target.day);
    let next: Draft;
    if (event.allDay || !target.timed) {
      // By whole days: onto the day under the pointer, at the same wall-clock.
      next = { key: event.key, start: d.mode === "end" ? event.start : shiftDays(event.start, days), end: shiftDays(event.end, days) };
    } else {
      // Measured from where the pointer started, so that grabbing an event in its middle does not jump it.
      const delta = snapMinutes((e.clientY - d.y) / target.timed.pxPerMinute) + days * DAY_MINUTES;
      const from = minutesOf(event.start);
      next = {
        key: event.key,
        ...(d.mode === "move" ? dragged(event, startDay, from + delta) : dragged(event, startDay, from, Math.max(from + 15, lengthMinutes(event.start, event.end, false) + delta))),
      };
    }
    d.draft = next;
    setDraft(next);
  };
  const commit = (event: EventCard, next: Draft) => {
    if (next.start === event.start && next.end === event.end) return;
    void store.moveEvent(event, next.start, next.end, (moved) => changeText(event, moved));
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    const d = drag.current;
    drag.current = null;
    setDraft(null);
    if (!d) return;
    // A click without a movement opens the event.
    if (!d.draft) store.select(eventRef(d.event.key));
    else commit(d.event, d.draft);
  };
  const onKey = (e: ReactKeyboardEvent<HTMLElement>, event: EventCard, step: KeyStep) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      store.select(eventRef(event.key));
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key) || !event.writable) return;
    e.preventDefault();
    const current = draft?.key === event.key ? draft : { key: event.key, start: event.start, end: event.end };
    const back = e.key === "ArrowLeft" || e.key === "ArrowUp";
    const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
    // Left and right move by a day; up and down by the step of the grid, unless Shift makes them stretch the event.
    const stretch = e.shiftKey && !event.allDay;
    // Up and down mean a quarter of an hour in the hours of a day, and a week everywhere else.
    const verticalStep = vertical ? (step === "minutes" ? 15 : 7 * DAY_MINUTES) : DAY_MINUTES;
    let next: Draft;
    if (stretch) {
      const from = minutesOf(current.start);
      const length = Math.max(15, lengthMinutes(current.start, current.end, false) + (back ? -verticalStep : verticalStep));
      next = { ...current, end: dragged(event, current.start.slice(0, 10), from, from + length).end };
    } else if (vertical && step === "minutes" && !event.allDay) {
      next = { key: event.key, ...dragged(event, current.start.slice(0, 10), minutesOf(current.start) + (back ? -15 : 15)) };
    } else {
      const days = vertical ? (back ? -7 : 7) : back ? -1 : 1;
      next = { key: event.key, start: shiftDays(current.start, days), end: shiftDays(current.end, days) };
    }
    setDraft(next);
    window.clearTimeout(keyTimer.current);
    keyTimer.current = window.setTimeout(() => {
      commit(event, next);
      setDraft(null);
    }, 450);
  };
  /** The event as it is drawn while it is being dragged: at the place of the draft. */
  const shown = (event: EventCard): EventCard => (draft?.key === event.key ? { ...event, ...draft } : event);
  const isDrafted = (event: EventCard) => draft?.key === event.key;
  useEffect(() => () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
  }, []);
  return {
    draft,
    shown,
    isDrafted,
    onDown,
    onMove,
    onUp,
    onKey,
    select: (event: EventCard) => store.select(eventRef(event.key)),
  };
}
export type Drag = ReturnType<typeof useDrag>;
const colorOf = (event: EventCard) => ({ ["--ev" as string]: event.calendarColor ?? "var(--text-3)" }) as CSSProperties;
/** An event in the hours of a day: a block from its start to its end, in its lane. */
export function EvBlock({ event, placed, drag, selected, highlighted }: { event: EventCard; placed: Placed; drag: Drag; selected: boolean; highlighted: boolean }) {
  const style: CSSProperties = {
    ...colorOf(event),
    top: `${(placed.from / DAY_MINUTES) * 100}%`,
    height: `calc(${((placed.to - placed.from) / DAY_MINUTES) * 100}% - 2px)`,
    left: `calc(${(placed.lane / placed.lanes) * 100}% + 1px)`,
    width: `calc(${100 / placed.lanes}% - 3px)`,
  };
  // The height of a block decides what it shows. The title matters more than the time: under a
  // quarter of an hour it is the title alone; up to an hour and a half one line of it and the time.
  const minutes = placed.to - placed.from;
  const cls = ["cal-ev", minutes < 45 && "is-short", minutes >= 45 && minutes < 90 && "is-medium", selected && "is-selected", highlighted && "is-highlight", !event.writable && "is-locked", drag.isDrafted(event) && "is-dragging", event.status === "CANCELLED" && "is-cancelled"]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={cls}
      style={style}
      role="button"
      tabIndex={0}
      aria-label={`${event.title}, ${timeOf(event.start)} to ${timeOf(event.end)}${event.repeats ? ", repeats" : ""}${event.writable ? ". Arrow keys move it, Shift and arrows change the end" : ""}.`}
      onPointerDown={(e) => drag.onDown(e, event, "move")}
      onKeyDown={(e) => drag.onKey(e, event, "minutes")}
      onClick={event.writable ? undefined : () => drag.select(event)}
    >
      <span className="cal-ev-title">{event.title}</span>
      {minutes < 45 ? null : (
        <span className="cal-ev-time num">
          {timeOf(event.start)}–{timeOf(event.end)}
        </span>
      )}
      {event.writable ? <span className="cal-ev-edge" onPointerDown={(e) => drag.onDown(e, event, "end")} /> : null}
    </div>
  );
}
/** An event as a chip: for a whole day in the week view, and for every event in a month cell. */
export function EvChip({ event, timed, drag, selected, highlighted, step }: { event: EventCard; timed: boolean; drag: Drag; selected: boolean; highlighted: boolean; step: KeyStep }) {
  const cls = ["cal-chip", !event.writable && "is-locked", selected && "is-selected", highlighted && "is-highlight", event.status === "CANCELLED" && "is-cancelled"]
    .filter(Boolean)
    .join(" ")
    .trim();
  return (
    <div
      className={cls}
      style={colorOf(event)}
      role="button"
      tabIndex={0}
      aria-label={`${event.title}${timed ? `, ${timeOf(event.start)}` : ", all day"}${event.repeats ? ", repeats" : ""}${event.writable ? ". Arrow keys move it" : ""}.`}
      onPointerDown={(e) => drag.onDown(e, event, "move")}
      onKeyDown={(e) => drag.onKey(e, event, step)}
      onClick={event.writable ? undefined : () => drag.select(event)}
    >
      {timed ? <span className="cal-chip-time num">{timeOf(event.start)}</span> : null}
      <span className="cal-chip-title">{event.title}</span>
    </div>
  );
}
