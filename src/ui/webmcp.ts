/**
 * Tools the open view offers to the model (MCP Apps "app tools"). ext-apps 2.1 mirrors them into
 * WebMCP (document.modelContext) when the page provides it, so browser agents can drive the view
 * the same way. They act on what the user sees: filter, highlight, select, read the state, move
 * the calendar, regroup the reminders.
 */
import type { App } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type { AnyView, ReminderGrouping } from "../shared/views";
import { allItems, eventRef, findItem, reminderRef } from "./lib/model";
import type { Store } from "./store";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

const eventArg = z.object({
  uid: z.string().describe("The event's uid."),
  occurrence: z.string().optional().describe("For one happening of a repeating event: its recurrence_id."),
});

/** How the model names an item, as the view's text result does. */
const eventKey = (uid: string, occurrence?: string) => (occurrence ? `${uid}|${occurrence}` : uid);

export function registerViewTools(app: App, get: () => { store: Store | null; view: AnyView | null }) {
  app.registerTool(
    "view_filter",
    {
      title: "Filter the open view",
      description: "Show only the events and reminders whose title, place, calendar, list or notes contain the text. Empty text clears the filter.",
      inputSchema: z.object({ text: z.string() }),
    },
    async ({ text: q }) => {
      const { store, view } = get();
      if (!store || !view) return text("The view is not ready yet.");
      store.setQuery(q);
      const needle = q.toLowerCase();
      const n = allItems(view).filter((item) => !needle || [item.title, item.event?.location ?? "", item.event?.calendarTitle ?? item.reminder?.listTitle ?? "", item.event?.description ?? item.reminder?.description ?? ""].some((s) => s.toLowerCase().includes(needle))).length;
      return text(q ? `Filtered to ${n} items matching "${q}".` : "Filter cleared.");
    },
  );

  app.registerTool(
    "view_highlight_items",
    {
      title: "Highlight events or reminders in the open view",
      description: "Visually mark items, e.g. the ones being talked about. Name them as the view's text result does: by uid, and for one happening of a repeating event its occurrence. Empty lists clear the highlights.",
      inputSchema: z.object({ events: z.array(eventArg).optional(), reminders: z.array(z.string()).optional() }),
    },
    async ({ events = [], reminders = [] }) => {
      const { store, view } = get();
      if (!store || !view) return text("The view is not ready yet.");
      store.setHighlight([...events.map((e) => `event:${eventKey(e.uid, e.occurrence)}`), ...reminders.map((uid) => `reminder:${uid}`)]);
      const here = allItems(view);
      const found = events.filter((e) => here.some((i) => i.ref.kind === "event" && i.ref.id === eventKey(e.uid, e.occurrence))).length + reminders.filter((uid) => here.some((i) => i.ref.kind === "reminder" && i.ref.id === uid)).length;
      const total = events.length + reminders.length;
      return text(total === 0 ? "Highlights cleared." : found ? `Highlighted ${found} of ${total} items.` : "None of these items are in the open view.");
    },
  );

  app.registerTool(
    "view_open_item",
    {
      title: "Open an event's or a reminder's details in the view",
      description: "Open the side panel for one item so the user can see and edit it.",
      inputSchema: z.object({ uid: z.string().describe("The item's uid."), occurrence: z.string().optional().describe("For one happening of a repeating event: its recurrence_id.") }),
    },
    async ({ uid, occurrence }) => {
      const { store, view } = get();
      if (!store || !view) return text("The view is not ready yet.");
      const ref = findItem(view, eventRef(eventKey(uid, occurrence)))?.ref ?? findItem(view, reminderRef(uid))?.ref;
      if (!ref) return text(`No event or reminder with the uid "${uid}"${occurrence ? ` at ${occurrence}` : ""} is in the open view.`);
      store.select(ref);
      return text(`Opened "${findItem(view, ref)!.title}".`);
    },
  );

  app.registerTool(
    "view_get_state",
    {
      title: "Read what the user sees",
      description: "Returns the open view, the days it covers, the active filter, the selected and highlighted items.",
      inputSchema: z.object({}),
    },
    async () => {
      const { store, view } = get();
      if (!store || !view) return text("The view is not ready yet.");
      const lines = [`View: ${view.view}, ${allItems(view).length} items loaded.`];
      if (view.view === "calendar") lines.push(`Showing: ${view.mode === "week" ? `the week of ${store.focus ?? view.anchor}` : `the month of ${view.anchor.slice(0, 7)}`}.`);
      if (view.view === "agenda") lines.push(`Showing: ${view.days[0]?.day} to ${view.days.at(-1)?.day}.`);
      if (view.view === "reminders") lines.push(`Grouped by: ${store.grouping}.`);
      lines.push(`Filter: ${store.query || "(none)"}`);
      const item = findItem(view, store.selected);
      lines.push(`Selected: ${item ? `${item.ref.kind} "${item.title}" (uid ${item.ref.kind === "event" ? item.event!.uid : item.ref.id})` : "(none)"}`);
      const marked = allItems(view).filter((i) => store.highlight.has(`${i.ref.kind}:${i.ref.id}`));
      lines.push(`Highlighted: ${marked.length ? marked.map((i) => `"${i.title}"`).join(", ") : "(none)"}`);
      return text(lines.join("\n"));
    },
  );

  app.registerTool(
    "view_navigate",
    {
      title: "Move the calendar",
      description: "In the calendar view: show another week or month, or switch between the week and the month grid.",
      inputSchema: z.object({
        mode: z.enum(["week", "month"]).optional().describe("The week grid or the month grid."),
        date: z.string().optional().describe("A day (YYYY-MM-DD) inside the week or month to show."),
      }),
    },
    async ({ mode, date }) => {
      const { store, view } = get();
      if (!store || view?.view !== "calendar") return text("The calendar is not open.");
      const ok = await store.navigate({ ...(mode ? { mode } : {}), ...(date ? { date } : {}) });
      return text(ok ? `Now showing ${mode ?? view.mode}${date ? ` around ${date}` : ""}.` : "Nextcloud could not load that.");
    },
  );

  app.registerTool(
    "view_group_reminders",
    {
      title: "Group the reminders differently",
      description: "In the reminders view: group by due date, by list or by priority.",
      inputSchema: z.object({ group_by: z.enum(["due", "list", "priority"]) }),
    },
    async ({ group_by }) => {
      const { store, view } = get();
      if (!store || view?.view !== "reminders") return text("The reminders are not open.");
      store.setGrouping(group_by as ReminderGrouping);
      return text(`Grouped by ${group_by}.`);
    },
  );

  app.registerTool(
    "view_refresh",
    {
      title: "Reload the open view",
      description: "Reload the view's data from Nextcloud, e.g. after changing items with other tools.",
      inputSchema: z.object({}),
    },
    async () => {
      const { store } = get();
      if (!store) return text("The view is not ready yet.");
      await store.refresh();
      return text("Reloaded.");
    },
  );
}
