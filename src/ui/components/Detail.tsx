/**
 * Side panel for the selected event or reminder: the few edits worth doing without leaving the
 * chat. A field keeps what is typed and saves it when it loses the focus (Enter saves too,
 * Escape puts the old value back); selects save at once.
 */
import { useEffect, useId, useRef, useState, type ChangeEvent as ReactChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { EventCard, ReminderCard } from "../../shared/views";
import { isDay, shortDay, timeOf } from "../lib/format";
import { findItem } from "../lib/model";
import { useVisibleRect } from "../lib/visible";
import { useStore, type EventChange, type ReminderChange } from "../store";
import { Icon, Labels, Tag, priorityLabel } from "./bits";

type PriorityLabel = "None" | "High" | "Medium" | "Low";

/** The number iCalendar gives a priority, as the tools take it (the smaller, the more important). */
const PRIORITY_VALUE: Record<PriorityLabel, number> = { None: 0, High: 1, Medium: 5, Low: 9 };

/** The value a date input takes: "YYYY-MM-DD", or "YYYY-MM-DDTHH:mm" for a time (a local wall-clock, as the tools take it). */
const toInput = (value: string | null) => (value ? (isDay(value) ? value : value.slice(0, 16)) : "");

interface FieldProps {
  id?: string;
  label: string;
  /** What the field shows, or null when nothing is set. */
  value: string | null;
  /** The value for the input; defaults to `value`. */
  input?: string;
  type?: "text" | "date" | "datetime-local";
  multiline?: boolean;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  /** Saves the new value; "" means "clear it". */
  onSave: (value: string) => void;
}

function Field({ id, label, value, input, type = "text", multiline, placeholder, disabled, className, onSave }: FieldProps) {
  const shown = input ?? value ?? "";
  const [draft, setDraft] = useState(shown);
  // A new value from the server replaces what is being typed only when the field is not focused.
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(shown);
  }, [shown]);
  const save = () => {
    const next = draft.trim();
    if (next !== shown.trim()) onSave(next);
    else setDraft(shown);
  };
  const handlers = {
    id,
    "aria-label": label,
    value: draft,
    placeholder,
    disabled,
    onFocus: () => (focused.current = true),
    onChange: (e: ReactChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(e.target.value),
    onBlur: () => {
      focused.current = false;
      save();
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (e.key === "Escape") {
        setDraft(shown);
        e.currentTarget.blur();
      }
      if (e.key === "Enter" && !multiline) {
        e.preventDefault();
        e.currentTarget.blur();
      }
    },
  };
  return multiline ? (
    <textarea {...handlers} rows={4} className="field-area" />
  ) : (
    <input type={type} {...handlers} className={className} />
  );
}

function EventDetail({ event }: { event: EventCard }) {
  const store = useStore();
  const prefix = useId();
  const { links } = store.view;
  const update = (change: EventChange) => void store.updateEvent(event, change);
  const locked = !event.writable;
  const allDay = event.allDay;
  const when = (value: string) => (allDay ? value : `${timeOf(value)} on ${shortDay(value.slice(0, 10))}`);
  return (
    <>
      <div className="detail-head">
        <Tag title={event.calendarTitle} color={event.calendarColor} />
        <button type="button" className="icon-btn detail-close" aria-label="Close details" onClick={() => store.select(null)}>
          <Icon name="close" />
        </button>
      </div>
      <Field label="Title" className="detail-title detail-input" value={event.title} placeholder="Title" disabled={locked} onSave={(title) => title && update({ title })} />
      {locked ? <p className="hint">{event.calendarTitle} is read-only for this account: only its owner can change this event.</p> : null}

      <dl className="fields">
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-start`}>{allDay ? "From" : "Starts"}</label>
          </dt>
          <dd>
            <Field
              id={`${prefix}-start`}
              label={allDay ? "From" : "Starts"}
              type={allDay ? "date" : "datetime-local"}
              value={event.start}
              disabled={locked}
              onSave={(start) => start && void store.moveEvent(event, start, undefined, (moved) => `Moved to ${when(moved.start)}`)}
            />
          </dd>
        </div>
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-end`}>{allDay ? "Until" : "Ends"}</label>
          </dt>
          <dd>
            <Field id={`${prefix}-end`} label={allDay ? "Until" : "Ends"} type={allDay ? "date" : "datetime-local"} value={event.end} disabled={locked} onSave={(end) => end && update({ end })} />
          </dd>
        </div>
        {event.repeats ? (
          <div className="field field-wide">
            <dt>{event.occurrence ? "Repeats" : "Series"}</dt>
            <dd className="field-text">
              {event.repeats}
              {event.occurrence ? ". This one happening is changed on its own; the others stay as they are." : ". A change of the time moves every happening."}
            </dd>
          </div>
        ) : null}
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-place`}>Location</label>
          </dt>
          <dd>
            <Field id={`${prefix}-place`} label="Location" value={event.location} placeholder="Add a place" disabled={locked} onSave={(location) => update({ location })} />
          </dd>
        </div>
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-notes`}>Notes</label>
          </dt>
          <dd>
            <Field id={`${prefix}-notes`} label="Notes" value={event.description} placeholder="Add notes" multiline disabled={locked} onSave={(description) => update({ description })} />
          </dd>
        </div>
      </dl>

      <div className="detail-actions">
        <button type="button" className="btn" onClick={() => void store.ask(`Let's work on the event "${event.title}" (${event.calendarTitle}) at ${event.start}. Show me the details and suggest the next step.`)}>
          <Icon name="chat" /> Discuss in chat
        </button>
        <button type="button" className="btn btn-quiet" onClick={() => void store.open(links.calendar)}>
          <Icon name="external" /> Open in Nextcloud
        </button>
      </div>
    </>
  );
}

