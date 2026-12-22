import type { Action, Animate, BoolOrRef, Json, Position, Value } from "@viewdat/protocol";

/**
 * Source-side shapes: what builders, JSX, and handlers produce before
 * expansion and encoding. They differ from the wire types in
 * @viewdat/protocol only in allowing section references wherever a node may
 * appear (spec/sections.md §1).
 */

/** `{ section, params?, id?, fallback? }`: a server-only placeholder (sections §1). */
export interface SectionRef {
  section: string;
  params?: Record<string, Json>;
  id?: string;
  /** A wire node used if expansion fails. */
  fallback?: SourceNode;
}

/** A node as built on the server. Children, slots, and fallbacks may be section references. */
export interface SourceNode {
  type: string;
  id?: string;
  props?: Record<string, Value>;
  children?: Source[];
  slots?: Record<string, Source[]>;
  on?: Record<string, Action>;
  visible?: BoolOrRef;
  fallback?: Source;
  /** Written by the SDK on the root of a section's expansion in development and previews (protocol §3.3); dropped from sources. */
  $src?: SourceMap;
}

/** `$src` (protocol §3.3). */
export type SourceMap = { section: string; ref?: string; path: string };

/** A `$src` the SDK made. The encoder writes only these: any other one in a source is stale, and is dropped. */
export class SrcMark implements SourceMap {
  readonly section: string;
  readonly ref?: string;
  readonly path: string;

  constructor(ref: SectionRef, path: string) {
    this.section = ref.section;
    if (ref.id !== undefined) this.ref = ref.id;
    this.path = path;
  }
}

/**
 * A deferred part of a progressive document (streaming §1.3), built with
 * `defer(id, placeholder, render)`. Server-only, like a section reference: the
 * SDK streams the placeholder first and the rendered node later, or awaits it
 * inline where there is nothing to stream into.
 */
export interface DeferRef {
  defer: string;
  /** Shown until the render finishes; carries the `defer` id. */
  placeholder: Source;
  /** Produces the node that replaces the placeholder. `signal` aborts on timeout or when the response is cancelled. */
  render: (opts: { signal: AbortSignal }) => Source | Promise<Source>;
  /** Used if the render throws or times out (it resolves the id). */
  fallback?: Source;
  /** ms; default: the app's `deferTimeout` (30 s). */
  timeout?: number;
}

/** Anything that may stand where a node goes in source output. */
export type Source = SourceNode | SectionRef | DeferRef;

/** What JSX children and slot values accept: nodes, references, arrays, and falsy holes. */
export type Child = Source | null | undefined | boolean | readonly Child[];

/** A document as the server writes it (protocol §2): nodes may be section references or defers, which the SDK expands before sending. */
export interface SourceDocument {
  path?: string;
  /** The id of the view's theme (protocol §15). */
  theme?: string;
  /** `null`: the view is empty (protocol §2.1). */
  root: Source | null;
  state?: Record<string, Value>;
  channels?: string[];
  meta?: Record<string, Json>;
  /** `offline: "first"` also opens the saved copy at once, online too, then revalidates it (protocol §10). */
  options?: { refreshOnFocus?: boolean; offline?: boolean | "first" };
}

// ── Source ops: protocol ops whose nodes may be section references ──────────

export interface SourceReplaceOp {
  op: "replace";
  id: string;
  node: Source;
  animate?: Animate;
  ifExists?: boolean;
}
export interface SourceInsertOp {
  op: "insert";
  parent: string;
  slot?: string;
  at?: Position;
  nodes: Source[];
  animate?: Animate;
}
export interface SourceUpdateOp {
  op: "update";
  id: string;
  props?: Record<string, Value | null>;
  on?: Record<string, Action | null>;
  visible?: BoolOrRef;
  ifExists?: boolean;
}
export interface SourceRemoveOp {
  op: "remove";
  id: string;
  animate?: Animate;
  ifExists?: boolean;
}
export interface SourceMoveOp {
  op: "move";
  id: string;
  parent: string;
  slot?: string;
  at?: Position;
  animate?: Animate;
  ifExists?: boolean;
}
/** Sets the whole tree, or empties the view with `null` (protocol §6.13). */
export interface SourceRootOp {
  op: "root";
  node: Source | null;
  animate?: Animate;
}
export interface SourceSetStateOp {
  op: "setState";
  values: Record<string, Value>;
}
/** An op as the server writes it (protocol §6): nodes may be section references or defers. Build them with `ops`. */
export type SourceOp =
  | SourceReplaceOp
  | SourceInsertOp
  | SourceUpdateOp
  | SourceRemoveOp
  | SourceMoveOp
  | SourceRootOp
  | SourceSetStateOp
  | { op: "meta"; values: Record<string, Json> }
  | { op: "run"; action: Action }
  | { op: "subscribe" | "unsubscribe"; channel: string }
  | { op: "theme"; theme: string | null };

/** The ops a `server` action's `optimistic` preview may hold (protocol §7.3.2): the ones that can be taken back. */
export type OptimisticSourceOp = Extract<SourceOp, { op: "replace" | "update" | "insert" | "remove" | "move" | "root" | "setState" }>;

/**
 * What event handlers return, and what `publish` takes: ops, and actions for the client to run (any but `server`).
 * Falsy entries are dropped, so `[cond && ops.remove(id)]` works.
 */
export type OpList = ReadonlyArray<SourceOp | Action | null | undefined | false>;

/** The ops of a list: falsy entries dropped, and each action wrapped in a `run` op (protocol §6.9). */
export function toOps(list: OpList): SourceOp[] {
  const out: SourceOp[] = [];
  for (const o of list) {
    if (!o) continue;
    if (!("do" in o)) out.push(o);
    else if (o.do === "server") throw new Error(`a server action can't be run by the server (protocol §6.9)`);
    else out.push({ op: "run", action: o });
  }
  return out;
}

export function isDeferRef(v: unknown): v is DeferRef {
  return typeof v === "object" && v !== null && typeof (v as DeferRef).defer === "string" && typeof (v as DeferRef).render === "function" && !("type" in v);
}

/** A built node (has a `type`), as opposed to a section reference or a defer. */
export function isNode(v: unknown): v is SourceNode {
  return typeof v === "object" && v !== null && typeof (v as SourceNode).type === "string";
}

export function isSectionRef(v: unknown): v is SectionRef {
  return typeof v === "object" && v !== null && typeof (v as SectionRef).section === "string" && !("type" in v);
}
