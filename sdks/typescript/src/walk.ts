/**
 * The one tree walk over source (and wire) nodes: children, then slots by name, then the fallback. Everything that
 * visits or rebuilds a tree goes through these, so the traversal order is defined in one place (streaming §1.2).
 */
import { isNode, isSectionRef, type Source, type SourceNode } from "./types.js";

/** The node shape the walk follows: a source `SourceNode` or a wire `Node`. */
interface Walkable {
  type: string;
  id?: string;
  children?: unknown[];
  slots?: Record<string, unknown[]>;
  fallback?: unknown;
}

/**
 * Calls `visit` for `root` and every node under it, in document order (a node, its children, its slots by name, its
 * fallback). A section reference is not visited, but its fallback is; defers are neither visited nor entered.
 * `visit` may return true to stop; `walk` then returns true.
 */
export function walk<N extends Walkable>(root: unknown, visit: (node: N) => boolean | undefined): boolean {
  if (!isNode(root)) return isSectionRef(root) && root.fallback !== undefined && walk<N>(root.fallback, visit);
  const n = root as unknown as N;
  if (visit(n) === true) return true;
  if (n.children) for (const c of n.children) if (walk<N>(c, visit)) return true;
  if (n.slots) for (const k of Object.keys(n.slots).sort()) for (const c of n.slots[k]!) if (walk<N>(c, visit)) return true;
  return n.fallback !== undefined && walk<N>(n.fallback, visit);
}

/** The first node under `root` (itself included) with this id. */
export function findById<N extends Walkable>(root: unknown, id: string): N | undefined {
  let found: N | undefined;
  walk<N>(root, (n) => (n.id === id ? ((found = n), true) : false));
  return found;
}

/** Maps `list` with `f`, returning `list` itself if nothing changed. */
export function mapSame<T>(list: T[], f: (x: T) => T): T[] {
  let out: T[] | undefined;
  for (let i = 0; i < list.length; i++) {
    const x = list[i]!;
    const y = f(x);
    if (y !== x) (out ??= list.slice())[i] = y;
  }
  return out ?? list;
}

/**
 * A copy of `n` whose children, slot entries, and fallback went through `f` (not recursively: `f` recurses if it
 * wants to), or `n` itself when `f` changed none of them. Nothing is mutated.
 */
export function mapChildren(n: SourceNode, f: (s: Source) => Source): SourceNode {
  let out: SourceNode | undefined;
  if (n.children) {
    const c = mapSame(n.children, f);
    if (c !== n.children) (out ??= { ...n }).children = c;
  }
  if (n.slots) {
    for (const k in n.slots) {
      const c = mapSame(n.slots[k]!, f);
      if (c !== n.slots[k]) {
        out ??= { ...n };
        if (out.slots === n.slots) out.slots = { ...n.slots };
        out.slots![k] = c;
      }
    }
  }
  if (n.fallback) {
    const fb = f(n.fallback);
    if (fb !== n.fallback) (out ??= { ...n }).fallback = fb;
  }
  return out ?? n;
}

/**
 * `mapChildren` for an async `f` that may drop an entry (null): entries run concurrently, a dropped child leaves the
 * list, and a dropped fallback is removed.
 */
export async function mapChildrenAsync(n: SourceNode, f: (s: Source) => Promise<Source | null>): Promise<SourceNode> {
  let out: SourceNode | undefined;
  const list = async (l: Source[]) => {
    const r = await Promise.all(l.map(f));
    return r.some((x, i) => x !== l[i]) ? r.filter((x): x is Source => x !== null) : l;
  };
  if (n.children) {
    const c = await list(n.children);
    if (c !== n.children) (out ??= { ...n }).children = c;
  }
  for (const k in n.slots) {
    const c = await list(n.slots[k]!);
    if (c !== n.slots[k]) {
      out ??= { ...n };
      out.slots = { ...out.slots, [k]: c };
    }
  }
  if (n.fallback) {
    const fb = await f(n.fallback);
    if (fb !== n.fallback) {
      out ??= { ...n };
      if (fb) out.fallback = fb;
      else delete out.fallback;
    }
  }
  return out ?? n;
}
