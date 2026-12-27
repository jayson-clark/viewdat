import type { Node as RNode } from "@viewdat/protocol";
import { own } from "@viewdat/catalog/internal";
import type { PreviousTree, ViewStore } from "@viewdat/client/internal";

const instanceKeys = new WeakMap<object, number>();
let nextInstanceKey = 1;

/** The React key of a node's component: another one after a `replace`, so the component remounts. */
export function instanceKey(store: ViewStore, node: RNode): number | undefined {
  const inst = store.instanceOfNode(node);
  if (!inst) return undefined;
  let k = instanceKeys.get(inst);
  if (k === undefined) instanceKeys.set(inst, (k = nextInstanceKey++));
  return k;
}

/**
 * Gives the nodes of a newer tree of the same view the instance keys of the older tree's nodes where the two agree,
 * so the components the old tree rendered are kept, with their scroll positions and other local state, instead of
 * remounting. A node is paired with the old node of the same id, or, for a node without one, with the old id-less
 * sibling at the same position under a paired parent; in both cases only when the types match. Nothing else is
 * compared: what changed is rendered as a change.
 */
function pairTrees(prev: PreviousTree, b: RNode, newInstance: (n: RNode) => object | undefined): void {
  const a = prev.root;
  const byId = new Map<string, RNode>();
  const collect = (n: RNode) => {
    if (n.id !== undefined) byId.set(n.id, n);
    n.children?.forEach(collect);
    for (const k in n.slots) n.slots[k]!.forEach(collect);
    if (n.fallback) collect(n.fallback);
  };
  collect(a);
  const pair = (old: RNode | undefined, next: RNode) => {
    const matched = old !== undefined && old.type === next.type ? old : undefined;
    if (matched) {
      const x = prev.instanceOf(matched);
      const y = newInstance(next);
      const k = x && instanceKeys.get(x);
      if (k !== undefined && y) instanceKeys.set(y, k);
    }
    list(matched?.children, next.children);
    for (const k in next.slots) list(own(matched?.slots, k), next.slots[k]);
    if (next.fallback) pair(matched?.fallback, next.fallback);
  };
  const list = (old: RNode[] | undefined, next: RNode[] | undefined) => {
    if (!next) return;
    const anonymous = old?.filter((n) => n.id === undefined) ?? [];
    let position = 0;
    for (const n of next) pair(n.id !== undefined ? byId.get(n.id) : anonymous[position++], n);
  };
  pair(a.id === b.id ? a : undefined, b);
}

/** Pairs the tree a store replaced (a refresh, a revalidated copy, hydration's) with its new one, before that renders. */
export function carryPrevious(store: ViewStore, root: RNode | undefined): void {
  const prev = store.takePrevious();
  if (prev && root) pairTrees(prev, root, (n) => store.instanceOfNode(n));
}
