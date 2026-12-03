import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Browser-history integration for presented views (modal/sheet).
 *
 * Presenting pushes a history entry with the same URL, marked in
 * `history.state` (the router's own state is preserved alongside the marker).
 * Browser back dismisses the top presented view; dismissing one in code
 * pops its entry, so history never keeps stale ones. Entries are reconciled in
 * a serial queue.
 *
 * A marked entry reached by forward navigation or left over after a reload
 * does not reopen anything; it is ignored.
 */
const MARK = "__viewdatPresented";

interface Registered {
  dismiss: () => void;
}

let nextId = 1;
const handlers = new Map<number, Registered>();
/** Marked history entries this module pushed and that are still current, bottom first. */
let stack: number[] = [];
/** Presenters released / mounted since the last flush. */
const released = new Set<number>();
const mounted: number[] = [];
let queue: Promise<void> = Promise.resolve();
let scheduled = false;
let expectPop: (() => void) | null = null;
let listening = false;

const hasWindow = () => typeof window !== "undefined" && typeof history !== "undefined";

function enqueue(task: () => void | Promise<void>): Promise<void> {
  queue = queue.then(task, task).catch(() => {});
  return queue;
}

function onPopState(): void {
  if (expectPop) {
    const done = expectPop;
    expectPop = null;
    done();
    return;
  }
  const marker = (history.state as Record<string, unknown> | null)?.[MARK];
  const i = typeof marker === "number" ? stack.indexOf(marker) : -1;
  // Back to entry `i` (or below every presented view): dismiss what is above it.
  const above = stack.slice(i + 1);
  if (!above.length) return; // forward onto a stale marked entry, or an unrelated pop
  stack = stack.slice(0, i + 1);
  handlers.get(above[0]!)?.dismiss();
}

function ensureListener(): void {
  if (listening || !hasWindow()) return;
  listening = true;
  window.addEventListener("popstate", onPopState);
}

function goBack(n: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (expectPop === done) expectPop = null;
      resolve();
    }, 1000);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    expectPop = done;
    history.go(-n);
  });
}

function pushEntry(id: number): void {
  history.pushState({ ...(history.state as object | null), [MARK]: id }, "");
  stack.push(id);
}

async function flush(): Promise<void> {
  scheduled = false;
  const gone = [...released].filter((id) => stack.includes(id));
  const fresh = mounted.splice(0);
  released.clear();
  stack = stack.filter((id) => !gone.includes(id));
  if (gone.length) await goBack(gone.length);
  for (const id of fresh) pushEntry(id);
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => void enqueue(flush));
}

function present(id: number, dismiss: () => void): void {
  handlers.set(id, { dismiss });
  ensureListener();
  if (released.delete(id)) return; // StrictMode re-run: still presented
  mounted.push(id);
  schedule();
}

function release(id: number): void {
  const at = mounted.indexOf(id);
  if (at >= 0) {
    mounted.splice(at, 1);
    handlers.delete(id);
    return;
  }
  handlers.delete(id);
  if (stack.includes(id)) {
    released.add(id);
    schedule();
  }
}

/** True while presented views have (or are about to have) history entries. */
export function hasPresentationHistory(): boolean {
  return hasWindow() && (stack.length > 0 || mounted.length > 0 || released.size > 0);
}

/**
 * Pops every history entry that presented views added, resolving once the
 * browser has settled. Call it before navigating when views are presented
 * (the provider dismisses them), so the new entry lands on the original one.
 */
export function collapsePresentationHistory(): Promise<void> {
  if (!hasPresentationHistory()) return Promise.resolve();
  return enqueue(async () => {
    mounted.length = 0;
    released.clear();
    scheduled = false;
    const n = stack.length;
    stack = [];
    if (n) await goBack(n);
  });
}

/**
 * Ties a presented view to a browser history entry: browser back calls
 * `onDismiss`, and unmounting (dismissed in code) pops the entry. Custom
 * presenters call this once; `DialogPresenter` already does.
 */
export function usePresentationHistory(onDismiss: () => void): void {
  const id = useRef(0);
  const latest = useRef(onDismiss);
  useLayoutEffect(() => {
    latest.current = onDismiss;
  });
  useEffect(() => {
    if (!hasWindow()) return;
    id.current ||= nextId++;
    const mine = id.current;
    present(mine, () => latest.current());
    return () => release(mine);
  }, []);
}

/**
 * Resolves once every queued history change has finished (including the
 * `popstate` a `history.go` waits for). For tests.
 */
export async function whenPresentationHistorySettled(): Promise<void> {
  for (;;) {
    const q = queue;
    await q;
    await Promise.resolve();
    if (q === queue && !scheduled) return;
  }
}

/** Test hook: forget all bookkeeping. */
export function resetPresentationHistory(): void {
  stack = [];
  released.clear();
  mounted.length = 0;
  handlers.clear();
  expectPop = null;
  scheduled = false;
}
