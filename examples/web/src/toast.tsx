import { useSyncExternalStore } from "react";

type Toast = { id: number; text: string; tone?: string };

const DURATION_MS = 2500;

/**
 * A tiny toast store. Timers belong to the store and are cleared when a toast
 * expires or the last host unmounts, so nothing fires after the app is gone.
 */
let toasts: readonly Toast[] = [];
let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
const set = (next: readonly Toast[]) => {
  toasts = next;
  for (const l of [...listeners]) l();
};
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      toasts = [];
    }
  };
};
const getSnapshot = () => toasts;

/** Imperative toast API used by the `toast.show` app action. A no-op while no `ToastHost` is mounted. */
export function toast(text: string, tone?: string): void {
  if (listeners.size === 0) return;
  const id = nextId++;
  set([...toasts, { id, text, tone }]);
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      set(toasts.filter((t) => t.id !== id));
    }, DURATION_MS),
  );
}

export function ToastHost() {
  const list = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast tone-${t.tone ?? "neutral"}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}
