/**
 * App state and the actions views call. Writes are optimistic: the view updates at once,
 * the tool call follows, a failure rolls back and says so, and the answer replaces the guess.
 * Reversible actions offer Undo.
 */
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { AnyView, EventCard, ReminderCard, ReminderGrouping } from "../shared/views";
import type { Bridge, HostInfo } from "./bridge";
import { describe, findItem, patchEvent, patchReminder, type ItemRef } from "./lib/model";

export interface Toast {
  id: number;
  text: string;
  tone: "normal" | "danger";
  undo?: () => void;
}

/** A change to an event as nextcloud_update_event takes it: times as ISO 8601 or a day, "" clears a text. */
export type EventChange = Partial<Pick<EventCard, "title" | "start" | "end" | "location" | "description">>;
/** A change to a reminder as nextcloud_update_reminder takes it. */
export type ReminderChange = Partial<Pick<ReminderCard, "title" | "due" | "location" | "description" | "priority">> & { completed?: boolean };

export interface Store {
  view: AnyView;
  host: HostInfo;
  selected: ItemRef | null;
  /** refKey() of highlighted items. */
  highlight: Set<string>;
  query: string;
  busy: boolean;
  toast: Toast | null;
  /** Reminders: how they are grouped. */
  grouping: ReminderGrouping;
  /** Calendar: the first day of what the user is looking at (a Monday, or the 1st of a month). */
  focus: string | null;
  select(ref: ItemRef | null): void;
  setHighlight(keys: string[]): void;
  setQuery(q: string): void;
  setGrouping(grouping: ReminderGrouping): void;
  setFocus(day: string | null): void;
  refresh(): Promise<void>;
  /** Calls the tool that opened the view with other arguments (another month, another mode) and shows what it answers. */
  navigate(args: Record<string, unknown>): Promise<boolean>;
  updateEvent(event: EventCard, change: EventChange): Promise<boolean>;
  /** Moves an event and offers Undo, which puts it back. */
  moveEvent(event: EventCard, start: string, end: string | undefined, message: (moved: EventCard) => string): Promise<void>;
  updateReminder(reminder: ReminderCard, change: ReminderChange): Promise<boolean>;
  /** Finishes a reminder or opens it again; finished, it leaves the agenda and Undo brings it back. */
  setDone(reminder: ReminderCard, done: boolean): Promise<void>;
  /** Calendar: makes sure the events from `from` to `to` are there, asking the view's own tool for more when they are not. */
  ensureLoaded(from: string, to: string): Promise<void>;
  ask(text: string): Promise<void>;
  open(url: string): Promise<void>;
  fullscreen(on: boolean): Promise<void>;
  dismissToast(): void;
}

const Ctx = createContext<Store | null>(null);

export function useStore(): Store {
  const s = useContext(Ctx);
  if (!s) throw new Error("useStore outside provider");
  return s;
}

/** What the update tools answer about the item: the tools' own view of it. */
interface Answer {
  title?: string;
  start?: string;
  end?: string;
  location?: string | null;
  description?: string | null;
  due?: string | null;
  completed?: boolean;
  priority?: string;
  priority_value?: number;
  completed_at?: string | null;
}

