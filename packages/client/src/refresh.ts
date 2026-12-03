import type { Node, StateRef } from "@viewdat/protocol";

/** Bindable props per component type (from the catalog). */
export type BindableLookup = (type: string) => readonly string[];

function isPlainRef(v: unknown): v is StateRef {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as StateRef).$state === "string" &&
    !("eq" in v) &&
    !("not" in v) &&
    Object.keys(v).length === 1
  );
}

/** State keys bound by bindable props anywhere in a tree (protocol §5.1, §6.10). */
export function boundKeys(root: Node | null, bindable: BindableLookup, into = new Set<string>()): Set<string> {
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

export type RefreshTrigger = { kind: "explicit"; keep?: readonly string[] } | { kind: "recovery" };

/**
 * The state keys a refresh carries over (protocol §6.10): the listed ones for an explicit refresh,
 * the keys bound in both the old and the new tree for a recovery. The caller reads their current
 * values and hands them to `store.reload`; keys the client doesn't hold carry nothing. An empty tree binds nothing.
 */
export function carriedKeys(trigger: RefreshTrigger, oldRoot: Node | null, nextRoot: Node | null, bindable: BindableLookup): Iterable<string> {
  if (trigger.kind === "explicit") return trigger.keep ?? [];
  const after = boundKeys(nextRoot, bindable);
  return [...boundKeys(oldRoot, bindable)].filter((k) => after.has(k));
}