function ReminderDetail({ reminder }: { reminder: ReminderCard }) {
  const store = useStore();
  const prefix = useId();
  const { links } = store.view;
  const update = (change: ReminderChange) => void store.updateReminder(reminder, change);
  const timed = reminder.due !== null && !isDay(reminder.due);
  return (
    <>
      <div className="detail-head">
        <Tag title={reminder.listTitle} color={reminder.listColor} />
        <button type="button" className="icon-btn detail-close" aria-label="Close details" onClick={() => store.select(null)}>
          <Icon name="close" />
        </button>
      </div>
      <Field label="Title" className="detail-title detail-input" value={reminder.title} placeholder="Title" onSave={(title) => title && update({ title })} />

      <button type="button" className={reminder.completed ? "btn" : "btn btn-primary"} onClick={() => void store.setDone(reminder, !reminder.completed)}>
        <Icon name="check" /> {reminder.completed ? "Reopen reminder" : "Mark done"}
      </button>

      <dl className="fields">
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-due`}>Due</label>
          </dt>
          <dd>
            <Field id={`${prefix}-due`} label="Due" type={timed ? "datetime-local" : "date"} value={reminder.due} onSave={(due) => update({ due })} />
          </dd>
        </div>
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-prio`}>Priority</label>
          </dt>
          <dd>
            <select id={`${prefix}-prio`} value={priorityLabel(reminder.priority)} onChange={(e) => update({ priority: PRIORITY_VALUE[e.target.value as PriorityLabel] })}>
              {["None", "High", "Medium", "Low"].map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </dd>
        </div>
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-place`}>Location</label>
          </dt>
          <dd>
            <Field id={`${prefix}-place`} label="Location" value={reminder.location} placeholder="Add a place" onSave={(location) => update({ location })} />
          </dd>
        </div>
        {reminder.categories.length ? (
          <div className="field">
            <dt>Categories</dt>
            <dd>
              <Labels labels={reminder.categories} max={6} />
            </dd>
          </div>
        ) : null}
        <div className="field">
          <dt>
            <label htmlFor={`${prefix}-notes`}>Notes</label>
          </dt>
          <dd>
            <Field id={`${prefix}-notes`} label="Notes" value={reminder.description} placeholder="Add notes" multiline onSave={(description) => update({ description })} />
          </dd>
        </div>
      </dl>

      <div className="detail-actions">
        <button type="button" className="btn" onClick={() => void store.ask(`Let's work on the reminder "${reminder.title}" (${reminder.listTitle})${reminder.due ? `, due ${reminder.due}` : ""}. Show me the details and suggest the next step.`)}>
          <Icon name="chat" /> Discuss in chat
        </button>
        <button type="button" className="btn btn-quiet" onClick={() => void store.open(links.tasks)}>
          <Icon name="external" /> Open in Nextcloud
        </button>
      </div>
    </>
  );
}

export function Detail() {
  const store = useStore();
  const { view, selected, select } = store;
  const item = findItem(view, selected);
  const closeRef = useRef<HTMLButtonElement>(null);
  const visible = useVisibleRect();
  const wide = window.matchMedia("(min-width: 900px)").matches;
  const key = item ? `${item.ref.kind}:${item.ref.id}` : "";

  useEffect(() => {
    if (item) closeRef.current?.focus();
  }, [key]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && select(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [select]);

  if (!item) return null;
  const label = item.event ? `Event ${item.title}` : `Reminder ${item.title}`;

  return (
    <aside className="detail" aria-label={label} style={wide ? { top: Math.max(16, visible.top + 16) } : { top: Math.max(visible.top, visible.bottom - Math.min(560, (visible.bottom - visible.top) * 0.75)) }}>
      {item.event ? <EventDetail key={key} event={item.event} /> : <ReminderDetail key={key} reminder={item.reminder!} />}
    </aside>
  );
}
