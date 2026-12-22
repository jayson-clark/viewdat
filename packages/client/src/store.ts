import {
  PROTOCOL_MAJOR,
  isThemeId,
  parseVersion,
  type Action,
  type Document,
  type DocumentOptions,
  type Json,
  type Node,
  type Op,
  type Position,
  type SideEffectOp,
  type Value,
} from "@viewdat/protocol";
import { resolve, setKey, type Env, type StateReader } from "./values.js";

// ── Public types ───────────────────────────────────────────────────────────

export type ApplyErrorCode =
  | "missing_target"
  | "duplicate_id"
  | "invalid_position"
  | "remove_root"
  | "move_into_self"
  | "invalid_op"
  | "unknown_slot"
  | "limit_exceeded";

/** Which limit (protocol §11) a `limit_exceeded` error hit. */
export type LimitName = "payloadBytes" | "nodes" | "depth" | "ops" | "liveTreeNodes";

export interface ApplyError {
  code: ApplyErrorCode;
  /** For `limit_exceeded`: the limit that was hit. */
  limit?: LimitName;
  /** Index of the failing op in the batch, or -1 for batch-level failures. */
  op: number;
  message: string;
}

export interface ApplyStats {
  ops: number;
  skipped: number;
  /** Nodes copied (copy-on-write) by this batch. */
  copied: number;
  durationMs: number;
}

export type ApplyResult = { ok: true; effects: SideEffectOp[]; stats: ApplyStats } | { ok: false; error: ApplyError };

export interface ApplyOptions {
  /**
   * Channel batches: ops whose targets are missing are skipped instead of
   * invalidating the batch (streaming §2.4).
   */
  tolerant?: boolean;
  /** A pending preview whose event settled: removed in the same commit (protocol §7.3.2). */
  settle?: Preview;
}

/**
 * A pending optimistic preview (protocol §7.3.2): ops shown over the confirmed view until
 * its event settles. Its tree ops are replayed over every batch; its state values were resolved once.
 */
export class Preview {
  /** Undo log of the tree ops as last applied. */
  undo: (() => void)[] = [];
  /** The root before the tree ops were applied (null: the view was empty). */
  root: Cell | null = null;
  nodeDelta = 0;
  changed: ReadonlySet<string> = new Set();
  /** Resolved `setState` values (resolved once, when first applied). */
  state: Overlay = new Map();
  /** The cells of the nodes it added when last applied, by their source node. */
  cells = new Map<Node, Cell>();
  constructor(readonly tree: readonly Op[]) {}
}

export type PreviewResult = { ok: true; preview: Preview; effects: SideEffectOp[]; stats: ApplyStats } | { ok: false; error: ApplyError };

/** Payload and tree limits (protocol §11). `ClientOptions.limits` overrides any of them. */
export interface Limits {
  /**
   * Decoded size of one document, batch, event response, NDJSON line, or channel message
   * (`payloadBytes`). Enforced by the HTTP transport and the channel stream. Default 1 MiB.
   */
  payloadBytes: number;
  /** Ops per batch. */
  ops: number;
  /** Nodes per document or per batch payload. */
  nodes: number;
  /** Depth of any node payload. */
  depth: number;
  /** Live tree size that triggers a one-time `tree_large` diagnostic. */
  largeTreeNodes: number;
  /** Live tree size past which a batch is invalid. */
  liveTreeNodes: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  payloadBytes: 1024 * 1024,
  ops: 1000,
  nodes: 10_000,
  depth: 64,
  largeTreeNodes: 10_000,
  liveTreeNodes: 50_000,
});

/** The tree a renderer last showed, before a `reload` or `inherit` (`ViewStore.takePrevious`): its root and its instances. */
export interface PreviousTree {
  readonly root: Node;
  instanceOf(node: Node): object | undefined;
}

/** A problem the client reports instead of throwing (`onDiagnostic`, `client.observe`): a stable `code`, a message, and optional detail. */
export interface Diagnostic {
  code: string;
  message: string;
  detail?: unknown;
}

export interface StoreOptions {
  limits?: Partial<Limits>;
  /** Catalog slot check. When omitted, any slot name is accepted. */
  hasSlot?: (type: string, slot: string) => boolean;
  onDiagnostic?: (d: Diagnostic) => void;
  /**
   * Source mode (protocol §9), for documents an application holds locally
   * (editors). Section references are accepted as indexed leaves: they can be
   * replaced, removed, and moved by id, but nothing can be inserted into them
   * and they can't be updated. Never enable it for documents from a server.
   */
  sourceMode?: boolean;
  /** The client's environment, which `$env` references in a `setState` op read when it is applied (protocol §4.4). Default: no facts known. */
  env?: () => Env;
  /** The catalog's breakpoints, narrowest first (catalog-format §2), which `min` references compare positions in. Default: none. */
  breakpoints?: readonly string[];
}

const NO_BREAKPOINTS: readonly string[] = Object.freeze([]);

export class DocumentError extends Error {
  constructor(
    public readonly code: ApplyErrorCode | "unsupported_version",
    message: string,
    public readonly limit?: LimitName,
  ) {
    super(message);
    this.name = "DocumentError";
  }
}

// ── Internals ──────────────────────────────────────────────────────────────

const FALLBACK = "\u0000fallback";
/** The ops a preview may hold: the ones that can be taken back (protocol §7.3.2). */
const TREE_OPS = new Set<unknown>(["replace", "update", "insert", "remove", "move", "root"]);
const PREVIEW_OPS = new Set<unknown>([...TREE_OPS, "setState"]);
const NO_ENV: Env = {};
const SKIP: unique symbol = Symbol("skip");
const DELETED: unique symbol = Symbol("deleted");
type Overlay = Map<string, Json | typeof DELETED>;

/**
 * A tree position. Cells are stable across copy-on-write: copying a node only
 * rewrites `cell.node`, so children never need their parent pointers updated.
 */
export interface Cell {
  node: Node;
  parent: Cell | null;
  slot: string;
}

