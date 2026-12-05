/**
 * Which part of the view is on screen. Inline, the host sizes the iframe to the full content
 * height and scrolls the chat, so position: fixed means "bottom of the whole view", often far
 * off screen. An IntersectionObserver inside the iframe still measures against the top-level
 * viewport, which tells us the visible slice.
 */
import { useEffect, useState } from "react";

export interface VisibleRect {
  top: number;
  bottom: number;
}

const THRESHOLDS = Array.from({ length: 101 }, (_, i) => i / 100);

export function useVisibleRect(): VisibleRect {
  const [rect, setRect] = useState<VisibleRect>(() => ({ top: 0, bottom: window.innerHeight }));
  useEffect(() => {
    const target = document.documentElement;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        const r = entry.intersectionRect;
        const offset = entry.boundingClientRect.top;
        // Document coordinates of the visible slice.
        if (r.height > 0) setRect({ top: r.top - offset, bottom: r.bottom - offset });
      },
      { threshold: THRESHOLDS },
    );
    io.observe(target);
    const onResize = () => io.takeRecords();
    window.addEventListener("resize", onResize);
    return () => {
      io.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, []);
  return rect;
}