export function StoreProvider(props: { bridge: Bridge; initial: AnyView; host: HostInfo; onView: (v: AnyView) => void; children: ReactNode }) {
  const { bridge } = props;
  const [view, setViewState] = useState<AnyView>(props.initial);
  const viewRef = useRef(view);
  const setView = useCallback(
    (v: AnyView) => {
      viewRef.current = v;
      setViewState(v);
      props.onView(v);
    },
    [props],
  );
  if (props.initial !== viewRef.current && props.initial.generatedAt !== viewRef.current.generatedAt) {
    viewRef.current = props.initial;
  }
  const [selected, setSelected] = useState<ItemRef | null>(null);
  const [highlight, setHighlightState] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [grouping, setGrouping] = useState<ReminderGrouping>(props.initial.view === "reminders" ? props.initial.grouping : "due");
  const [focus, setFocus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const toastId = useRef(0);

  const say = useCallback((text: string, tone: Toast["tone"] = "normal", undo?: () => void) => {
    const id = ++toastId.current;
    setToast({ id, text, tone, undo });
    window.setTimeout(() => setToast((t) => (t?.id === id ? null : t)), undo ? 6000 : 4000);
  }, []);

  /** Runs a tool call; on failure restores `rollback` and shows the error. */
  const run = useCallback(
    async (name: string, args: Record<string, unknown>, rollback: AnyView, failText: string): Promise<Answer | null> => {
      try {
        const r = await bridge.callTool(name, args);
        if (r.isError) throw new Error(errorText(r.text));
        return readAnswer(r.text);
      } catch (err) {
        setView(rollback);
        say(`${failText}: ${(err as Error).message}`, "danger");
        return null;
      }
    },
    [bridge, say, setView],
  );

  const refresh = useCallback(async () => {
    const src = viewRef.current.source;
    setBusy(true);
    try {
      const r = await bridge.callTool(src.tool, src.args);
      if (r.isError || !r.structured) throw new Error(errorText(r.text));
      setView(r.structured as unknown as AnyView);
    } catch (err) {
      say(`Could not refresh: ${(err as Error).message}`, "danger");
    } finally {
      setBusy(false);
    }
  }, [bridge, say, setView]);

  const navigate = useCallback(
    async (args: Record<string, unknown>) => {
      const src = viewRef.current.source;
      setBusy(true);
      try {
        // Arguments given now replace the ones the view was opened with.
        const r = await bridge.callTool(src.tool, { ...src.args, ...args });
        if (r.isError || !r.structured) throw new Error(errorText(r.text));
        setView(r.structured as unknown as AnyView);
        return true;
      } catch (err) {
        say(`Could not load that: ${(err as Error).message}`, "danger");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [bridge, say, setView],
  );

  const updateEvent = useCallback(
    async (event: EventCard, change: EventChange) => {
      const before = viewRef.current;
      setView(patchEvent(before, event.key, (e) => ({ ...e, ...change })));
      const args: Record<string, unknown> = { uid: event.uid, ...(event.occurrence ? { occurrence: event.occurrence } : {}) };
      for (const field of ["title", "start", "end", "location", "description"] as const) {
        if (change[field] !== undefined) args[field] = change[field];
      }
      const answer = await run("nextcloud_update_event", args, before, "Could not change the event");
      // The event as Nextcloud has it now (the length of a moved event, the offset across DST).
      if (answer) setView(patchEvent(viewRef.current, event.key, (e) => ({ ...e, title: answer.title ?? e.title, start: answer.start ?? e.start, end: answer.end ?? e.end, location: answer.location ?? null, description: answer.description ?? null })));
      return answer !== null;
    },
    [run, setView],
  );

  const moveEvent = useCallback(
    async (event: EventCard, start: string, end: string | undefined, message: (moved: EventCard) => string) => {
      const back = { start: event.start, end: event.end };
      if (!(await updateEvent(event, { start, ...(end !== undefined ? { end } : {}) }))) return;
      const moved = findItem(viewRef.current, { kind: "event", id: event.key })?.event;
      if (!moved) return;
      say(message(moved), "normal", () => void updateEvent(moved, back));
    },
    [say, updateEvent],
  );

  const updateReminder = useCallback(
    async (reminder: ReminderCard, change: ReminderChange) => {
      const before = viewRef.current;
      setView(patchReminder(before, reminder.uid, (r) => ({ ...r, ...stripUndefined(change) })));
      const args: Record<string, unknown> = { uid: reminder.uid };
      for (const field of ["title", "due", "location", "description", "priority", "completed"] as const) {
        if (change[field] !== undefined) args[field] = change[field];
      }
      const answer = await run("nextcloud_update_reminder", args, before, "Could not change the reminder");
      if (answer) {
        setView(
          patchReminder(viewRef.current, reminder.uid, (r) => ({
            ...r,
            title: answer.title ?? r.title,
            due: answer.due === undefined ? r.due : answer.due,
            location: answer.location ?? null,
            description: answer.description ?? null,
            priority: answer.priority_value ?? r.priority,
          })),
        );
      }
      return answer !== null;
    },
    [run, setView],
  );

  const setDone = useCallback(
    async (reminder: ReminderCard, done: boolean) => {
      const before = viewRef.current;
      setView(patchReminder(before, reminder.uid, (r) => ({ ...r, completed: done, completedAt: done ? new Date().toISOString() : null })));
      const answer = await run("nextcloud_update_reminder", { uid: reminder.uid, completed: done }, before, "Could not update the reminder");
      if (!answer) return;
      if (answer.completed_at !== undefined) setView(patchReminder(viewRef.current, reminder.uid, (r) => ({ ...r, completedAt: answer.completed_at ?? null })));
      say(done ? `Done: ${reminder.title}` : `Reopened: ${reminder.title}`, "normal", () => {
        // The view as it was, and Nextcloud with it.
        setView(before);
        void bridge.callTool("nextcloud_update_reminder", { uid: reminder.uid, completed: !done });
      });
    },
    [bridge, run, say, setView],
  );

  const ensureLoaded = useCallback(
    async (from: string, to: string) => {
      const v = viewRef.current;
      if (v.view !== "calendar" || (from >= v.from && to <= v.to)) return;
      try {
        const r = await bridge.callTool("nextcloud_ui_events", { from, to, ...(v.calendarId ? { calendar: v.calendarId } : {}) });
        if (r.isError || !r.structured) throw new Error(errorText(r.text));
        const loaded = (r.structured as { events?: EventCard[]; notes?: string[] }).events ?? [];
        const notes = (r.structured as { notes?: string[] }).notes ?? [];
        const current = viewRef.current;
        if (current.view !== "calendar") return;
        // What was loaded for these days gives way to what is there now.
        const stale = new Set(current.events.filter((e) => e.start.slice(0, 10) <= to && e.end.slice(0, 10) >= from).map((e) => e.key));
        setView({
          ...current,
          from: from < current.from ? from : current.from,
          to: to > current.to ? to : current.to,
          events: [...current.events.filter((e) => !stale.has(e.key)), ...loaded].sort((a, b) => a.start.localeCompare(b.start)),
          notes: [...new Set([...current.notes, ...notes])],
        });
      } catch (err) {
        say(`Could not load more of the calendar: ${(err as Error).message}`, "danger");
      }
    },
    [bridge, say, setView],
  );

  const store = useMemo<Store>(
    () => ({
      view,
      host: props.host,
      selected,
      highlight,
      query,
      busy,
      toast,
      grouping,
      focus,
      select: (ref) => {
        setSelected(ref);
        const item = ref ? findItem(viewRef.current, ref) : undefined;
        if (item) void bridge.updateContext(`The user is looking at ${describe(item)} in the Nextcloud view.`);
      },
      setHighlight: (keys) => setHighlightState(new Set(keys)),
      setQuery,
      setGrouping,
      setFocus,
      refresh,
      navigate,
      updateEvent,
      moveEvent,
      updateReminder,
      setDone,
      ensureLoaded,
      ask: (text) => bridge.sendMessage(text),
      open: (url) => bridge.openLink(url),
      fullscreen: (on) => bridge.setDisplayMode(on ? "fullscreen" : "inline"),
      dismissToast: () => setToast(null),
    }),
    [view, props.host, selected, highlight, query, grouping, focus, busy, toast, bridge, refresh, navigate, updateEvent, moveEvent, updateReminder, setDone, ensureLoaded],
  );
  return <Ctx.Provider value={store}>{props.children}</Ctx.Provider>;
}

/** The JSON the tools answer with, when it is one; {} otherwise. */
function readAnswer(text: string): Answer {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Answer) : {};
  } catch {
    return {};
  }
}

function stripUndefined<T extends object>(change: T): Partial<T> {
  return Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function errorText(text: string): string {
  try {
    const parsed = JSON.parse(text);
    return [parsed.error, ...(parsed.next ?? [])].filter(Boolean).join(" ");
  } catch {
    return text || "unknown error";
  }
}
