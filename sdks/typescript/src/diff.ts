import type { Action } from "@viewdat/protocol";
import { Encoder } from "./encode.js";
import { isNode } from "./types.js";
import type { Source, SourceInsertOp, SourceOp, SourceUpdateOp, SourceNode } from "./types.js";

// ── Equality: canonical-encoding equality (protocol §1) without encoding ─────

/** Plain JSON values, `undefined` members counting as absent. */
function valueEq(x: unknown, y: unknown): boolean {
  if (x === y) return true;
  if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) return false;
  if (Array.isArray(x)) {
    if (!Array.isArray(y) || x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!valueEq(x[i], y[i])) return false;
    return true;
  }
  if (Array.isArray(y)) return false;
  const p = x as Record<string, unknown>;
  const q = y as Record<string, unknown>;
  let n = 0;
  for (const k in p) {
    const v = p[k];
    if (v === undefined) continue;
    n++;
    if (!valueEq(v, q[k])) return false;
  }
  for (const k in q) if (q[k] !== undefined) n--;
  return n === 0;
}

/** One encoder for comparing actions: no catalog, and `seal: true` keeps its plain args (a preview). */
const actions = new Encoder({ mode: "production", sealing: { mode: "preview" }, logger: { warn() {}, error() {} } });

/**
 * Actions compare by their canonical encoding (spelled-out defaults, nested `sequence` steps and `apply` ops
 * included), as in every SDK. One that can't be encoded (an unexpanded section in its ops) compares strictly.
 */
function actionEq(x: Action, y: Action): boolean {
  if (x === y) return true;
  if (x.do !== y.do) return false;
  try {
    return valueEq(actions.action(x), actions.action(y));
  } catch {
    return valueEq(x, y);
  }
}

/** `props` or `on`: the members that are present (`undefined`, and for `on` any falsy value, is absent) and equal. */
function mapEq<T>(p: Record<string, T> | undefined, q: Record<string, T> | undefined, eq: (x: T, y: T) => boolean, on: boolean): boolean {
  let n = 0;
  if (p) {
    for (const k in p) {
      const v = p[k] as T;
      if (on ? !v : v === undefined) continue;
      n++;
      const w = q?.[k] as T;
      if (on ? !w || !eq(v, w) : !eq(v, w)) return false;
    }
  }
  if (q) for (const k in q) if (on ? q[k] : q[k] !== undefined) n--;
  return n === 0;
}

function listEq(x: readonly Source[] | undefined, y: readonly Source[] | undefined): boolean {
  const n = x?.length ?? 0;
  if (n !== (y?.length ?? 0)) return false;
  for (let i = 0; i < n; i++) if (!nodeEq(x![i]!, y![i]!)) return false;
  return true;
}

function fallbackEq(x: Source | undefined, y: Source | undefined): boolean {
  return x === undefined || y === undefined ? x === y : nodeEq(x, y);
}

/** Deep equality of two sources. Section references (and anything else that isn't a node) are opaque values. */
function nodeEq(x: Source, y: Source): boolean {
  if (x === y) return true;
  if (!isNode(x) || !isNode(y)) return valueEq(x, y);
  if (x.type !== y.type || x.id !== y.id || !valueEq(x.visible ?? true, y.visible ?? true)) return false;
  if (!mapEq(x.props, y.props, valueEq, false) || !mapEq(x.on, y.on, actionEq, true) || !listEq(x.children, y.children) || !fallbackEq(x.fallback, y.fallback))
    return false;
  const xs = x.slots;
  const ys = y.slots;
  if (xs) for (const k in xs) if (!listEq(xs[k], ys?.[k])) return false;
  if (ys) for (const k in ys) if (!xs?.[k]?.length && ys[k]?.length) return false;
  return true;
}

// ── Stable ids (diff §2) ────────────────────────────────────────────────────

const idOf = (s: Source): string | undefined => (s as { id?: string }).id;

/** Where an id'd node sits: its nearest ancestor with an id, and the slot it is under there. */
interface Place {
  parent: string;
  slot: string;
}

/** Calls `fn(child, slot)` for every child, slot node, and fallback of `n` (a fallback's slot is "fallback"). */
function eachChild(n: Source, fn: (c: Source, slot: string) => boolean): boolean {
  const { fallback } = n as { fallback?: Source };
  if (fallback && fn(fallback, "fallback")) return true;
  if (!isNode(n)) return false;
  if (n.children) for (const c of n.children) if (fn(c, "children")) return true;
  if (n.slots) for (const s in n.slots) for (const c of n.slots[s] ?? []) if (fn(c, s)) return true;
  return false;
}

