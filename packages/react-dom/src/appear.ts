import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { appearTransition } from "@viewdat/react/internal";

/**
 * The web `useAppear`: an IntersectionObserver on `ref.current`. Calls
 * `onAppear` each time the element enters the viewport and `onDisappear` when
 * it leaves. The element is re-checked after every commit, so a component that
 * swaps the element behind `ref` keeps being observed. A no-op where
 * IntersectionObserver is unavailable (SSR, old jsdom).
 */
export function useWebAppear(ref: RefObject<unknown>, onAppear?: () => void, onDisappear?: () => void): void {
  const handlers = useRef({ onAppear, onDisappear });
  useLayoutEffect(() => {
    handlers.current = { onAppear, onDisappear };
  });
  const active = onAppear !== undefined || onDisappear !== undefined;
  const observed = useRef<{ io: IntersectionObserver; el: Element } | null>(null);
  const visible = useRef(false);

  // No dependencies: compares the element after every commit.
  useEffect(() => {
    const el = active ? ((ref.current as Element | null) ?? null) : null;
    const cur = observed.current;
    if (cur?.el === el) return;
    cur?.io.disconnect();
    observed.current = null;
    if (!el) {
      // The element went away (or appear handlers were removed) while visible.
      if (active) visible.current = appearTransition(visible.current, false, handlers.current.onAppear, handlers.current.onDisappear);
      else visible.current = false;
      return;
    }
    if (typeof IntersectionObserver === "undefined") return;
    // A replacement element continues the previous one's state: no disappear/appear blip.
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) visible.current = appearTransition(visible.current, e.isIntersecting, handlers.current.onAppear, handlers.current.onDisappear);
    });
    io.observe(el);
    observed.current = { io, el };
  });
  useEffect(
    () => () => {
      observed.current?.io.disconnect();
      observed.current = null;
    },
    [],
  );
}
