import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export const ROW = 24;

/** Renders only the rows in view. Rows have a fixed height; with `follow`, it sticks to the end while you are scrolled to it. */
export function VirtualList<T>({
  items,
  keyOf,
  render,
  follow = false,
}: {
  items: readonly T[];
  keyOf: (t: T) => string | number;
  render: (t: T) => ReactNode;
  follow?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(follow);
  const [view, setView] = useState({ top: 0, h: 400 });

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
    setView((v) => (v.top === el.scrollTop && v.h === el.clientHeight ? v : { top: el.scrollTop, h: el.clientHeight }));
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after every change of the item count
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && follow && stick.current) el.scrollTop = el.scrollHeight;
    measure();
  }, [items.length, follow, measure]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  const start = Math.max(0, Math.floor(view.top / ROW) - 5);
  const end = Math.min(items.length, Math.ceil((view.top + view.h) / ROW) + 5);
  return (
    <div className="vl" ref={ref} onScroll={measure}>
      <div style={{ height: items.length * ROW, position: "relative" }}>
        {items.slice(start, end).map((it, i) => (
          <div key={keyOf(it)} className="vl-row" style={{ top: (start + i) * ROW, height: ROW }}>
            {render(it)}
          </div>
        ))}
      </div>
    </div>
  );
}