/** The place of every id'd node below `n` (whose own id is `parent`; `slot` is the branch an id-less `n` is in). */
function places(n: Source, parent: string, slot: string | null, into: Map<string, Place>): void {
  eachChild(n, (c, s) => {
    const at = slot ?? s;
    const id = idOf(c);
    if (id !== undefined) {
      into.set(id, { parent, slot: at });
      places(c, id, null, into);
    } else places(c, parent, at, into);
    return false;
  });
}

/** The ids from the root down to the deepest common ancestor of `ids` (each the id of an id'd node), by `places`. */
function commonChain(ids: Iterable<string>, placed: ReadonlyMap<string, Place>): string[] {
  let chain: string[] | undefined;
  for (const id of ids) {
    const path: string[] = [];
    for (let x: string | undefined = id; x !== undefined; x = placed.get(x)?.parent) path.push(x);
    path.reverse();
    if (!chain) chain = path;
    else {
      let k = 0;
      while (k < chain.length && k < path.length && chain[k] === path[k]) k++;
      chain.length = k;
    }
  }
  return chain ?? [];
}

/**
 * The node to replace whole (diff §2), or undefined when every id keeps its place: the deepest id on both the
 * `before` chain to the common ancestor of the moved ids' old parents and the `after` chain to their new ones.
 */
function replaced(root: string, before: Source, after: Source): string | undefined {
  const b = new Map<string, Place>();
  const a = new Map<string, Place>();
  places(before, root, null, b);
  places(after, root, null, a);
  const olds: string[] = [];
  const news: string[] = [];
  for (const [id, p] of a) {
    const q = b.get(id);
    if (q && (q.parent !== p.parent || q.slot !== p.slot)) {
      olds.push(q.parent);
      news.push(p.parent);
    }
  }
  if (!olds.length) return undefined;
  const inAfter = new Set(commonChain(news, a));
  const chain = commonChain(olds, b);
  for (let k = chain.length - 1; k >= 0; k--) if (inAfter.has(chain[k]!)) return chain[k];
  return root;
}

// ── Keyed lists (diff §4) ───────────────────────────────────────────────────

/** Every node of `list` has an id. */
function keyed(list: readonly Source[]): boolean {
  for (let i = 0; i < list.length; i++) if (idOf(list[i]!) === undefined) return false;
  return true;
}

function sameIds(b: readonly Source[], a: readonly Source[]): boolean {
  if (b.length !== a.length) return false;
  for (let i = 0; i < b.length; i++) if (idOf(b[i]!) !== idOf(a[i]!)) return false;
  return true;
}

function diffList(parent: string, slot: string, B: readonly Source[], A: readonly Source[], bById: Map<string, Source>, out: SourceOp[]): void {
  const inA = new Set<string>();
  for (const n of A) inA.add(idOf(n)!);
  // Removals, and R: B without them, as id -> index.
  const R = new Map<string, number>();
  for (const n of B) {
    const id = idOf(n)!;
    if (inA.has(id)) R.set(id, R.size);
    else out.push({ op: "remove", id });
  }
  // K: the nodes of A that are in R (as their indexes in A), and their positions in R.
  const k = new Int32Array(A.length);
  const pos = new Int32Array(A.length);
  let m = 0;
  for (let i = 0; i < A.length; i++) {
    const p = R.get(idOf(A[i]!)!);
    if (p !== undefined) {
      k[m] = i;
      pos[m++] = p;
    }
  }
  // L: the longest strictly increasing run of pos, by the procedure of diff §4. `stable[i]`: A[i] stays.
  const tails = new Int32Array(m);
  const prev = new Int32Array(m);
  let len = 0;
  for (let i = 0; i < m; i++) {
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pos[tails[mid]!]! >= pos[i]!) hi = mid;
      else lo = mid + 1;
    }
    prev[i] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = i;
    if (lo === len) len++;
  }
  const stable = new Uint8Array(A.length);
  for (let i = len > 0 ? tails[len - 1]! : -1; i >= 0; i = prev[i]!) stable[k[i]!] = 1;
  // Placement.
  const at = (i: number) => (i === 0 ? "start" : { after: idOf(A[i - 1]!)! });
  const slotField = slot === "children" ? {} : { slot };
  let run: SourceInsertOp | undefined;
  for (let i = 0; i < A.length; i++) {
    const id = idOf(A[i]!)!;
    if (!R.has(id)) {
      if (run) run.nodes.push(A[i]!);
      else out.push((run = { op: "insert", parent, ...slotField, at: at(i), nodes: [A[i]!] }));
      continue;
    }
    run = undefined;
    if (!stable[i]) out.push({ op: "move", id, parent, ...slotField, at: at(i) });
  }
  for (const n of B) bById.set(idOf(n)!, n);
}

