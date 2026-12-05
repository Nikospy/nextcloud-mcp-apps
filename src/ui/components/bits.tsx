/** Small presentational pieces: icons, priority, due date, tags, the done box, empty state, toast. */
import type { ReactNode } from "react";
import { dueInfo } from "../lib/format";
import { useVisibleRect } from "../lib/visible";
import { useStore } from "../store";

const PATHS: Record<string, string> = {
  check: "M3.5 8.5l3 3 6-7",
  refresh: "M13 3v3.5H9.5M3 13V9.5h3.5M12.2 6.5A5 5 0 003.6 5M3.8 9.5a5 5 0 008.6 1.5",
  expand: "M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9",
  collapse: "M13 7H9V3M3 9h4v4M9 7l4.5-4.5M7 9l-4.5 4.5",
  close: "M4 4l8 8M12 4l-8 8",
  external: "M9 2.5h4.5V7M13.5 2.5L7.5 8.5M12 9.5v3a1 1 0 01-1 1H3.5a1 1 0 01-1-1V5a1 1 0 011-1h3",
  repeat: "M11 2.5l2 2-2 2M13 4.5H5.5a3 3 0 00-3 3M5 13.5l-2-2 2-2M3 11.5h7.5a3 3 0 003-3",
  chat: "M2.5 4a1.5 1.5 0 011.5-1.5h8A1.5 1.5 0 0113.5 4v5.5A1.5 1.5 0 0112 11H6.5l-3 2.5V11h0A1 1 0 012.5 10z",
  search: "M7 12A5 5 0 107 2a5 5 0 000 10zM10.5 10.5l3 3",
  plus: "M8 3v10M3 8h10",
  arrowRight: "M3 8h10M9 4l4 4-4 4",
  chevronLeft: "M9.5 3.5L5 8l4.5 4.5",
  chevronRight: "M6.5 3.5L11 8l-4.5 4.5",
  chevronDown: "M3.5 6L8 10.5 12.5 6",
  clock: "M8 14A6 6 0 108 2a6 6 0 000 12zM8 4.5V8l2.5 1.5",
  pin: "M8 14s-4.5-4-4.5-7a4.5 4.5 0 019 0c0 3-4.5 7-4.5 7zM8 9a2 2 0 100-4 2 2 0 000 4z",
  calendar: "M2.5 4h11v9.5h-11zM2.5 7h11M5 2.5V5M11 2.5V5",
  bell: "M8 2.5a4 4 0 00-4 4v3L2.5 12h11L12 9.5v-3a4 4 0 00-4-4zM6.5 14a1.5 1.5 0 003 0",
  edit: "M9.5 3.5l3 3M3 13l.8-3.6 7.2-7.2a1.2 1.2 0 011.7 0l1.1 1.1a1.2 1.2 0 010 1.7L6.6 12.2z",
};

export function Icon({ name, size = 16, label }: { name: keyof typeof PATHS | string; size?: number; label?: string }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden={label ? undefined : true} role={label ? "img" : undefined} aria-label={label}>
      <path d={PATHS[name] ?? ""} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function PriorityName({ value }: { value: number }) {
  return <>{priorityLabel(value)}</>;
}

export function priorityLabel(value: number): string {
  return value <= 0 ? "None" : value < 5 ? "High" : value === 5 ? "Medium" : "Low";
}

/** Priority as bars (none, low, medium, high); always with a text label for assistive technology. */
export function Priority({ value, withText = false }: { value: number; withText?: boolean }) {
  if (!value) return null;
  const label = priorityLabel(value);
  const filled = value < 5 ? 3 : value === 5 ? 2 : 1;
  return (
    <span className="prio" title={`Priority: ${label}`}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <rect key={i} x={2 + i * 4} y={9 - i * 3} width="2.5" height={3 + i * 3} rx="1" fill="currentColor" opacity={i < filled ? 1 : 0.25} />
        ))}
      </svg>
      {withText ? <span>{label}</span> : <span className="sr-only">Priority: {label}</span>}
    </span>
  );
}

/** The due date chip: when it is due, in the tone of how far it lies. */
export function Due({ due, done }: { due: string | null; done: boolean }) {
  const info = dueInfo(due, done);
  if (!info) return null;
  return <span className={`due due-${info.tone}`}>{info.label}</span>;
}

/** The list or calendar an item is in, as a colored dot and its name. */
export function Tag({ title, color, className = "project-tag" }: { title: string; color: string | null; className?: string }) {
  return (
    <span className={className}>
      <span className="dot" style={{ background: color ?? "var(--text-3)" }} aria-hidden="true" />
      {title}
    </span>
  );
}

export function Labels({ labels, max = 3 }: { labels: string[]; max?: number }) {
  if (!labels.length) return null;
  return (
    <span className="labels">
      {labels.slice(0, max).map((l) => (
        <span key={l} className="label">
          {l}
        </span>
      ))}
      {labels.length > max ? <span className="label label-more">+{labels.length - max}</span> : null}
    </span>
  );
}

export function DoneBox({ title, done, onToggle }: { title: string; done: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={`donebox${done ? " is-done" : ""}`} aria-pressed={done} aria-label={done ? `Reopen ${title}` : `Mark ${title} done`} onClick={(e) => {
      e.stopPropagation();
      onToggle();
    }}>
      {done ? <Icon name="check" size={12} /> : null}
    </button>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children ? <p className="empty-text">{children}</p> : null}
      {action}
    </div>
  );
}

export function Notes({ notes }: { notes: string[] }) {
  if (!notes.length) return null;
  return (
    <ul className="notes" aria-label="Notes">
      {notes.map((n) => (
        <li key={n}>{n}</li>
      ))}
    </ul>
  );
}

export function ToastView() {
  const { toast, dismissToast } = useStore();
  const visible = useVisibleRect();
  if (!toast) return null;
  return (
    <div className={`toast toast-${toast.tone}`} role="status" aria-live="polite" style={{ top: Math.max(visible.top + 16, visible.bottom - 64) }}>
      <span>{toast.text}</span>
      {toast.undo ? (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            toast.undo?.();
            dismissToast();
          }}
        >
          Undo
        </button>
      ) : null}
    </div>
  );
}