class Fail extends Error {
  constructor(
    public readonly code: ApplyErrorCode,
    message: string,
    public readonly limit?: LimitName,
  ) {
    super(message);
  }
}

interface Draft {
  /** null: the view is empty (protocol §2.1). */
  root: Cell | null;
  /** Nodes, arrays, and maps created by this batch: safe to mutate in place. */
  owned: WeakSet<object>;
  undo: (() => void)[];
  changedIds: Set<string>;
  state: Overlay;
  meta: Overlay;
  channels: string[] | null;
  /** The `theme` op's id (the last one wins), or undefined when the batch has none. */
  theme: string | null | undefined;
  /** The preview being applied, or null for a batch. */
  preview: Preview | null;
  /** The cells of the nodes a preview adds, by their source node. */
  cells: Map<Node, Cell>;
  nodeDelta: number;
  /** Nodes created by this batch (payload size). */
  added: number;
  copied: number;
}

type Listener = () => void;

function addListener(map: Map<string, Set<Listener>>, key: string, fn: Listener): () => void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0 && map.get(key) === set) map.delete(key);
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A section reference (`{ section, params?, id?, fallback? }`): server-only, except in source mode. */
export function isSectionRef(v: unknown): boolean {
  return isObj(v) && typeof v.section === "string" && !("type" in v);
}

// ── ViewStore ────────────────────────────────────────────────────────────

/**
 * One view's tree, id index, and state (architecture: "ViewStore").
 *
 * The tree is immutable with structural sharing. `apply` runs a batch against
 * a copy-on-write draft that copies each node at most once, and commits
 * (and notifies) once, or discards everything on the first invalid op.
 */
let nextLineage = 1;

export class ViewStore {
  readonly limits: Limits;
  private readonly opts: StoreOptions;

  private viewdat!: string;
  private path!: string;
  private options: DocumentOptions | undefined;
  private theme: string | undefined;
  /** null: the view is empty (protocol §2.1). */
  private rootCell: Cell | null = null;
  private index = new Map<string, Cell>();
  private cellOf = new WeakMap<Node, Cell>();
  private state = new Map<string, Json>();
  private meta = new Map<string, Json>();
  private subscriptions: string[] = [];
  /** The channels the document itself listed. */
  private listed: ReadonlySet<string> = new Set();
  private nodeCount = 0;
  private reportedLarge = false;
  private version = 0;
  /** The batch being committed, during its notifications only (see `committingOps`). */
  private committing: readonly Op[] | null = null;
  /** Pending optimistic previews, in dispatch order, applied over the confirmed view (§7.3.2). */
  private previews: Preview[] = [];
  /** Confirmed values of the state keys a pending preview holds (`undefined`: no value). */
  private shadow = new Map<string, Json | undefined>();

  private nodeListeners = new Map<string, Set<Listener>>();
  private stateListeners = new Map<string, Set<Listener>>();
  private listeners = new Set<Listener>();
  private themeListeners = new Set<Listener>();
  /** Observation hook (devtools): set only while a client observer is attached, so it costs nothing otherwise. */
  onState: ((keys: readonly string[]) => void) | null = null;

  constructor(doc: Document, opts: StoreOptions = {}) {
    this.opts = opts;
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.load(doc);
  }

  // ── Notifying ──

  /** Calls `fn`; a throwing listener is reported and never keeps the others from running. */
  private call(fn: Listener): void {
    try {
      fn();
    } catch (e) {
      const message = `a store listener threw: ${(e as Error)?.message ?? e}`;
      if (this.opts.onDiagnostic) this.opts.onDiagnostic({ code: "listener_error", message, detail: e });
      else
        queueMicrotask(() => {
          throw e;
        });
    }
  }

  private notify(map: Map<string, Set<Listener>>, key: string): void {
    const set = map.get(key);
    if (set) for (const fn of [...set]) this.call(fn);
  }

  private notifyAll(): void {
    this.callAll(this.listeners);
  }

  private callAll(set: Set<Listener>): void {
    for (const fn of [...set]) this.call(fn);
  }

  // ── Reading ──

  /** Increments on every commit; cheap change detection for snapshots. */
  getVersion(): number {
    return this.version;
  }
  /**
   * The ops of the batch whose commit is notifying listeners right now, else null. Lets a
   * listener see the batch (for animation hints) before React renders it.
   */
  committingOps(): readonly Op[] | null {
    return this.committing;
  }
  /** The tree, or null when the view is empty (protocol §2.1). */
  getRoot(): Node | null {
    return this.rootCell?.node ?? null;
  }
  /** True when the view has no tree (`root: null`, protocol §2.1). */
  isEmpty(): boolean {
    return this.rootCell === null;
  }
  getNode(id: string): Node | undefined {
    return this.index.get(id)?.node;
  }
  has(id: string): boolean {
    return this.index.has(id);
  }
  getPath(): string {
    return this.path;
  }
  getState(key: string): Json | undefined {
    return this.state.get(key);
  }
  readonly readState: StateReader = (key) => this.state.get(key);
  getStateObject(): Record<string, Json> {
    return Object.fromEntries(this.state);
  }
  getMeta(): Record<string, Json> {
    return Object.fromEntries(this.meta);
  }
  getSubscriptions(): readonly string[] {
    return this.subscriptions;
  }
  /** Whether the document itself listed `channel`; if not, a `subscribe` op added it. */
  listsChannel(channel: string): boolean {
    return this.listed.has(channel);
  }
  getOptions(): DocumentOptions | undefined {
    return this.options;
  }
  /** The theme id the document (or a `theme` op) names (protocol §15.1), if any. */
  getTheme(): string | undefined {
    return this.theme;
  }
  /** The client's environment (protocol §4.4): what `$env` references read. */
  getEnv(): Env {
    return this.opts.env?.() ?? NO_ENV;
  }
  /** The catalog's breakpoint order (catalog-format §2): what `min` references compare positions in. */
  getBreakpoints(): readonly string[] {
    return this.opts.breakpoints ?? NO_BREAKPOINTS;
  }
  size(): number {
    return this.nodeCount;
  }
  /** True while an optimistic preview is shown (§7.3.2). */
  hasPreviews(): boolean {
    return this.previews.length > 0;
  }
  /**
   * A stable identity for a node object currently in the tree (including id-less nodes): kept across
   * `update` and `move`, new after `replace` (used for `once`, §7).
   */
  instanceOfNode(node: Node): object | undefined {
    return this.cellOf.get(node);
  }

