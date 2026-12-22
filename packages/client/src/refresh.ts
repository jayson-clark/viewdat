import type { Node } from "@viewdat/protocol";
import { isPlainRef } from "./values.js";

/** Bindable props per component type (from the catalog). */
type BindableLookup = (type: string) => readonly string[];

/** State keys bound by bindable props anywhere in a tree (protocol §5.1). */
function boundKeys(root: Node | null, bindable: BindableLookup): Set<string> {
  const into = new Set<string>();
  const stack: Node[] = root ? [root] : [];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.props) {
      for (const p of bindable(n.type)) {
        const v = n.props[p];
        if (isPlainRef(v)) into.add(v.$state);
      }
    }
    if (n.children) stack.push(...n.children);
    if (n.slots) for (const k in n.slots) stack.push(...n.slots[k]!);
    if (n.fallback) stack.push(n.fallback);
  }
  return into;
}

/** The state keys bound in both trees, which a recovery carries over (protocol §6.10). An empty tree binds nothing. */
export function boundInBoth(before: Node | null, after: Node | null, bindable: BindableLookup): string[] {
  const kept = boundKeys(after, bindable);
  return [...boundKeys(before, bindable)].filter((k) => kept.has(k));
}
