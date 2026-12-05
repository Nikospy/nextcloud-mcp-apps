/** An event or a reminder as a row: the unit of the agenda and the reminder list. */
import type { EventCard, ReminderCard } from "../../shared/views";
import { timeOf } from "../lib/format";
import { eventRef, matches, refKey, reminderRef } from "../lib/model";
import { useStore } from "../store";
import { DoneBox, Due, Icon, Priority, Tag } from "./bits";

/** An event in a list: its time, what it is, where, and in which calendar. */
export function EventRow({ event }: { event: EventCard }) {
  const store = useStore();
  const selected = refKey(eventRef(event.key));
  const cls = ["row", "row-event", event.status === "CANCELLED" && "is-cancelled", store.selected && refKey(store.selected) === selected && "is-selected", store.highlight.has(selected!) && "is-highlight"]
    .filter(Boolean)
    .join(" ");
  const cancelled = event.status === "CANCELLED";
  return (
    <li className={cls}>
      <span className={`when${event.allDay ? " when-allday" : ""}`}>
        {event.allDay ? (
          <>
            <Icon name="calendar" size={12} />
            <span>All day</span>
          </>
        ) : (
          <>
            <span className="num">{timeOf(event.start)}</span>
            <span className="when-end num">{timeOf(event.end)}</span>
          </>
        )}
      </span>
      <button type="button" className="row-main" onClick={() => store.select(eventRef(event.key))} aria-label={`${event.title}${cancelled ? " (cancelled)" : ""}`}>
        <span className="row-title">
          {event.title}
          {event.repeats ? (
            <span className="meta-icon" title={event.repeats}>
              <Icon name="repeat" size={12} label={`Repeats: ${event.repeats}`} />
            </span>
          ) : null}
          {cancelled ? <span className="row-flag">Cancelled</span> : null}
        </span>
        <span className="card-meta">
          <Tag title={event.calendarTitle} color={event.calendarColor} />
          {event.location ? (
            <span className="meta-place">
              <Icon name="pin" size={12} />
              {event.location}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

/** A reminder in a list: tick it off, see when it is due and how important it is. */
export function ReminderRow({ reminder, showList = true }: { reminder: ReminderCard; showList?: boolean }) {
  const store = useStore();
  const key = refKey(reminderRef(reminder.uid))!;
  const cls = ["row", "row-reminder", reminder.completed && "is-done", store.selected && refKey(store.selected) === key && "is-selected", store.highlight.has(key) && "is-highlight"]
    .filter(Boolean)
    .join(" ");
  return (
    <li className={cls}>
      <DoneBox title={reminder.title} done={reminder.completed} onToggle={() => void store.setDone(reminder, !reminder.completed)} />
      <button type="button" className="row-main" onClick={() => store.select(reminderRef(reminder.uid))} aria-label={reminder.title}>
        <span className="row-title">{reminder.title}</span>
        <span className="card-meta">
          <Due due={reminder.due} done={reminder.completed} />
          <Priority value={reminder.priority} />
          {showList ? <Tag title={reminder.listTitle} color={reminder.listColor} /> : null}
          {reminder.location ? (
            <span className="meta-place">
              <Icon name="pin" size={12} />
              {reminder.location}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

/** Whether the filter text matches an event or a reminder, with where it lives. */
export function eventMatches(query: string, event: EventCard): boolean {
  return matches(query, event, [event.calendarTitle]);
}

export function reminderMatches(query: string, reminder: ReminderCard): boolean {
  return matches(query, reminder, [reminder.listTitle, ...reminder.categories]);
}
