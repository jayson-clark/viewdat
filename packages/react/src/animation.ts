import type { Op } from "@viewdat/protocol";
import type { ViewStore } from "@viewdat/client/internal";

/** One op of a committed batch that carried an `animate` hint (protocol §6.1.1). */
export interface AnimatedOp {
  op: "replace" | "insert" | "remove" | "move";
  /** The op's target (for `insert`, the parent). */
  id: string;
  /** `insert`: the ids of the inserted nodes that have one. */
  inserted?: readonly string[];
  animate: true | string;
}

/** What a committed batch asked to animate. */
export interface AnimationHint {
  /** Some op said `animate: true`: the platform's default transition. */
  default: boolean;
  /** Transition names (`animate: "slide"`), in op order, without repeats. */
  names: readonly string[];
  ops: readonly AnimatedOp[];
}

/** The hint of a batch, or null when no op asks to animate. */
export function animationHint(ops: readonly Op[]): AnimationHint | null {
  let list: AnimatedOp[] | null = null;
  let isDefault = false;
  const names: string[] = [];
  for (const op of ops) {
    if (op.op !== "replace" && op.op !== "insert" && op.op !== "remove" && op.op !== "move") continue;
    const a = op.animate;
    if (!a) continue;
    if (a === true) isDefault = true;
    else if (!names.includes(a)) names.push(a);
    const entry: AnimatedOp = { op: op.op, id: op.op === "insert" ? op.parent : op.id, animate: a };
    if (op.op === "insert") entry.inserted = op.nodes.flatMap((n) => (n.id === undefined ? [] : [n.id]));
    (list ??= []).push(entry);
  }
  return list && { default: isDefault, names, ops: list };
}

/**
 * Platform side of animation hints. The renderer passes every store subscription
 * through `gate`, which lets the animator hold back (or just precede) the React
 * update of a batch that has hints. Opt-in: `<ViewdatProvider animator>`.
 */
export interface Animator {
  /** Wraps a store listener: the returned function is what the store calls, and decides when `notify` runs. */
  gate(store: ViewStore, notify: () => void): () => void;
}

/**
 * Builds an `Animator` from `run(hint, render)`, called once per committed batch with
 * hints, before React renders it. `run` must always call `render()` (synchronously, or from a
 * transition's update callback); everything the batch re-renders happens inside it.
 * Commits that arrive before `render()` runs join that same render, so no later op
 * waits for a second transition, and the tree itself is final as soon as it is applied.
 */
export function createAnimator(run: (hint: AnimationHint, render: () => void) => void): Animator {
  let held: Set<() => void> | null = null;
  /** The batch `run` was called for: its remaining notifications (which arrive right after) don't start another. */
  let handled: readonly Op[] | null = null;
  const scanned = new WeakMap<readonly Op[], AnimationHint | null>();
  const flush = (cbs: Set<() => void>) => {
    if (held === cbs) held = null;
    for (const cb of cbs) cb();
  };
  return {
    gate: (store, notify) => () => {
      const ops = store.committingOps();
      // Only a batch's notifications wait (they belong to the render in flight); state writes and
      // other changes go through at once, so a controlled input never lags behind typing.
      if (held && ops) {
        held.add(notify);
        return;
      }
      if (!ops || ops === handled) return notify();
      let hint = scanned.get(ops);
      if (hint === undefined) scanned.set(ops, (hint = animationHint(ops)));
      if (!hint) return notify();
      const cbs = new Set([notify]);
      held = cbs;
      handled = ops;
      queueMicrotask(() => {
        if (handled === ops) handled = null; // the same array may be applied again later
      });
      let done = false;
      const render = () => {
        if (done) return;
        done = true;
        flush(cbs);
      };
      try {
        run(hint, render);
      } catch {
        render(); // an animation failure never loses the update
      }
    },
  };
}
