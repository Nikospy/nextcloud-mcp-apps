/** View header: one title, one context line, and the same controls in every view. */
import type { ReactNode } from "react";
import { useStore } from "../store";
import { Icon } from "./bits";

export function Header({ title, context, children }: { title: ReactNode; context?: ReactNode; children?: ReactNode }) {
  const { host, busy, refresh, fullscreen, query, setQuery } = useStore();
  const full = host.displayMode === "fullscreen";
  return (
    <header className="head">
      <div className="head-text">
        <h1 className="head-title">{title}</h1>
        {context ? <p className="head-context">{context}</p> : null}
      </div>
      <div className="head-tools">
        {children}
        <label className="search">
          <Icon name="search" size={14} />
          <span className="sr-only">Filter items</span>
          <input type="search" placeholder="Filter" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button type="button" className="icon-btn" onClick={() => void refresh()} aria-label="Refresh" title="Refresh" disabled={busy}>
          <span className={busy ? "spin" : undefined}>
            <Icon name="refresh" />
          </span>
        </button>
        {host.canFullscreen ? (
          <button
            type="button"
            className="icon-btn"
            onClick={() => void fullscreen(!full)}
            aria-label={full ? "Exit full screen" : "Full screen"}
            title={full ? "Exit full screen" : "Full screen"}
          >
            <Icon name={full ? "collapse" : "expand"} />
          </button>
        ) : null}
      </div>
    </header>
  );
}
