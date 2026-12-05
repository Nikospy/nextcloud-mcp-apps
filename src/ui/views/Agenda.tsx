/**
 * Today and the next days: what is on the calendar in order, the reminders due each day,
 * and what is overdue on top. Events are opened in the side panel; reminders are ticked off.
 */
import type { AgendaView } from "../../shared/views";
import { Header } from "../components/Header";
import { EventRow, ReminderRow, eventMatches, reminderMatches } from "../components/Item";
import { Empty, Notes } from "../components/bits";
import { count, dayNumber, longDay, monthShort, weekdayLong } from "../lib/format";
import { useStore } from "../store";

export function Agenda({ view }: { view: AgendaView }) {
  const { query } = useStore();
  const { counts, days, overdue, undated } = view;
  const today = days[0]?.day ?? view.today;
  const dueToday = days[0]?.reminders.length ?? 0;
  const quiet = counts.events === 0 && counts.reminders === 0 && counts.overdue === 0;

  return (
    <>
      <Header title={longDay(today)} context={`${count(counts.events, "event", "events")} · ${count(counts.reminders, "reminder due", "reminders due")} · ${count(counts.overdue, "overdue", "overdue")}`} />
      <dl className="stats">
        <div className={`stat${counts.overdue ? " stat-danger" : ""}`}>
          <dt>Overdue</dt>
          <dd className="num">{counts.overdue}</dd>
        </div>
        <div className={`stat${dueToday ? " stat-warning" : ""}`}>
          <dt>Due today</dt>
          <dd className="num">{dueToday}</dd>
        </div>
        <div className="stat">
          <dt>Events</dt>
          <dd className="num">{counts.events}</dd>
        </div>
        <div className="stat">
          <dt>Without a date</dt>
          <dd className="num">{undated}</dd>
        </div>
      </dl>

      {quiet ? (
        <Empty title={`Nothing on the calendar ${days.length === 1 ? "today" : `these ${days.length} days`}`}>
          {undated ? `${count(undated, "reminder has", "reminders have")} no date yet. Ask in chat to give ${undated === 1 ? "it" : "them"} one, or to add an event.` : "Ask in chat to add an event or a reminder."}
        </Empty>
      ) : null}

      {overdue.filter((r) => reminderMatches(query, r)).length ? (
        <section className="section" aria-label="Overdue">
          <h2 className="section-title section-title-danger">
            Overdue <span className="col-count">{overdue.length}</span>
          </h2>
          <ul className="rows">
            {overdue.filter((r) => reminderMatches(query, r)).map((r) => (
              <ReminderRow key={r.uid} reminder={r} />
            ))}
          </ul>
        </section>
      ) : null}

      {!quiet ? (
        <div className="agenda">
          {days.map((d) => {
            const events = d.events.filter((e) => eventMatches(query, e));
            const reminders = d.reminders.filter((r) => reminderMatches(query, r));
            const isToday = d.day === view.today;
            return (
              <section key={d.day} className={`agenda-day${isToday ? " is-today" : ""}`} aria-label={longDay(d.day)}>
                <h2 className="agenda-day-title">
                  <span className="agenda-day-num num" aria-hidden="true">
                    {dayNumber(d.day)}
                  </span>
                  <span className="agenda-day-name">{isToday ? "Today" : weekdayLong(d.day)}</span>
                  <span className="agenda-day-month">
                    {monthShort(d.day)} {dayNumber(d.day)}
                    {d.day.slice(0, 4) !== view.today.slice(0, 4) ? ` ${d.day.slice(0, 4)}` : ""}
                  </span>
                  {events.length + reminders.length ? <span className="col-count">{events.length + reminders.length}</span> : null}
                </h2>
                {events.length || reminders.length ? (
                  <>
                    <ul className="rows">
                      {events.map((e) => (
                        <EventRow key={e.key} event={e} />
                      ))}
                    </ul>
                    {reminders.length ? (
                      <ul className={`rows${events.length ? " rows-attached" : ""}`} aria-label="Due this day">
                        {reminders.map((r) => (
                          <ReminderRow key={r.uid} reminder={r} />
                        ))}
                      </ul>
                    ) : null}
                  </>
                ) : (
                  <p className="hint">{query ? "No matches" : "Nothing scheduled"}</p>
                )}
              </section>
            );
          })}
        </div>
      ) : null}

      {undated && !query ? (
        <p className="hint">
          {count(undated, "reminder has", "reminders have")} no date yet, so {undated === 1 ? "it is" : "they are"} not on the agenda. Ask in chat for the list without dates.
        </p>
      ) : null}
      <Notes notes={view.notes} />
    </>
  );
}
