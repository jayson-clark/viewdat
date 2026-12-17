/** When `hydrateOn` loads the client. */
export type HydrateTrigger = "interaction" | "idle" | "visible";

const INTERACTIONS = ["pointerdown", "keydown", "focusin", "touchstart"] as const;

/**
 * Loads the client late, for a server-rendered page that works without it until someone uses it: `load` (typically
 * `() => import("./client.js")`, the module that hydrates) runs once, on the first interaction inside `root`, when
 * the browser is idle, or when `root` scrolls into view. Interaction doesn't replay: the tap that triggers loading
 * isn't seen by the client. Links (`<a href>`) and text typed before hydration (`useHydratedInput`) still work.
 * Returns a function that cancels the wait.
 */
export function hydrateOn(trigger: HydrateTrigger, load: () => unknown, root: Element = document.documentElement): () => void {
  let done = false;
  const stops: (() => void)[] = [];
  const stop = () => {
    done = true;
    for (const s of stops) s();
  };
  const go = () => {
    if (done) return;
    stop();
    void load();
  };
  if (trigger === "interaction") {
    for (const t of INTERACTIONS) {
      root.addEventListener(t, go, { capture: true, passive: true });
      stops.push(() => root.removeEventListener(t, go, { capture: true }));
    }
  } else if (trigger === "idle") {
    const w = globalThis as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (h: number) => void };
    if (w.requestIdleCallback) {
      const h = w.requestIdleCallback(go, { timeout: 2000 });
      stops.push(() => w.cancelIdleCallback?.(h));
    } else {
      const h = setTimeout(go, 200);
      stops.push(() => clearTimeout(h));
    }
  } else if (typeof IntersectionObserver === "function") {
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && go());
    io.observe(root);
    stops.push(() => io.disconnect());
  } else go(); // no way to tell when it is seen: load now

  return stop;
}