  private previous: PreviousTree | null = null;

  private treeOf(): PreviousTree | null {
    const root = this.getRoot();
    const cells = this.cellOf;
    return root ? { root, instanceOf: (n) => cells.get(n) } : null;
  }

  /**
   * Stays the same across the stores that replace one another in one view (`inherit`), so a renderer keeps their
   * tree mounted rather than starting over.
   */
  lineage: number = nextLineage++;

  /**
   * Makes this store the next of `from` in one view (a revalidated copy replacing a prefetched or saved one, a client
   * store replacing the one hydration rendered): it takes `from`'s lineage, and `from`'s tree is its previous tree.
   */
  inherit(from: ViewStore): void {
    this.lineage = from.lineage;
    this.previous ??= from.previous ?? from.treeOf();
  }

  /**
   * The tree a renderer last showed before a `reload` or `inherit`, once: a renderer pairs its instances with the
   * new tree's, so what both trees have stays mounted (scroll positions and local state survive a refresh). Null
   * when taken, or when there was none.
   */
  takePrevious(): PreviousTree | null {
    const p = this.previous;
    this.previous = null;
    return p;
  }

  /** A canonical Document snapshot of the current view. */
  toDocument(): Document {
    const doc: Document = { viewdat: this.viewdat, path: this.path, root: this.getRoot() };
    if (this.state.size) doc.state = this.getStateObject();
    if (this.subscriptions.length) doc.channels = [...this.subscriptions];
    if (this.meta.size) doc.meta = this.getMeta();
    if (this.options) doc.options = this.options;
    if (this.theme !== undefined) doc.theme = this.theme;
    return doc;
  }

  // ── Subscribing ──

  /** Fires when the node with `id` is replaced, changed, added, or removed. */
  subscribeNode(id: string, fn: Listener): () => void {
    return addListener(this.nodeListeners, id, fn);
  }
  /** Fires when state `key` changes. */
  subscribeState(key: string, fn: Listener): () => void {
    return addListener(this.stateListeners, key, fn);
  }
  /** Fires once per commit. */
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  /** Fires when the theme id changes: a `theme` op, or a refresh with another document `theme`. */
  subscribeTheme(fn: Listener): () => void {
    this.themeListeners.add(fn);
    return () => this.themeListeners.delete(fn);
  }

  // ── Writing ──

  /**
   * Writes one state key directly: the bindable-prop fast path for keystrokes.
   * `null` deletes. No reference resolution; the value is stored as given.
   */
  writeState(key: string, value: Json): void {
    if (this.shadow.size) this.release(key);
    const prev = this.state.get(key);
    if (value === null) {
      if (prev === undefined) return;
      this.state.delete(key);
    } else {
      if (prev === value) return;
      this.state.set(key, value);
    }
    this.version++;
    this.notify(this.stateListeners, key);
    this.onState?.([key]);
    this.notifyAll();
  }

  /**
   * Writes several already-resolved keys at once (one commit). `null` deletes.
   * Values are stored as given and never resolved again.
   */
  writeStateValues(values: Readonly<Record<string, Json>>): void {
    const changed: string[] = [];
    for (const k in values) {
      const v = values[k] as Json;
      if (this.shadow.size) this.release(k);
      const prev = this.state.get(k);
      if (v === null) {
        if (prev === undefined) continue;
        this.state.delete(k);
      } else {
        if (prev === v) continue;
        this.state.set(k, v);
      }
      changed.push(k);
    }
    if (!changed.length) return;
    this.version++;
    for (const k of changed) this.notify(this.stateListeners, k);
    this.onState?.(changed);
    this.notifyAll();
  }

  /**
   * Applies a batch atomically (§6.1) to the confirmed view, then reapplies the pending
   * previews over it (§7.3.2), in one commit. Side-effect ops are returned, not executed.
   */
  apply(ops: readonly Op[], options: ApplyOptions = {}): ApplyResult {
    const t0 = now();
    const bad = this.check(ops);
    if (bad) {
      if (options.settle) this.discard(options.settle);
      return { ok: false, error: bad };
    }
    const previews = this.previews;
    const settle = options.settle ? previews.indexOf(options.settle) : -1;
    // The previews this batch goes under: all of them when it changes the tree, else only a settling one and those above it.
    const from = previews.length && ops.some(isTreeOp) ? 0 : settle >= 0 ? settle : previews.length;
    const d = this.draft();
    const seen = new Map<string, Json | undefined>();
    this.rewind(from, d.changedIds);
    d.root = this.rootCell;
    const effects: SideEffectOp[] = [];
    let skipped: number | ApplyError;
    try {
      skipped = this.run(d, ops, options.tolerant === true, effects);
    } catch (e) {
      this.replay(from, d.changedIds, seen);
      throw e;
    }
    // A rejected batch that rewound and settled nothing leaves the view untouched.
    if (typeof skipped !== "number" && from === previews.length) return { ok: false, error: skipped };
    if (typeof skipped === "number") this.commitDraft(d, seen);
    if (settle >= 0) this.dropState(previews.splice(settle, 1)[0]!, seen);
    this.replay(from, d.changedIds, seen);
    const themed = typeof skipped === "number" && d.theme !== undefined && (d.theme ?? undefined) !== this.theme;
    if (themed) this.theme = d.theme ?? undefined;
    this.publish(d.changedIds, seen, ops);
    if (themed) this.callAll(this.themeListeners);
    if (typeof skipped !== "number") return { ok: false, error: skipped };
    return { ok: true, effects, stats: { ops: ops.length, skipped, copied: d.copied, durationMs: now() - t0 } };
  }

