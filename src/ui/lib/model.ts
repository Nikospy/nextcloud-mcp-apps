/** Pure helpers over view payloads: find and patch the items a view holds, wherever it keeps them. */
import type { AnyView, EventCard, ReminderCard } from "../../shared/views";

/** An item of a view: an event (or one happening of a series) or a reminder. */
export interface ItemRef {
  kind: "event" | "reminder";
  /** The event's key (its uid, and for a series the happening's place) or the reminder's uid. */
  id: string;
}

export interface Item {
  ref: ItemRef;
  title: string;
  event?: EventCard;
  reminder?: ReminderCard;
}

export const eventRef = (key: string): ItemRef => ({ kind: "event", id: key });
export const reminderRef = (uid: string): ItemRef => ({ kind: "reminder", id: uid });

/** One string for a reference, to keep selection and highlights in sets. */
export const refKey = (ref: ItemRef | null | undefined): string | null => (ref ? `${ref.kind}:${ref.id}` : null);

export function sameRef(a: ItemRef | null | undefined, b: ItemRef | null | undefined): boolean {
  return refKey(a) === refKey(b);
}

export function allItems(view: AnyView): Item[] {
  switch (view.view) {
    case "agenda": {
      const events = dedupe(view.days.flatMap((d) => d.events), (e) => e.key);
      const reminders = dedupe([...view.days.flatMap((d) => d.reminders), ...view.overdue], (r) => r.uid);
      return [...events.map((event) => ({ ref: eventRef(event.key), title: event.title, event })), ...reminders.map((reminder) => ({ ref: reminderRef(reminder.uid), title: reminder.title, reminder }))];
    }
    case "calendar":
      return dedupe(view.events, (e) => e.key).map((event) => ({ ref: eventRef(event.key), title: event.title, event }));
    case "reminders":
      return dedupe(view.reminders, (r) => r.uid).map((reminder) => ({ ref: reminderRef(reminder.uid), title: reminder.title, reminder }));
  }
}

function dedupe<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(keyOf(item)) ? false : (seen.add(keyOf(item)), true)));
}

export function findItem(view: AnyView, ref: ItemRef | null | undefined): Item | undefined {
  if (!ref) return undefined;
  return allItems(view).find((item) => sameRef(item.ref, ref));
}

const mapAgenda = (view: AnyView, events: (e: EventCard) => EventCard, reminders: (r: ReminderCard) => ReminderCard): AnyView =>
  view.view === "agenda"
    ? { ...view, days: view.days.map((d) => ({ ...d, events: d.events.map(events), reminders: d.reminders.map(reminders) })), overdue: view.overdue.map(reminders) }
    : view;

/** A copy of the view with `fn` applied to the event with this key, in every day it is in. */
export function patchEvent(view: AnyView, key: string, fn: (e: EventCard) => EventCard): AnyView {
  const map = (e: EventCard) => (e.key === key ? fn(e) : e);
  return view.view === "calendar" ? { ...view, events: view.events.map(map) } : mapAgenda(view, map, (r) => r);
}

/** A copy of the view with `fn` applied to the reminder with this uid. */
export function patchReminder(view: AnyView, uid: string, fn: (r: ReminderCard) => ReminderCard): AnyView {
  const map = (r: ReminderCard) => (r.uid === uid ? fn(r) : r);
  if (view.view === "reminders") return { ...view, reminders: view.reminders.map(map) };
  if (view.view !== "agenda") return view;
  // A reminder ticked off leaves the agenda: it has had its day.
  const drop = (r: ReminderCard) => {
    const next = map(r);
    return next.completed ? null : next;
  };
  return { ...view, days: view.days.map((d) => ({ ...d, reminders: d.reminders.map(drop).filter((r): r is ReminderCard => r !== null) })), overdue: view.overdue.map(drop).filter((r): r is ReminderCard => r !== null) };
}

export interface Searchable {
  title: string;
  description?: string | null;
  location?: string | null;
}

/** Case-insensitive match on title, description, location, calendar or list, and categories. */
export function matches(query: string, item: Searchable, extra: string[] = []): boolean {
  if (!query.trim()) return true;
  const q = query.toLowerCase();
  return [item.title, item.description ?? "", item.location ?? "", ...extra].some((s) => s.toLowerCase().includes(q));
}

/** One line for the host's model context, naming the item as the tools do. */
export function describe(item: Item): string {
  if (item.event) {
    const e = item.event;
    const when = e.allDay ? `all day ${e.start}` + (e.end !== e.start ? ` to ${e.end}` : "") : `${e.start} to ${e.end}`;
    return `"${e.title}" (${e.calendarTitle}), ${when}${e.occurrence ? `, one happening of a repeating event (occurrence ${e.occurrence})` : ""}, uid ${e.uid}`;
  }
  const r = item.reminder!;
  return `"${r.title}" (${r.listTitle}), ${r.completed ? "done" : r.due ? `due ${r.due}` : "no due date"}, uid ${r.uid}`;
}
