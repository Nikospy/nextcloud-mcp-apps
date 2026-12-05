import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { type Bridge, connect, type HostInfo } from "./bridge";
import "./styles/tokens.css";
import "./styles/app.css";

type Phase = { kind: "connecting" } | { kind: "loading"; tool?: string } | { kind: "error"; message: string } | { kind: "cancelled" };

function Root() {
  const [phase, setPhase] = useState<Phase>({ kind: "connecting" });
  const [, setHost] = useState<HostInfo>({ displayMode: "inline", canFullscreen: false, locale: navigator.language || "en-US" });
  const [, setBridge] = useState<Bridge | null>(null);
  const toolRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    connect({
      onInput: (name) => {
        toolRef.current = name ?? toolRef.current;
        setPhase((p) => (p.kind === "loading" || p.kind === "connecting" ? { kind: "loading", tool: toolRef.current } : p));
      },
      onResult: (r) => {
        if (r.isError) {
          setPhase({ kind: "error", message: readError(r.text) });
          return;
        }
        // No view is registered yet: every structured result is one this bundle cannot render.
        const view = r.structured?.view;
        setPhase({ kind: "error", message: `This bundle cannot show the view "${typeof view === "string" ? view : "unknown"}".` });
      },
      onCancelled: () => setPhase((p) => (p.kind === "loading" || p.kind === "connecting" ? { kind: "cancelled" } : p)),
      onHost: (h) => setHost(h),
    })
      .then((b) => {
        setBridge(b);
        setPhase((p) => (p.kind === "connecting" ? { kind: "loading", tool: toolRef.current } : p));
      })
      .catch((err) => setPhase({ kind: "error", message: `Could not connect to the host: ${(err as Error).message}` }));
  }, []);

  return (
    <main className="app app-state" aria-busy={phase.kind === "loading" || phase.kind === "connecting"}>
      {phase.kind === "error" ? (
        <div className="state state-error" role="alert">
          <p className="empty-title">Could not load this view</p>
          <p className="empty-text">{phase.message}</p>
        </div>
      ) : phase.kind === "cancelled" ? (
        <div className="state">
          <p className="empty-text">The request was cancelled.</p>
        </div>
      ) : (
        <div className="state">
          <span className="loader" aria-hidden="true" />
          <p className="empty-text">Loading…</p>
          <div className="skeleton" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
        </div>
      )}
    </main>
  );
}

function readError(text: string): string {
  try {
    const parsed = JSON.parse(text);
    return [parsed.error, ...(parsed.next ?? [])].filter(Boolean).join(" ");
  } catch {
    return text || "The server returned no data.";
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
