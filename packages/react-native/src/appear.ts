import { createContext, createElement, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { Dimensions } from "react-native";
import { appearTransition, isInViewport, type Rect } from "@viewdat/react/internal";

type Measurable = { measureInWindow(cb: (x: number, y: number, width: number, height: number) => void): void };

/** At most one measuring pass per this interval while notifications keep coming (scrolling). */
export const APPEAR_INTERVAL_MS = 100;

const listeners = new Set<() => void>();
let frame: number | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let lastPass = -Infinity;
/** Numbers the passes: a viewport is measured once per pass, however many views inside it measure. */
let passId = 0;

function pass(): void {
  frame = null;
  lastPass = Date.now();
  passId++;
  for (const fn of [...listeners]) fn();
}

/**
 * Tells mounted `useAppear` hooks to re-measure. Throttled: the first call
 * measures on the next frame, then at most once per `APPEAR_INTERVAL_MS`, and
 * a call is always followed by a pass that starts after it (so the final
 * scroll position is measured). Call it from scroll containers' `onScroll`,
 * `onLayout` and `onContentSizeChange`.
 */
export function notifyAppearScroll(): void {
  if (frame !== null || timer !== null || listeners.size === 0) return;
  const wait = lastPass + APPEAR_INTERVAL_MS - Date.now();
  if (wait > 0 && wait <= APPEAR_INTERVAL_MS) {
    timer = setTimeout(() => {
      timer = null;
      frame = requestAnimationFrame(pass);
    }, wait);
  } else {
    frame = requestAnimationFrame(pass);
  }
}

// Window size changes (rotation, split screen) move everything: one listener while any hook is mounted.
let dimensions: { remove(): void } | null = null;
function addListener(fn: () => void): void {
  listeners.add(fn);
  dimensions ??= Dimensions.addEventListener("change", notifyAppearScroll);
}
function removeListener(fn: () => void): void {
  listeners.delete(fn);
  if (listeners.size === 0) {
    dimensions?.remove();
    dimensions = null;
    if (frame !== null) cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
    frame = timer = null;
    lastPass = -Infinity;
  }
}

/** The visible part of two rects (null: unconstrained). An empty overlap has zero size. */
function intersect(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
}

/** A scroll container's frame in the window, intersected with its ancestors'; null when it can't be measured. */
interface Viewport {
  rect(cb: (r: Rect | null) => void): void;
}

const ViewportContext = createContext<Viewport | null>(null);

function viewport(ref: RefObject<unknown>, parent: Viewport | null): Viewport {
  let measured = -1;
  let cached: Rect | null = null;
  let waiting: ((r: Rect | null) => void)[] | null = null;
  return {
    rect(cb) {
      if (measured === passId) {
        if (waiting) waiting.push(cb);
        else cb(cached);
        return;
      }
      measured = passId;
      const queue = (waiting = [cb]);
      const done = (r: Rect | null) => {
        cached = r;
        waiting = null;
        for (const fn of queue) fn(r);
      };
      const own = (r: Rect | null) => (parent ? parent.rect((p) => done(intersect(r, p))) : done(r));
      // A FlatList or SectionList measures through its native scroll view.
      const target = ref.current as (Partial<Measurable> & { getNativeScrollRef?: () => unknown }) | null;
      const view = (typeof target?.measureInWindow === "function" ? target : target?.getNativeScrollRef?.()) as Measurable | null | undefined;
      if (!view || typeof view.measureInWindow !== "function") return own(null);
      view.measureInWindow((x, y, width, height) => own(width > 0 && height > 0 ? { x, y, width, height } : null));
    },
  };
}

/**
 * Makes the view behind `viewRef` (a scroll container: a ScrollView, or a FlatList or SectionList, measured
 * through its native scroll view) the viewport of the `useAppear` hooks inside it:
 * a view is visible when it overlaps the container's frame, not just the window, so content under a
 * header, a tab bar or the system bars doesn't count. Nested viewports intersect (a horizontal carousel
 * in a vertical list). The container is measured once per pass, and still has to call
 * `notifyAppearScroll` from its `onScroll`, `onLayout` and `onContentSizeChange`.
 *
 * ```tsx
 * const ref = useRef<ScrollView>(null);
 * <AppearViewport viewRef={ref}>
 *   <ScrollView ref={ref} onScroll={notifyAppearScroll} scrollEventThrottle={16}>…</ScrollView>
 * </AppearViewport>
 * ```
 */
export function AppearViewport({ viewRef, children }: { viewRef: RefObject<unknown>; children?: ReactNode }): ReactNode {
  const parent = useContext(ViewportContext);
  const value = useMemo(() => viewport(viewRef, parent), [viewRef, parent]);
  return createElement(ViewportContext.Provider, { value }, children);
}

/**
 * The React Native `useAppear`: measures the view in the window and reports
 * transitions in and out of it.
 *
 * Measured: after mount, when the window size changes, and whenever a scroll
 * container calls `notifyAppearScroll` (wire `notifyAppearScroll` to
 * `onScroll`, `onLayout` and `onContentSizeChange`, which also covers content
 * that moves without scrolling), throttled to one pass per
 * `APPEAR_INTERVAL_MS`. A view that is not inside a scroll container and moves
 * on its own needs a `notifyAppearScroll()` call from whatever moved it. The
 * view behind `ref` is read on each pass, so a replaced view is picked up by
 * the next one.
 *
 * Precision: a view is visible when at least one point of it is inside the
 * viewport: the frame of the nearest `AppearViewport` (intersected with the
 * window), or the window without one. That is FlatList's default viewability
 * (`viewAreaCoveragePercentThreshold: 0`). It differs in that (1) a zero-size
 * view (unmeasured, collapsed, `display: "none"`) is never visible, and (2)
 * transitions are seen after FlatList's: one throttled pass per `APPEAR_INTERVAL_MS` plus the asynchronous
 * measurement.
 * Without an `AppearViewport`, a view under a header, tab bar or system bar
 * counts as visible.
 */
export function useNativeAppear(ref: RefObject<unknown>, onAppear?: () => void, onDisappear?: () => void): void {
  const handlers = useRef({ onAppear, onDisappear });
  useLayoutEffect(() => {
    handlers.current = { onAppear, onDisappear };
  });
  const active = onAppear !== undefined || onDisappear !== undefined;
  const visible = useRef(false);
  useEffect(() => {
    if (!active) visible.current = false;
  }, [active]);
  useMeasuredVisibility(ref, active, (now) => {
    visible.current = appearTransition(visible.current, now, handlers.current.onAppear, handlers.current.onDisappear);
  });
}

/**
 * Measures the view behind `ref` against its viewport on the same passes as `useNativeAppear` and calls `report`
 * with the result each time (first with the first measurement), while `active`. With `flat`, a view that is laid out
 * but has no height (or no width) counts when it is inside the viewport: a region that has no content yet.
 */
export function useMeasuredVisibility(ref: RefObject<unknown>, active: boolean, report: (visible: boolean) => void, flat = false): void {
  const latest = useRef(report);
  useLayoutEffect(() => {
    latest.current = report;
  });
  const port = useContext(ViewportContext);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const run = () => {
      const view = ref.current as Measurable | null;
      const out = (now: boolean) => latest.current(now);
      if (!view || typeof view.measureInWindow !== "function") return out(false);
      view.measureInWindow((x, y, width, height) => {
        if (!alive || ref.current !== view) return; // a newer view is measured separately
        if (!(flat ? width > 0 || height > 0 : width > 0 && height > 0)) return out(false);
        const check = (r: Rect | null) => {
          if (!alive || ref.current !== view) return;
          const win = Dimensions.get("window");
          const vp = intersect(r, { x: 0, y: 0, width: win.width, height: win.height })!;
          out(vp.width > 0 && vp.height > 0 && isInViewport({ x, y, width, height }, vp));
        };
        if (port) port.rect(check);
        else check(null);
      });
    };
    const first = requestAnimationFrame(run);
    addListener(run);
    return () => {
      alive = false;
      cancelAnimationFrame(first);
      removeListener(run);
    };
  }, [ref, active, port, flat]);
}
