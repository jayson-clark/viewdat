/** Actions in a section's output: which section they belong to (sections §5), and whether one asks to be sealed. */
import type { Action, Op } from "@viewdat/protocol";
import { isNode, type Source, type SourceNode, type SourceOp } from "./types.js";
import { mapChildren, mapSame, walk } from "./walk.js";

// ── Stamping `section` on server actions (sections §5) ──────────────────────

/** Sets `section` on the `server` actions in `n` that have none (sections §5). */
export function stampNode(n: SourceNode, sid: string): SourceNode {
  let out = n;
  if (n.on) {
    let on: Record<string, Action> | undefined;
    for (const e in n.on) {
      const a = n.on[e]!;
      const s = stampAction(a, sid);
      if (s !== a) (on ??= { ...n.on })[e] = s;
    }
    if (on) out = { ...n, on };
  }
  return mapChildren(out, (s) => (isNode(s) ? stampNode(s, sid) : s));
}

function stampAction(a: Action, sid: string): Action {
  switch (a.do) {
    case "server": {
      const onError = (a as { onError?: Action }).onError;
      const e = onError && stampAction(onError, sid);
      const opt = (a as { optimistic?: SourceOp[] }).optimistic;
      const o = opt && mapSame(opt, (x) => stampOp(x, sid));
      const needs = (a as { sectionId?: string }).sectionId === undefined;
      if (!needs && e === onError && o === opt) return a;
      const out = { ...a } as Action & { sectionId?: string; onError?: Action; optimistic?: SourceOp[] };
      if (needs) out.sectionId = sid;
      if (e) out.onError = e;
      if (o) out.optimistic = o;
      return out;
    }
    case "sequence": {
      const list = (a as { actions: Action[] }).actions;
      const s = mapSame(list, (x) => stampAction(x, sid));
      return s === list ? a : ({ ...a, actions: s } as Action);
    }
    case "apply": {
      const list = (a as { ops: Op[] }).ops;
      const s = mapSame(list as SourceOp[], (o) => stampOp(o, sid));
      return s === list ? a : ({ ...a, ops: s } as Action);
    }
    default:
      return a;
  }
}

function stampOp(o: SourceOp, sid: string): SourceOp {
  const stampSrc = (s: Source) => (isNode(s) ? stampNode(s, sid) : s);
  switch (o.op) {
    case "replace": {
      const n = stampSrc(o.node);
      return n === o.node ? o : { ...o, node: n };
    }
    case "root": {
      if (o.node === null) return o;
      const n = stampSrc(o.node);
      return n === o.node ? o : { ...o, node: n };
    }
    case "insert": {
      const n = mapSame(o.nodes, stampSrc);
      return n === o.nodes ? o : { ...o, nodes: n };
    }
    case "update": {
      if (!o.on) return o;
      let on: Record<string, Action | null> | undefined;
      for (const e in o.on) {
        const a = o.on[e];
        if (!a) continue;
        const s = stampAction(a, sid);
        if (s !== a) (on ??= { ...o.on })[e] = s;
      }
      return on ? { ...o, on } : o;
    }
    default:
      return o;
  }
}

// ── Sealed actions in published batches (protocol §7.3.1) ───────────────────

/** Whether `a` is, or holds, a `server` action with `seal: true` (steps, `onError`, and the ops of `apply`). */
function actionSeals(a: Action): boolean {
  switch (a.do) {
    case "server": {
      const { seal, onError, optimistic } = a as { seal?: boolean; onError?: Action; optimistic?: SourceOp[] };
      return !!seal || (onError !== undefined && actionSeals(onError)) || !!optimistic?.some(opHoldsSeal);
    }
    case "sequence":
      return (a as { actions: Action[] }).actions.some(actionSeals);
    case "apply":
      return ((a as { ops: SourceOp[] }).ops as SourceOp[]).some(opHoldsSeal);
    default:
      return false;
  }
}

/** Whether a tree holds a sealing action. A section reference counts for its fallback only, and a defer not at all: what they render is checked when it has. */
export function holdsSeal(s: Source): boolean {
  return walk<SourceNode>(s, (n) => {
    if (n.on) for (const e in n.on) if (actionSeals(n.on[e]!)) return true;
    return false;
  });
}

/** Whether an op holds a sealing action. */
export function opHoldsSeal(o: SourceOp): boolean {
  switch (o.op) {
    case "replace":
      return holdsSeal(o.node);
    case "root":
      return o.node !== null && holdsSeal(o.node);
    case "insert":
      return o.nodes.some(holdsSeal);
    case "update":
      if (o.on) for (const e in o.on) if (o.on[e] && actionSeals(o.on[e]!)) return true;
      return false;
    case "run":
      return actionSeals(o.action);
    default:
      return false;
  }
}
