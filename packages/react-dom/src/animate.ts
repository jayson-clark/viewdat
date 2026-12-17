import { flushSync } from "react-dom";
import type { Animator } from "@viewdat/react";
import { createAnimator, type AnimationHint } from "@viewdat/react/internal";

/** Options for `viewTransitions`. */
export interface ViewTransitionsOptions {
  /**
   * The theme's `transition` tokens: transition name to `view-transition-class` (default: the
   * name itself). A class is set on the elements involved in ops with that name.
   */
  transitions?: Readonly<Record<string, string>>;
  /**
   * Finds the element a node renders (for `view-transition-name`/`-class`). Default:
   * `[data-viewdat-id="<id>"]`, which a registry component opts into with `data-viewdat-id={node.id}`.
   * Without a match the page still transitions as a whole.
   */
  find?: (id: string) => Element | null;
}

type Doc = Document & { startViewTransition?: (update: () => void) => ViewTransitionLike; activeViewTransition?: unknown };
interface ViewTransitionLike {
  finished: Promise<unknown>;
}

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

const defaultFind = (id: string): Element | null => document.querySelector(`[data-viewdat-id="${CSS.escape(id)}"]`);

/**
 * Honors `animate` hints with the View Transitions API: the commit of a batch that has them
 * runs inside `document.startViewTransition`, with the target elements named for the transition.
 * Opt-in: `<ViewdatProvider animator={viewTransitions()}>`.
 *
 * Without the API, under `prefers-reduced-motion: reduce`, or while another transition runs,
 * the batch renders immediately and without animation: nothing is queued, and the tree is
 * final as soon as the batch is applied either way. While it runs, `<html>` carries
 * `data-viewdat-transition="<name>"` (the batch's first named transition) for your CSS.
 */
export function viewTransitions(options: ViewTransitionsOptions = {}): Animator {
  const find = options.find ?? defaultFind;
  let running = false;
  return createAnimator((hint: AnimationHint, render) => {
    const doc = document as Doc;
    if (!doc.startViewTransition || running || doc.activeViewTransition || reducedMotion()) return render();
    running = true;
    const root = document.documentElement;
    const name = hint.names[0];
    if (name !== undefined) root.dataset.viewdatTransition = name;

    const marked: HTMLElement[] = [];
    let n = 0;
    const mark = (id: string, anim: true | string, tag: string) => {
      const el = find(id);
      if (!(el instanceof HTMLElement) || el.style.viewTransitionName) return;
      el.style.viewTransitionName = tag;
      if (anim !== true) el.style.setProperty("view-transition-class", options.transitions?.[anim] ?? anim);
      marked.push(el);
    };
    // Old state: what is replaced, removed or moved (named by id, so replace/move morph into the new element).
    const names = new Map<string, string>();
    const tagOf = (id: string) => names.get(id) ?? (names.set(id, `viewdat-${n++}`), names.get(id)!);
    for (const op of hint.ops) if (op.op !== "insert") mark(op.id, op.animate, tagOf(op.id));

    const done = () => {
      for (const el of marked) {
        el.style.viewTransitionName = "";
        el.style.removeProperty("view-transition-class");
      }
      delete root.dataset.viewdatTransition;
      running = false;
    };
    let t: ViewTransitionLike;
    try {
      t = doc.startViewTransition(() => {
        flushSync(render);
        // New state: the same ids again (replace/move) and what was inserted.
        for (const op of hint.ops) {
          if (op.op === "insert") for (const id of op.inserted ?? []) mark(id, op.animate, tagOf(id));
          else if (op.op !== "remove") mark(op.id, op.animate, tagOf(op.id));
        }
      });
    } catch {
      done();
      return render();
    }
    t.finished.then(done, done);
  });
}
