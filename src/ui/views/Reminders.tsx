/**
 * Reminders grouped by due date (overdue, today, the next 7 days, later, without a date), by
 * list or by priority. The grouping is switched in the view: everything is already loaded.
 */
import { useMemo, useState } from "react";
import type { ReminderCard, ReminderGrouping, RemindersView } from "../../shared/views";
import { Header } from "../components/Header";
import { ReminderRow, reminderMatches } from "../components/Item";
import { Empty, Icon, Notes } from "../components/bits";
import { count, diffDays, today } from "../lib/format";
import { useStore } from "../store";

const GROUPING_NAMES: Record<ReminderGrouping, string> = { due: "due date", list: "list", priority: "priority" };
const GROUPINGS: ReminderGrouping[] = ["due", "list", "priority"];

interface Group {
  key: string;
  title: string;
  tone?: "danger" | "warning";
  color?: string | null;
  items: ReminderCard[];
}

export function groupReminders(items: ReminderCard[], grouping: ReminderGrouping): Group[] {
  if (grouping === "priority") {
    const groups: Group[] = [
      { key: "high", title: "High", items: [] },
      { key: "medium", title: "Medium", items: [] },
      { key: "low", title: "Low", items: [] },
      { key: "none", title: "No priority", items: [] },
    ];
    for (const r of items) groups[r.priority <= 0 ? 3 : r.priority < 5 ? 0 : r.priority === 5 ? 1 : 2]!.items.push(r);
    return groups.filter((g) => g.items.length);
  }
  if (grouping === "list") {
    const byList = new Map<string, Group>();
    for (const r of items) {
      const group = byList.get(r.listId) ?? { key: r.listId, title: r.listTitle, color: r.listColor, items: [] };
      group.items.push(r);
      byList.set(r.listId, group);
    }
    return [...byList.values()].sort((a, b) => a.title.localeCompare(b.title));
  }
  // By due date; what is done comes last, however it is sorted.
  const t = today();
  const groups: Group[] = [
    { key: "overdue", title: "Overdue", tone: "danger", items: [] },
    { key: "today", title: "Today", tone: "warning", items: [] },
    { key: "week", title: "Next 7 days", items: [] },
    { key: "later", title: "Later", items: [] },
    { key: "none", title: "Without a date", items: [] },
    { key: "done", title: "Done", items: [] },
  ];
  for (const r of items) {
    if (r.completed) groups[5]!.items.push(r);
    else if (!r.due) groups[4]!.items.push(r);
    else {
      // The time is written in the user's zone: its text names the day.
      const diff = diffDays(t, r.due.slice(0, 10));
      groups[diff < 0 ? 0 : diff === 0 ? 1 : diff <= 7 ? 2 : 3]!.items.push(r);
    }
  }
  return groups.filter((g) => g.items.length);
}

export function Reminders({ view }: { view: RemindersView }) {
  const { query, grouping, setGrouping } = useStore();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set(["done"]));
  const toggle = (key: string) =>
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const visible = useMemo(() => view.reminders.filter((r) => reminderMatches(query, r)), [view.reminders, query]);
  const groups = useMemo(() => groupReminders(visible, grouping), [visible, grouping]);
  const open = view.reminders.filter((r) => !r.completed).length;
  const hasLists = view.lists.length > 0;

  return (
    <>
      <Header
        title="Reminders"
        context={
          typeof view.source.args.list === "string"
            ? `${view.lists.find((l) => l.id === view.source.args.list)?.title ?? "This list"} · ${count(view.reminders.length, "reminder", "reminders")}`
            : `${count(open, "open reminder", "open reminders")} · ${count(view.reminders.length - open, "done", "done")}`
        }
      >
        <div className="seg" role="group" aria-label="Group by">
          {GROUPINGS.map((g) => (
            <button key={g} type="button" aria-pressed={grouping === g} onClick={() => setGrouping(g)}>
              {g === "due" ? "Due" : g === "list" ? "List" : "Priority"}
            </button>
          ))}
        </div>
      </Header>

      {view.reminders.length === 0 ? (
        <Empty title={hasLists ? "Nothing to do here" : "No reminder list yet"}>
          {hasLists
            ? view.source.args.search
              ? `No reminder matches "${view.source.args.search}". Clear the search, or ask in chat to add one.`
              : "This list is empty. Ask in chat to add a reminder, and tick it off here once it is done."
            : "This account has no list for reminders yet. Ask in chat to create one, and reminders will show up here."}
        </Empty>
      ) : groups.length === 0 ? (
        <p className="hint">No reminder matches the filter.</p>
      ) : (
        <div className="groups">
          {groups.map((g) => {
            const isOpen = !collapsed.has(g.key);
            return (
              <section key={g.key} className={`group${g.tone ? ` group-${g.tone}` : ""}`} aria-label={g.title}>
                <h2 className="group-head">
                  <button type="button" className="group-toggle" aria-expanded={isOpen} onClick={() => toggle(g.key)}>
                    <span className={`chev${isOpen ? " is-open" : ""}`} aria-hidden="true">
                      <Icon name="chevronRight" size={12} />
                    </span>
                    {g.color !== undefined ? <span className="dot" style={{ background: g.color ?? "var(--text-3)" }} aria-hidden="true" /> : null}
                    <span className="group-title">{g.title}</span>
                    <span className="col-count">{g.items.length}</span>
                  </button>
                </h2>
                {isOpen ? (
                  <ul className="rows">
                    {g.items.map((r) => (
                      <ReminderRow key={r.uid} reminder={r} showList={grouping !== "list"} />
                    ))}
                  </ul>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
      {view.truncated ? <p className="notes">Showing the first 500 reminders. Narrow the search to see the rest.</p> : null}
      <Notes notes={view.notes} />
    </>
  );
}