// ── Visiting (diff §3) ──────────────────────────────────────────────────────

/** `[slot, B, A]` per child list, in the order of diff §3 step 2. */
type Lists = [string, readonly Source[], readonly Source[]][];

function lists(b: SourceNode, a: SourceNode): Lists {
  const out: Lists = [["children", b.children ?? [], a.children ?? []]];
  const names: string[] = [];
  for (const s in b.slots) if (b.slots[s]?.length) names.push(s);
  for (const s in a.slots) if (a.slots[s]?.length && !b.slots?.[s]?.length) names.push(s);
  if (names.length > 1) names.sort();
  for (const s of names) out.push([s, b.slots?.[s] ?? [], a.slots?.[s] ?? []]);
  return out;
}

/** The `props` or `on` members to set in an update: `a`'s where they differ from `b`'s, `null` for the ones `a` lacks. Keys sorted. */
function changes<T>(
  b: Record<string, T> | undefined,
  a: Record<string, T> | undefined,
  eq: (x: T, y: T) => boolean,
  on: boolean,
): Record<string, T | null> | undefined {
  const has = (m: Record<string, T> | undefined, k: string) => (on ? !!m?.[k] : m?.[k] !== undefined);
  const keys: string[] = [];
  for (const k in a) if (has(a, k)) keys.push(k);
  for (const k in b) if (has(b, k) && !has(a, k)) keys.push(k);
  if (keys.length > 1) keys.sort();
  let out: Record<string, T | null> | undefined;
  for (const k of keys) {
    if (!has(a, k)) (out ??= {})[k] = null;
    else if (!has(b, k) || !eq(b![k] as T, a![k] as T)) (out ??= {})[k] = a![k] as T;
  }
  return out;
}

function visit(b: Source, a: Source, out: SourceOp[], whole: string | undefined): void {
  if (whole !== undefined && idOf(b) === whole) {
    out.push({ op: "replace", id: whole, node: a });
    return;
  }
  if (!isNode(b) || !isNode(a) || b.type !== a.type || !fallbackEq(b.fallback, a.fallback)) {
    if (!nodeEq(b, a)) out.push({ op: "replace", id: idOf(b)!, node: a });
    return;
  }
  const all = lists(b, a);
  const bById: (Map<string, Source> | undefined)[] = [];
  const keyedList: boolean[] = [];
  for (let i = 0; i < all.length; i++) {
    const [, B, A] = all[i]!;
    if (keyed(B) && keyed(A)) keyedList[i] = true;
    else if (!listEq(B, A)) {
      out.push({ op: "replace", id: b.id!, node: a });
      return;
    }
  }
  const update: SourceUpdateOp = { op: "update", id: b.id! };
  const props = changes(b.props, a.props, valueEq, false);
  const on = changes(b.on, a.on, actionEq, true);
  const visible = a.visible ?? true;
  if (props) update.props = props as SourceUpdateOp["props"];
  if (on) update.on = on as SourceUpdateOp["on"];
  if (!valueEq(b.visible ?? true, visible)) update.visible = visible;
  if (props || on || update.visible !== undefined) out.push(update);
  for (let i = 0; i < all.length; i++) {
    if (!keyedList[i]) continue;
    const [slot, B, A] = all[i]!;
    if (sameIds(B, A)) continue;
    diffList(b.id!, slot, B, A, (bById[i] = new Map()), out);
  }
  // Unkeyed lists here are equal, so there is nothing to visit in them.
  for (let i = 0; i < all.length; i++) {
    if (!keyedList[i]) continue;
    const [, B, A] = all[i]!;
    const byId = bById[i];
    for (let j = 0; j < A.length; j++) {
      const before = byId ? byId.get(idOf(A[j]!)!) : B[j];
      if (before) visit(before, A[j]!, out, whole);
    }
  }
}

/**
 * The ops that turn one rendering of a node into another (spec/diff.md): `update`, `insert`, `remove`, and `move` ops
 * where the trees allow it, otherwise a `replace`. `before` must have an `id` and `after` the same one or none. The
 * result shares nodes with `after`, and neither input is changed.
 *
 *   return diff(cart(before), cart(after))
 */
export function diff(before: Source, after: Source): SourceOp[] {
  const id = idOf(before);
  if (id === undefined) throw new Error("diff(before, after): `before` has no id");
  const afterId = idOf(after);
  if (afterId !== undefined && afterId !== id) throw new Error(`diff(before, after): the roots have different ids ("${id}" and "${afterId}")`);
  const out: SourceOp[] = [];
  visit(before, after, out, replaced(id, before, after));
  return out;
}