  /**
   * Shows an optimistic preview over the view (§7.3.2). Only reversible ops are allowed; missing
   * targets are skipped; `setState` values are resolved now and never again. Nothing is applied
   * when the preview is invalid.
   */
  preview(ops: readonly Op[]): PreviewResult {
    const t0 = now();
    const bad = this.check(ops);
    if (bad) return { ok: false, error: bad };
    const i = ops.findIndex((op) => !isObj(op) || !PREVIEW_OPS.has(op.op));
    if (i >= 0) return { ok: false, error: { code: "invalid_op", op: i, message: "not an optimistic op" } };
    // A replacement takes its target's id once, so that each reapplication sees the same source node (see `newCell`).
    ops = ops.map((op) => (op.op === "replace" && isObj(op.node) && op.node.id === undefined ? { ...op, node: { ...op.node, id: op.id } } : op));
    const p = new Preview(ops.filter(isTreeOp));
    const changed = new Set<string>();
    const error = this.applyPreview(p, ops, changed);
    if (error) return { ok: false, error };
    const seen = new Map<string, Json | undefined>();
    for (const [k, v] of p.state) {
      if (!this.shadow.has(k)) this.shadow.set(k, this.state.get(k));
      this.setVisible(k, v === DELETED ? undefined : v, seen);
    }
    this.previews.push(p);
    this.publish(changed, seen, ops);
    return { ok: true, preview: p, effects: [], stats: { ops: ops.length, skipped: 0, copied: 0, durationMs: now() - t0 } };
  }

  /** Removes a pending preview (its event failed or was cancelled) and reapplies the ones after it. */
  discard(preview: Preview): void {
    if (this.previews.includes(preview)) this.apply([], { settle: preview });
  }

  /**
   * Replaces the whole document (refresh). `carried` state keys overwrite the
   * new document's state (§6.10; see `carriedKeys`).
   */
  reload(doc: Document, carried?: Record<string, Json>): void {
    const theme = this.theme;
    // The oldest tree not yet taken: the one a renderer showed, when several reloads come before it renders again.
    const before = this.previous ?? this.treeOf();
    this.load(doc);
    this.previous = before;
    this.previews = [];
    this.shadow.clear();
    if (carried) for (const k in carried) this.state.set(k, carried[k] as Json);
    this.version++;
    for (const id of [...this.nodeListeners.keys()]) this.notify(this.nodeListeners, id);
    for (const k of [...this.stateListeners.keys()]) this.notify(this.stateListeners, k);
    this.notifyAll();
    if (theme !== this.theme) this.callAll(this.themeListeners);
  }

  // ── Loading ──

  private load(doc: Document): void {
    if (!isObj(doc) || typeof doc.viewdat !== "string" || typeof doc.path !== "string" || (doc.root !== null && !isObj(doc.root))) {
      throw new DocumentError("invalid_op", "not a document");
    }
    const v = parseVersion(doc.viewdat);
    if (!v || v.major !== PROTOCOL_MAJOR) {
      throw new DocumentError("unsupported_version", `unsupported protocol version ${doc.viewdat}`);
    }
    const index = new Map<string, Cell>();
    const cellOf = new WeakMap<Node, Cell>();
    const prevIndex = this.index;
    const prevCellOf = this.cellOf;
    this.index = index;
    this.cellOf = cellOf;
    const d = this.draft();
    let root: Cell | null;
    const state = new Map<string, Json>();
    try {
      if (isObj(doc.state)) {
        // Initial state is plain JSON (§2): $literal is unwrapped, references are invalid.
        for (const k in doc.state) {
          const val = plain(doc.state[k] as Value);
          if (val !== null) state.set(k, val);
        }
      }
      root = doc.root === null ? null : this.attach(d, doc.root, null, "children", 0).cell;
      if (d.nodeDelta > this.limits.nodes) {
        throw new Fail("limit_exceeded", `document has ${d.nodeDelta} nodes (limit ${this.limits.nodes})`, "nodes");
      }
    } catch (e) {
      this.index = prevIndex;
      this.cellOf = prevCellOf;
      if (e instanceof Fail) throw new DocumentError(e.code, e.message, e.limit);
      throw e;
    }
    this.viewdat = doc.viewdat;
    this.path = doc.path;
    this.options = doc.options;
    this.theme = isThemeId(doc.theme) ? doc.theme : undefined;
    this.rootCell = root;
    this.nodeCount = d.nodeDelta;
    this.reportedLarge = false;
    this.subscriptions = Array.isArray(doc.channels) ? [...doc.channels] : [];
    this.listed = new Set(this.subscriptions);
    this.meta = new Map(isObj(doc.meta) ? Object.entries(doc.meta as Record<string, Json>) : []);
    this.state = state;
    this.checkSoftLimit();
  }

  // ── Op application ──

