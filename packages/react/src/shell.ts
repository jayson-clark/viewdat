// When a node's snapshot may stay the previous object: ops copy a node's ancestors, which then render the same.
import { useRef } from "react";
import type { Node as RNode } from "@viewdat/protocol";
import { own } from "@viewdat/catalog/internal";
import type { ViewStore } from "@viewdat/client/internal";

const NO_SLOTS: Readonly<Record<string, never>> = Object.freeze({});

/**
 * An id'd child renders itself (by id), so only its id matters here. An
 * id-less child renders from the object its parent passes, so it must render
 * the same: compared recursively (its id'd descendants again by id only).
 */
function sameChild(a: RNode, b: RNode): boolean {
  if (a === b) return true;
  if (a.id !== undefined || b.id !== undefined) return a.id === b.id;
  return sameShell(a, b);
}

function sameList(a: RNode[] | undefined, b: RNode[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameChild(a[i]!, b[i]!)) return false;
  return true;
}

/** True when `b` renders exactly like `a` at this level (children by key). */
function sameShell(a: RNode, b: RNode): boolean {
  if (a.type !== b.type || a.props !== b.props || a.on !== b.on || a.visible !== b.visible) return false;
  if (a.fallback !== b.fallback && !(a.fallback && b.fallback && sameChild(a.fallback, b.fallback))) return false;
  if (!sameList(a.children, b.children)) return false;
  if (a.slots === b.slots) return true;
  const as = a.slots ?? NO_SLOTS;
  const bs = b.slots ?? NO_SLOTS;
  let n = 0;
  for (const k in as) {
    n++;
    if (!sameList(as[k], own(bs, k))) return false;
  }
  for (const _ in bs) n--;
  return n === 0;
}

/**
 * A getSnapshot that returns the previous node while the shell is unchanged (within one store). A `replace` is a
 * change even when the new node looks the same: its component remounts.
 */
export function useShellSnapshot(store: ViewStore, read: () => RNode | undefined): () => RNode | undefined {
  const last = useRef<{ store: ViewStore; node: RNode | undefined; instance: object | undefined }>({ store, node: undefined, instance: undefined });
  return () => {
    const n = read();
    const l = last.current.store === store ? last.current.node : undefined;
    if (n === l) return l;
    const instance = n && store.instanceOfNode(n);
    if (n && l && instance === last.current.instance && sameShell(l, n)) return l;
    last.current = { store, node: n, instance };
    return n;
  };
}