  /** Returns false if the op was skipped (ifExists / tolerant). */
  private applyOp(d: Draft, op: Op, tolerant: boolean, effects: SideEffectOp[]): boolean {
    if (!isObj(op) || typeof op.op !== "string") throw new Fail("invalid_op", "op must be an object with an `op` field");
    switch (op.op) {
      case "replace": {
        const cell = this.target(op.id, op.ifExists || tolerant);
        if (!cell) return false;
        if (!isObj(op.node)) throw new Fail("invalid_op", "replace requires `node`");
        if (op.node.id !== undefined && op.node.id !== op.id) {
          throw new Fail("invalid_op", `replace node id ${JSON.stringify(op.node.id)} must equal the target id ${JSON.stringify(op.id)}`);
        }
        this.detach(d, cell.node);
        let node = op.node;
        if (node.id === undefined) node = { ...node, id: op.id };
        const parent = cell.parent;
        if (!parent) {
          d.root = this.attach(d, node, null, "children", 0).cell;
        } else {
          const p = this.mut(d, parent.node);
          const attached = this.attach(d, node, parent, cell.slot, 0);
          if (cell.slot === FALLBACK) p.fallback = attached.node;
          else {
            const arr = this.ownArray(d, p, cell.slot);
            arr[arr.indexOf(cell.node)] = attached.node;
          }
        }
        return true;
      }
      case "root": {
        if (!("node" in op) || (op.node !== null && !isObj(op.node))) throw new Fail("invalid_op", "root requires `node`: a node or null");
        if (d.root) {
          this.detach(d, d.root.node);
          if (d.root.node.id !== undefined) d.changedIds.add(d.root.node.id);
        }
        d.root = op.node === null ? null : this.attach(d, op.node, null, "children", 0).cell;
        return true;
      }
      case "update": {
        const cell = this.target(op.id, op.ifExists || tolerant);
        if (!cell) return false;
        if (isSectionRef(cell.node)) throw new Fail("invalid_op", `${op.id} is a section reference; replace it instead`);
        const n = this.mut(d, cell.node);
        if (op.props !== undefined) {
          if (!isObj(op.props)) throw new Fail("invalid_op", "update.props must be an object");
          n.props = this.mergeOwned(d, n.props, op.props) as Record<string, Value> | undefined;
          if (!n.props) delete n.props;
        }
        if (op.on !== undefined) {
          if (!isObj(op.on)) throw new Fail("invalid_op", "update.on must be an object");
          n.on = this.mergeOwned(d, n.on, op.on) as Record<string, Action> | undefined;
          if (!n.on) delete n.on;
        }
        if ("visible" in op) {
          if (op.visible === true || op.visible === undefined) delete n.visible;
          else n.visible = op.visible;
        }
        return true;
      }
      case "insert": {
        const pcell = this.target(op.parent, tolerant);
        if (!pcell) return false;
        if (!Array.isArray(op.nodes) || op.nodes.length === 0) throw new Fail("invalid_op", "insert requires `nodes`");
        const slot = this.checkSlot(pcell.node, op.slot);
        const sib = this.sibling(pcell, slot, op.at, tolerant, null);
        if (sib === SKIP) return false;
        const p = this.mut(d, pcell.node);
        const arr = this.ownArray(d, p, slot);
        const pos = this.index_(arr, op.at, sib);
        const attached = op.nodes.map((n) => this.attach(d, n, pcell, slot, 0).node);
        if (pos === arr.length) for (const n of attached) arr.push(n);
        else arr.splice(pos, 0, ...attached);
        return true;
      }
      case "remove": {
        const cell = this.target(op.id, op.ifExists || tolerant);
        if (!cell) return false;
        if (!cell.parent) throw new Fail("remove_root", "cannot remove the root");
        this.unlink(d, cell);
        this.detach(d, cell.node);
        return true;
      }
      case "move": {
        const cell = this.target(op.id, op.ifExists || tolerant);
        if (!cell) return false;
        // ifExists covers only the op's own id; a missing parent is still invalid.
        const pcell = this.target(op.parent, tolerant);
        if (!pcell) return false;
        for (let c: Cell | null = pcell; c; c = c.parent) {
          if (c === cell) throw new Fail("move_into_self", `cannot move ${op.id} into its own subtree`);
        }
        const slot = this.checkSlot(pcell.node, op.slot);
        const sib = this.sibling(pcell, slot, op.at, tolerant, cell);
        if (sib === SKIP) return false;
        // The position is computed after the node has left its old place.
        this.unlink(d, cell);
        const p = this.mut(d, pcell.node);
        const arr = this.ownArray(d, p, slot);
        arr.splice(this.index_(arr, op.at, sib), 0, cell.node);
        this.setCell(d, cell, pcell, slot);
        return true;
      }
      case "setState": {
        if (!isObj(op.values)) throw new Fail("invalid_op", "setState requires `values`");
        const read = this.draftReader(d);
        const resolved: [string, Json][] = [];
        const env = this.getEnv();
        const order = this.getBreakpoints();
        for (const k in op.values) resolved.push([k, resolve(op.values[k] as Value, read, env, order)]);
        for (const [k, v] of resolved) d.state.set(k, v === null ? DELETED : v);
        return true;
      }
      case "theme":
        if (op.theme !== null && !isThemeId(op.theme))
          throw new Fail("invalid_op", "theme requires a `theme` of 1 to 128 characters from A-Za-z0-9._@-, or null");
        d.theme = op.theme;
        return true;
      case "meta": {
        if (!isObj(op.values)) throw new Fail("invalid_op", "meta requires `values`");
        for (const k in op.values) {
          const v = op.values[k] as Json;
          d.meta.set(k, v === null ? DELETED : v);
        }
        return true;
      }
      case "subscribe":
      case "unsubscribe": {
        if (typeof op.channel !== "string" || !op.channel) throw new Fail("invalid_op", `${op.op} requires \`channel\``);
        const subs = (d.channels ??= [...this.subscriptions]);
        const i = subs.indexOf(op.channel);
        if (op.op === "subscribe" && i < 0) subs.push(op.channel);
        if (op.op === "unsubscribe" && i >= 0) subs.splice(i, 1);
        effects.push(op);
        return true;
      }
      case "run":
        if (!isObj(op.action) || typeof op.action.do !== "string") throw new Fail("invalid_op", "run requires `action`");
        if (sendsEvent(op.action)) throw new Fail("invalid_op", "run cannot dispatch a server action");
        effects.push(op);
        return true;
      default:
        throw new Fail("invalid_op", `unknown op ${JSON.stringify((op as { op: unknown }).op)}`);
    }
  }

  private target(id: unknown, optional: boolean | undefined): Cell | null {
    if (typeof id !== "string") throw new Fail("invalid_op", "op is missing a target id");
    const cell = this.index.get(id);
    if (cell) return cell;
    if (optional) return null;
    throw new Fail("missing_target", `no node with id ${JSON.stringify(id)}`);
  }

  private checkSlot(parent: Node, slot: unknown): string {
    if (isSectionRef(parent)) throw new Fail("invalid_op", `${parent.id ?? "parent"} is a section reference (a leaf)`);
    const s = slot === undefined ? "children" : slot;
    if (typeof s !== "string" || s === FALLBACK) throw new Fail("invalid_op", "slot must be a string");
    if (this.opts.hasSlot && !this.opts.hasSlot(parent.type, s)) {
      throw new Fail("unknown_slot", `${parent.type} has no slot ${JSON.stringify(s)}`);
    }
    return s;
  }

  /**
   * Validates `at` against the destination before anything is mutated.
   * Returns the sibling cell (or null for start/end), or SKIP in tolerant mode.
   */
  private sibling(pcell: Cell, slot: string, at: Position | undefined, tolerant: boolean, moving: Cell | null): Cell | null | typeof SKIP {
    if (at === undefined || at === "end" || at === "start") return null;
    if (!isObj(at)) throw new Fail("invalid_op", "invalid `at`");
    const sibId = typeof (at as { before?: unknown }).before === "string" ? (at as { before: string }).before : (at as { after?: unknown }).after;
    if (typeof sibId !== "string") throw new Fail("invalid_op", "invalid `at`");
    const sib = this.index.get(sibId);
    if (!sib) {
      if (tolerant) return SKIP;
      throw new Fail("missing_target", `no sibling with id ${JSON.stringify(sibId)}`);
    }
    if (sib === moving) throw new Fail("invalid_position", `${sibId} is the node being moved`);
    if (sib.parent !== pcell || sib.slot !== slot) {
      throw new Fail("invalid_position", `${sibId} is not in ${pcell.node.id ?? "parent"}.${slot}`);
    }
    return sib;
  }

  private index_(arr: Node[], at: Position | undefined, sib: Cell | null): number {
    if (!sib) return at === "start" ? 0 : arr.length;
    const i = arr.indexOf(sib.node);
    return typeof (at as { before?: string }).before === "string" ? i : i + 1;
  }

  // ── Copy-on-write primitives ──

  /** Returns a batch-owned copy of `node`, copying ancestors as needed (at most once each). */
  private mut(d: Draft, node: Node): Node {
    if (d.owned.has(node)) return node;
    const cell = this.cellOf.get(node);
    if (!cell) throw new Error("viewdat: node is not in the tree");
    const copy: Node = { ...node };
    d.owned.add(copy);
    d.copied++;
    this.cellOf.set(copy, cell);
    const prev = cell.node;
    cell.node = copy;
    d.undo.push(() => {
      cell.node = prev;
    });
    if (copy.id !== undefined) d.changedIds.add(copy.id);
    if (cell.parent) {
      const p = this.mut(d, cell.parent.node);
      if (cell.slot === FALLBACK) p.fallback = copy;
      else {
        const arr = this.ownArray(d, p, cell.slot);
        arr[arr.indexOf(node)] = copy;
      }
    }
    return copy;
  }

  /** A batch-owned children/slot array on an owned node, created if absent. */
  private ownArray(d: Draft, p: Node, slot: string): Node[] {
    if (slot === "children") {
      const arr = p.children;
      if (arr && d.owned.has(arr)) return arr;
      const copy = arr ? arr.slice() : [];
      d.owned.add(copy);
      p.children = copy;
      return copy;
    }
    let slots = p.slots;
    if (!slots || !d.owned.has(slots)) {
      slots = { ...slots };
      d.owned.add(slots);
      p.slots = slots;
    }
    const arr = slots[slot];
    if (arr && d.owned.has(arr)) return arr;
    const copy = arr ? arr.slice() : [];
    d.owned.add(copy);
    setKey(slots, slot, copy);
    return copy;
  }

  /** Removes a node from its parent container (does not unindex it). */
  private unlink(d: Draft, cell: Cell): void {
    const parent = cell.parent!;
    const p = this.mut(d, parent.node);
    if (cell.slot === FALLBACK) {
      delete p.fallback;
      return;
    }
    const arr = this.ownArray(d, p, cell.slot);
    arr.splice(arr.indexOf(cell.node), 1);
    if (arr.length === 0) {
      if (cell.slot === "children") delete p.children;
      else {
        delete p.slots![cell.slot];
        if (Object.keys(p.slots!).length === 0) delete p.slots;
      }
    }
  }

  private setCell(d: Draft, cell: Cell, parent: Cell, slot: string): void {
    const prevParent = cell.parent;
    const prevSlot = cell.slot;
    cell.parent = parent;
    cell.slot = slot;
    d.undo.push(() => {
      cell.parent = prevParent;
      cell.slot = prevSlot;
    });
    if (cell.node.id !== undefined) d.changedIds.add(cell.node.id);
  }

  private mergeOwned(d: Draft, base: Record<string, unknown> | undefined, patch: Record<string, unknown>) {
    const out = base && d.owned.has(base) ? base : { ...base };
    d.owned.add(out);
    for (const k of Object.keys(patch)) {
      if (patch[k] === null) delete out[k];
      else setKey(out, k, patch[k]);
    }
    for (const _ in out) return out;
    return undefined;
  }

  /**
   * Copies an incoming node subtree into the tree under `parent`: creates cells,
   * indexes ids (rejecting duplicates), and enforces payload limits. Incoming
   * nodes are copied so a payload reused twice (an `apply` action) can't alias.
   */
  private attach(d: Draft, src: Node, parent: Cell | null, slot: string, depth: number): { node: Node; cell: Cell } {
    if (this.opts.sourceMode && isSectionRef(src)) return this.attachRef(d, src, parent, slot);
    if (!isObj(src) || typeof src.type !== "string") {
      const isRef = isObj(src) && "section" in src;
      throw new Fail("invalid_op", isRef ? "section references are server-only" : "node requires a string `type`");
    }
    if (depth >= this.limits.depth) throw new Fail("limit_exceeded", `tree deeper than ${this.limits.depth}`, "depth");
    const node: Node = { ...src };
    d.owned.add(node);
    const cell = this.newCell(d, src, node, parent, slot);
    this.cellOf.set(node, cell);
    d.nodeDelta++;
    d.added++;
    if (node.id !== undefined) {
      if (typeof node.id !== "string" || node.id === "") throw new Fail("invalid_op", "node id must be a non-empty string");
      if (this.index.has(node.id)) throw new Fail("duplicate_id", `duplicate id ${JSON.stringify(node.id)}`);
      this.indexSet(d, node.id, cell);
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) throw new Fail("invalid_op", "children must be an array");
      if (node.children.length === 0) delete node.children;
      else node.children = node.children.map((c) => this.attach(d, c, cell, "children", depth + 1).node);
    }
    if (node.slots !== undefined) {
      if (!isObj(node.slots)) throw new Fail("invalid_op", "slots must be an object");
      const slots: Record<string, Node[]> = {};
      for (const name in node.slots) {
        const list = node.slots[name];
        if (!Array.isArray(list)) throw new Fail("invalid_op", `slot ${name} must be an array`);
        if (list.length)
          setKey(
            slots,
            name,
            list.map((c) => this.attach(d, c, cell, name, depth + 1).node),
          );
      }
      if (Object.keys(slots).length) node.slots = slots;
      else delete node.slots;
    }
    if (node.fallback !== undefined) {
      node.fallback = this.attach(d, node.fallback, cell, FALLBACK, depth + 1).node;
    }
    if (node.props !== undefined && (!isObj(node.props) || Object.keys(node.props).length === 0)) {
      if (!isObj(node.props)) throw new Fail("invalid_op", "props must be an object");
      delete node.props;
    }
    if (node.on !== undefined && (!isObj(node.on) || Object.keys(node.on).length === 0)) {
      if (!isObj(node.on)) throw new Fail("invalid_op", "on must be an object");
      delete node.on;
    }
    if (node.visible === true) delete node.visible;
    return { node, cell };
  }

  /** A section reference in source mode: an opaque leaf (its params and fallback are data, not tree). */
  private attachRef(d: Draft, src: Node, parent: Cell | null, slot: string): { node: Node; cell: Cell } {
    const node = { ...src } as Node;
    d.owned.add(node);
    const cell = this.newCell(d, src, node, parent, slot);
    this.cellOf.set(node, cell);
    d.nodeDelta++;
    d.added++;
    if (node.id !== undefined) {
      if (typeof node.id !== "string" || node.id === "") throw new Fail("invalid_op", "node id must be a non-empty string");
      if (this.index.has(node.id)) throw new Fail("duplicate_id", `duplicate id ${JSON.stringify(node.id)}`);
      this.indexSet(d, node.id, cell);
    }
    return { node, cell };
  }

  /** A new node's cell. A reapplied preview's nodes keep theirs, so their components aren't remounted. */
  private newCell(d: Draft, src: Node, node: Node, parent: Cell | null, slot: string): Cell {
    if (!d.preview) return { node, parent, slot };
    const kept = d.cells.has(src) ? undefined : d.preview.cells.get(src);
    const cell = kept ? Object.assign(kept, { node, parent, slot }) : { node, parent, slot };
    d.cells.set(src, cell);
    return cell;
  }

  /** Unindexes every id in a subtree that is leaving the tree. */
  private detach(d: Draft, node: Node): void {
    d.nodeDelta--;
    if (node.id !== undefined) this.indexDelete(d, node.id);
    if (isSectionRef(node)) return;
    if (node.children) for (const c of node.children) this.detach(d, c);
    if (node.slots) for (const name in node.slots) for (const c of node.slots[name]!) this.detach(d, c);
    if (node.fallback) this.detach(d, node.fallback);
  }

  private indexSet(d: Draft, id: string, cell: Cell): void {
    this.index.set(id, cell);
    d.changedIds.add(id);
    d.undo.push(() => {
      this.index.delete(id);
    });
  }

  private indexDelete(d: Draft, id: string): void {
    const prev = this.index.get(id);
    if (!prev) return;
    this.index.delete(id);
    d.changedIds.add(id);
    d.undo.push(() => {
      this.index.set(id, prev);
    });
  }

  private draftReader(d: Draft): StateReader {
    return (key) => {
      const v = d.state.get(key);
      if (v === DELETED) return undefined;
      if (v !== undefined) return v;
      // A batch reads the confirmed value under a preview's; a preview reads what is shown (§7.3.2).
      return !d.preview && this.shadow.has(key) ? this.shadow.get(key) : this.state.get(key);
    };
  }

  // ── Commit ──

  private draft(preview: Preview | null = null): Draft {
    return {
      preview,
      cells: new Map(),
      root: this.rootCell,
      owned: new WeakSet(),
      undo: [],
      changedIds: new Set(),
      state: new Map(),
      meta: new Map(),
      channels: null,
      theme: undefined,
      nodeDelta: 0,
      added: 0,
      copied: 0,
    };
  }

  /** Makes a confirmed draft current. State a preview holds changes underneath it (§7.3.2). */
  private commitDraft(d: Draft, seen: Map<string, Json | undefined>): void {
    this.rootCell = d.root;
    this.nodeCount += d.nodeDelta;
    for (const [k, v] of d.state) {
      const value = v === DELETED ? undefined : v;
      if (this.shadow.has(k)) this.shadow.set(k, value);
      else this.setVisible(k, value, seen);
    }
    for (const [k, v] of d.meta) {
      if (v === DELETED) this.meta.delete(k);
      else this.meta.set(k, v);
    }
    if (d.channels) this.subscriptions = d.channels;
  }

  /** Notifies once for a commit: the ids touched, and the keys in `seen` whose value changed. */
  private publish(ids: Iterable<string>, seen: Map<string, Json | undefined>, ops: readonly Op[]): void {
    const changedKeys: string[] = [];
    for (const [k, prev] of seen) if (this.state.get(k) !== prev) changedKeys.push(k);
    this.version++;
    this.checkSoftLimit();
    const prev = this.committing;
    this.committing = ops;
    try {
      for (const id of ids) this.notify(this.nodeListeners, id);
      for (const k of changedKeys) this.notify(this.stateListeners, k);
      if (changedKeys.length) this.onState?.(changedKeys);
      this.notifyAll();
    } finally {
      this.committing = prev;
    }
  }

  /** Writes a visible state value, remembering the first previous value in `seen`. */
  private setVisible(k: string, v: Json | undefined, seen: Map<string, Json | undefined>): void {
    if (!seen.has(k)) seen.set(k, this.state.get(k));
    if (v === undefined) this.state.delete(k);
    else this.state.set(k, v);
  }

  // ── Previews (§7.3.2) ──

  /** Batch-level checks made before any op runs. */
  private check(ops: readonly Op[]): ApplyError | null {
    if (!Array.isArray(ops)) return { code: "invalid_op", op: -1, message: "ops must be an array" };
    if (ops.length > this.limits.ops) {
      return { code: "limit_exceeded", limit: "ops", op: -1, message: `batch has ${ops.length} ops (limit ${this.limits.ops})` };
    }
    return null;
  }

  /** Runs ops into a draft. Returns how many were skipped, or the error after undoing the draft. */
  private run(d: Draft, ops: readonly Op[], tolerant: boolean, effects: SideEffectOp[]): number | ApplyError {
    let skipped = 0;
    let i = 0;
    try {
      for (; i < ops.length; i++) {
        if (!this.applyOp(d, ops[i] as Op, tolerant, effects)) skipped++;
        if (d.added > this.limits.nodes) {
          throw new Fail("limit_exceeded", `batch adds more than ${this.limits.nodes} nodes`, "nodes");
        }
      }
      if (this.nodeCount + d.nodeDelta > this.limits.liveTreeNodes) {
        i = -1;
        throw new Fail("limit_exceeded", `live tree would exceed ${this.limits.liveTreeNodes} nodes`, "liveTreeNodes");
      }
    } catch (e) {
      for (let u = d.undo.length - 1; u >= 0; u--) d.undo[u]!();
      if (e instanceof Fail) return { code: e.code, ...(e.limit ? { limit: e.limit } : {}), op: i, message: e.message };
      throw e;
    }
    return skipped;
  }

  /**
   * Applies a preview's ops (tolerant) over the current tree, keeping the undo log of its tree ops.
   * The first time, `ops` holds its `setState` ops too, and their resolved values become its state.
   */
  private applyPreview(p: Preview, ops: readonly Op[], changed: Set<string>): ApplyError | null {
    const d = this.draft(p);
    p.root = this.rootCell;
    const r = this.run(d, ops, true, []);
    if (typeof r !== "number") return r;
    this.rootCell = d.root;
    this.nodeCount += d.nodeDelta;
    p.undo = d.undo;
    p.cells = d.cells;
    p.nodeDelta = d.nodeDelta;
    p.changed = d.changedIds;
    if (ops !== p.tree) p.state = d.state;
    for (const id of d.changedIds) changed.add(id);
    return null;
  }

  /** Takes the tree ops of previews `from` and above back off, newest first. */
  private rewind(from: number, changed: Set<string>): void {
    for (let i = this.previews.length - 1; i >= from; i--) {
      const p = this.previews[i]!;
      for (let u = p.undo.length - 1; u >= 0; u--) p.undo[u]!();
      this.rootCell = p.root;
      this.nodeCount -= p.nodeDelta;
      for (const id of p.changed) changed.add(id);
      p.undo = [];
      p.nodeDelta = 0;
    }
  }

  /** Reapplies previews `from` and above; one that no longer applies is discarded. */
  private replay(from: number, changed: Set<string>, seen: Map<string, Json | undefined>): void {
    for (let i = from; i < this.previews.length; ) {
      const p = this.previews[i]!;
      const error = this.applyPreview(p, p.tree, changed);
      if (!error) {
        i++;
        continue;
      }
      this.previews.splice(i, 1);
      this.dropState(p, seen);
      this.opts.onDiagnostic?.({
        code: "optimistic_conflict",
        message: `an optimistic preview no longer applies and was discarded: ${error.code}: ${error.message}`,
        detail: error,
      });
    }
  }

  /** Shows what is under a removed preview's state keys: a later preview's value, else the confirmed one. */
  private dropState(p: Preview, seen: Map<string, Json | undefined>): void {
    for (const k of p.state.keys()) {
      let held: Json | typeof DELETED | undefined;
      for (let j = this.previews.length - 1; j >= 0 && held === undefined; j--) held = this.previews[j]!.state.get(k);
      if (held !== undefined) {
        this.setVisible(k, held === DELETED ? undefined : held, seen);
        continue;
      }
      this.setVisible(k, this.shadow.get(k), seen);
      this.shadow.delete(k);
    }
  }

  /** A local write to `k` replaces any preview's value: ending the preview won't revert it. */
  private release(k: string): void {
    if (!this.shadow.delete(k)) return;
    for (const p of this.previews) p.state.delete(k);
  }

  private checkSoftLimit(): void {
    if (!this.reportedLarge && this.nodeCount > this.limits.largeTreeNodes) {
      this.reportedLarge = true;
      this.opts.onDiagnostic?.({
        code: "tree_large",
        message: `live tree has ${this.nodeCount} nodes (soft limit ${this.limits.largeTreeNodes}); window long lists on the server`,
      });
    }
  }
}

/** Whether running `a` sends an event: a `server` action, or a sequence with one in it (§6.9). */
function sendsEvent(a: unknown): boolean {
  if (!isObj(a)) return false;
  return a.do === "server" || (a.do === "sequence" && Array.isArray(a.actions) && a.actions.some(sendsEvent));
}

function isTreeOp(op: Op): boolean {
  return isObj(op) && TREE_OPS.has(op.op);
}

const now: () => number = typeof performance !== "undefined" && typeof performance.now === "function" ? () => performance.now() : () => Date.now();

/** Unwraps $literal; throws on references (initial state is plain JSON). */
function plain(v: Value): Json {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) return v.map(plain);
  if ("$literal" in v) return (v as { $literal: Json }).$literal;
  if ("$state" in v || "$env" in v) throw new DocumentError("invalid_op", "initial state can't contain references");
  const out: Record<string, Json> = {};
  for (const k of Object.keys(v)) setKey(out, k, plain((v as Record<string, Value>)[k] as Value));
  return out;
}
