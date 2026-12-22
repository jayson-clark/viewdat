/**
 * Remote sections (sections §8): a view of another Viewdat server (the platform), loaded server to server and shown
 * as a section of this one (the host). The platform's ids, state keys, events, and channels are put in the remote's
 * namespace on the way out, and its events and channel batches are forwarded back.
 */
import type { Action, Json } from "@viewdat/protocol";
import { partVersion } from "@viewdat/catalog/runtime";
import { OPTIMISTIC, sendsEvent } from "./encode.js";
import { ViewdatError, type Logger } from "./errors.js";
import { CONTENT_TYPE } from "./http.js";
import { validChannel } from "./stream.js";
import { unguarded } from "./varies.js";
import type { Dimension } from "./expand.js";
import type { ClientInfo } from "./client.js";
import { isNode, type Source, type SourceNode, type SourceOp } from "./types.js";
import { mapChildren } from "./walk.js";

/** A remote's namespace: `acme` puts the platform's ids, state keys, events, and channels under `acme/`. */
export const REMOTE_NAMESPACE = /^[a-z][a-z0-9-]*$/;

/** A key for publish signatures (sections §8.4): `kid` names it in `Viewdat-Signature`. */
export interface RemoteKey {
  kid: string;
  secret: string;
}

/** Options for `app.remote(ns, options)`. */
export interface RemoteOptions<C = any> {
  /** The platform's base URL, e.g. "https://menu.acme.com/ui". */
  baseUrl: string;
  /** The catalog part the platform's catalog is (catalog-format §4): the host sends the visitor's version of it. */
  part: string;
  /** Headers for every request to the platform, typically a short-lived token for the visitor (sections §8.5). */
  headers?: (ctx: C) => Record<string, string> | Promise<Record<string, string>>;
  /** Keys the platform signs forwarded channel batches with (sections §8.4). Without them, the publish endpoint refuses everything. */
  publishKeys?: readonly RemoteKey[];
  /** How long a request to the platform may take, in ms. Default 10,000 (`REMOTE_TIMEOUT_MS`). */
  timeout?: number;
  /** The fetch to use (tests, proxies). Default: the global fetch. */
  fetch?: typeof fetch;
}

/** Options for `createApp({ forwardPublishes })` on the platform: where its channel batches go (sections §8.4). */
export interface ForwardTarget {
  /** The host's publish endpoint, e.g. "https://shop.example.com/ui/_viewdat/remote/acme/publish". */
  url: string;
  /** The key to sign with; the host lists it in the remote's `publishKeys`. */
  key: RemoteKey;
  /** Which channels to forward: a name, or a prefix ending in `*`. Default: every channel. */
  channels?: readonly string[];
  /** The platform path actions in a forwarded batch post to. Default: "/". */
  path?: (channel: string) => string;
  /** The fetch to use (tests, proxies). Default: the global fetch. */
  fetch?: typeof fetch;
}

// ── Rewriting (sections §8.2) ───────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** How far a document or an op may nest (its objects and lists): deeper ones would overflow a stack somewhere down the line. */
const MAX_DEPTH = 120;

/**
 * What a platform's output may come to (sections §8.2). A client refuses a whole document or batch past its own limits
 * (protocol §11), so these leave the host room for its part of the page. The first two hold for all the remote sections
 * of a response together.
 */
const MAX_NODES = 7500;
const MAX_BYTES = 768 * 1024;
const MAX_TREE_DEPTH = 32;
const MAX_OPS = 1000;
/** Channels, and their length percent-encoded: a page has one stream, whose URL names the host's too. */
const MAX_CHANNELS = 50;
const MAX_CHANNEL_BYTES = 4096;
/** In UTF-8 bytes. A platform path is copied into every action of its view. */
const MAX_PATH = 2048;

/** What a platform's output comes to. */
export interface Size {
  nodes: number;
  bytes: number;
}
const noSize = (): Size => ({ nodes: 0, bytes: 0 });

/** Rewrites platform output into namespace `ns`, for actions that post to platform path `p`. */
export class Rewriter {
  /** What the path has added so far, so that a small answer can't be made into a huge one. */
  private added = 0;

  constructor(
    readonly ns: string,
    readonly path: string,
  ) {}

  private key = (k: string): string => `${this.ns}/${k}`;

  /**
   * A Value. Every `$state` in it is put in the namespace, and everything a component could dispatch (an object with a
   * `do`) is rewritten as the action it is. Both inside `$literal` too: a client resolves an action held in a prop when
   * it renders and again when it is dispatched, so a literal's content may still be read as a reference.
   */
  value(v: unknown): unknown {
    return this.walk(v, false, true);
  }

  /** `literal`: inside a `$literal`, where other `$` keys are data. `actions`: whether an object with a `do` is an action. */
  private walk(v: unknown, literal: boolean, actions: boolean): unknown {
    if (Array.isArray(v)) return v.map((x) => this.walk(x, literal, actions));
    if (!isObj(v)) return v;
    const keys = keysOf(v);
    const reference = !literal && keys.some((k) => k.startsWith("$"));
    if (reference) {
      if (!isReference(v, Object.keys(v))) throw malformed("a reference", v);
      if ("$literal" in v) return { $literal: this.walk(v.$literal, true, actions) };
    }
    if (actions && Object.hasOwn(v, "do")) {
      if (typeof v.do === "string") return this.action(v);
      // It could resolve to a string, and make this an action nobody rewrote.
      if (typeof v.do === "object" && v.do !== null) throw malformed("an action", v);
    }
    const out: Obj = {};
    for (const k of keys) {
      if (k === "$state") out[k] = this.name(v[k], k);
      else if (reference && k === "eq")
        out[k] = v[k]; // compared with, never resolved
      else out[k] = this.walk(v[k], literal, actions);
    }
    return out;
  }

  private values(m: unknown): unknown {
    if (!isObj(m)) throw malformed("values", m);
    const out: Obj = {};
    for (const k in m) out[this.key(k)] = this.value(m[k]);
    return out;
  }

  /**
   * A node, or null for anything that isn't one. Only nodes pass: the platform's output is wire output, so a section
   * reference (or a defer) in it would have the host render its own sections with the visitor's context. Only a node's
   * own fields are kept.
   */
  node(n: unknown): SourceNode | null {
    if (!isObj(n) || typeof n.type !== "string") return null;
    const out: Obj = { type: n.type };
    if (Object.hasOwn(n, "id")) out.id = this.name(n.id, "id");
    if (Object.hasOwn(n, "props")) out.props = this.props(n.props);
    if (Object.hasOwn(n, "visible")) out.visible = this.value(n.visible);
    if (Object.hasOwn(n, "on")) out.on = this.handlers(n.on);
    if (Object.hasOwn(n, "children")) out.children = this.nodes(n.children);
    if (Object.hasOwn(n, "slots")) {
      const slots: Obj = {};
      for (const [s, list] of fieldsOf(n.slots, "slots")) slots[s] = this.nodes(list);
      out.slots = slots;
    }
    if (Object.hasOwn(n, "fallback")) {
      const f = this.node(n.fallback);
      if (f) out.fallback = f;
    }
    return out as unknown as SourceNode;
  }

  private nodes(list: unknown): SourceNode[] {
    return listOf(list, "a list of nodes")
      .map((c) => this.node(c))
      .filter((c): c is SourceNode => c !== null);
  }

  /** The platform's name for something of its own (an id, a key, an event, a channel), in the namespace. */
  private name(v: unknown, what: string): string {
    if (typeof v !== "string") throw malformed(what, v);
    return this.key(v);
  }

  private keys(list: unknown, what: string): string[] {
    return listOf(list, what).map((k) => this.name(k, what));
  }

  private props(v: unknown): unknown {
    const out: Obj = {};
    for (const [k, x] of fieldsOf(v, "props")) out[k] = this.value(x);
    return out;
  }

  /** `cleared`: whether `null` is allowed, which removes a handler in an `update`. */
  private handlers(on: unknown, cleared = false): unknown {
    const out: Obj = {};
    for (const [e, a] of fieldsOf(on, "on")) out[e] = cleared && a === null ? null : this.action(a);
    return out;
  }

  /** An action and everything in it. */
  action(a: unknown): unknown {
    if (!isObj(a) || typeof a.do !== "string") throw malformed("an action", a);
    const required = REQUIRED[a.do];
    if (required !== undefined && !Object.hasOwn(a, required)) throw malformed(`a ${a.do} action without ${required}`, a);
    const out: Obj = {};
    for (const [k, v] of fieldsOf(a, "an action")) {
      // `seal` asks the server that writes an action to seal it: on the wire it means nothing, and here it would be the host's key.
      if (a.do === "server" && k === "seal") continue;
      out[k] = this.actionField(a.do, k, v);
    }
    if (a.do === "server") {
      out.sectionId = typeof a.sectionId === "string" ? `${this.path}#${a.sectionId}` : this.path;
      this.added += this.path.length;
      if (this.added > MAX_BYTES) throw tooLarge(`${MAX_BYTES} bytes`);
    }
    return out;
  }

  /**
   * One field of an action of kind `kind`: names it holds are namespaced, ops and actions rewritten, the rest are
   * Values. What is kept as it is must have its plain type: a reference there would be resolved with the props around it.
   */
  private actionField(kind: string, k: string, v: unknown): unknown {
    if (k === "do") return v;
    if (k === "once") return typed(v, "boolean", k);
    switch (kind) {
      case "server":
        if (k === "event" || k === "pending") return this.name(v, k);
        if (k === "send") return typeof v === "string" ? v : this.keys(v, k);
        // They go back to the platform as they are: data, never dispatched.
        if (k === "args") return this.walk(v, false, false);
        if (k === "optimistic") return this.optimistic(v);
        if (k === "onError") return this.action(v);
        if (k === "sealed" || k === "concurrency" || k === "concurrencyKey" || k === "sectionId") return typed(v, "string", k);
        if (k === "debounce") return typed(v, "number", k);
        break;
      case "setState":
        if (k === "values") return this.values(v);
        break;
      case "toggleState":
        if (k === "key") return this.name(v, k);
        break;
      case "refresh":
        if (k === "keep") return this.keys(v, k);
        if (k === "within") return typed(v, "number", k);
        break;
      case "apply":
        if (k === "ops") return this.ops(listOf(v, k));
        break;
      case "sequence":
        if (k === "actions") return listOf(v, k).map((x) => this.action(x));
        break;
    }
    return this.value(v);
  }

  private optimistic(v: unknown): SourceOp[] {
    const list = listOf(v, "optimistic");
    for (const o of list) if (!isObj(o) || !OPTIMISTIC.has(o.op as string)) throw malformed("an optimistic op", o);
    return this.ops(list);
  }

  private at(at: unknown): unknown {
    if (at === "start" || at === "end") return at;
    if (isObj(at) && typeof at.before === "string") return { before: this.key(at.before) };
    if (isObj(at) && typeof at.after === "string") return { after: this.key(at.after) };
    throw malformed("at", at);
  }

  /**
   * One op; `null` for the ops the host owns (`meta`, `theme`, `root`) and for a `replace` whose node isn't one. Only
   * the op's own fields are kept: anything else in it (a `do`, say) was never rewritten.
   */
  op(o: unknown): SourceOp | null {
    if (!isObj(o)) throw malformed("an op", o);
    checkDepth(o, "an op");
    const op = o.op as string;
    const out: Obj = { op };
    const has = (k: string) => Object.hasOwn(o, k);
    switch (op) {
      case "meta":
      case "theme":
      case "root":
        return null;
      case "replace":
        out.id = this.name(o.id, "id");
        out.node = this.node(o.node);
        if (!out.node) return null;
        break;
      case "update":
        out.id = this.name(o.id, "id");
        if (has("props")) out.props = this.props(o.props);
        if (has("visible")) out.visible = this.value(o.visible);
        if (has("on")) out.on = this.handlers(o.on, true);
        break;
      case "insert":
        out.parent = this.name(o.parent, "parent");
        if (has("slot")) out.slot = typed(o.slot, "string", "slot");
        if (has("at")) out.at = this.at(o.at);
        out.nodes = this.nodes(o.nodes);
        break;
      case "remove":
        out.id = this.name(o.id, "id");
        break;
      case "move":
        out.id = this.name(o.id, "id");
        out.parent = this.name(o.parent, "parent");
        if (has("slot")) out.slot = typed(o.slot, "string", "slot");
        if (has("at")) out.at = this.at(o.at);
        break;
      case "setState":
        out.values = this.values(o.values);
        return out as unknown as SourceOp;
      case "run":
        out.action = this.action(o.action);
        if (sendsEvent(o.action as Action)) throw malformed("a run op with a server action", o);
        return out as unknown as SourceOp;
      case "subscribe":
      case "unsubscribe":
        out.channel = this.channel(o.channel);
        return out as unknown as SourceOp;
      default:
        throw malformed("an op", o);
    }
    if (has("ifExists")) out.ifExists = typed(o.ifExists, "boolean", "ifExists");
    if (has("animate")) out.animate = this.value(o.animate);
    return out as unknown as SourceOp;
  }

  ops(list: readonly unknown[]): SourceOp[] {
    return list.map((o) => this.op(o)).filter((o): o is SourceOp => o !== null);
  }

  /** The ops of an answer or a batch, within the limits of one. */
  batch(list: readonly unknown[]): SourceOp[] {
    if (list.length > MAX_OPS) throw tooLarge(`${MAX_OPS} ops`);
    return this.fits(this.ops(list));
  }

  /** `ops` themselves (rewritten ones), refused past the limits. */
  fits(ops: SourceOp[]): SourceOp[] {
    const size = noSize();
    const channels = new Set<string>();
    for (const o of ops) {
      if (o.op === "replace") measure(o.node as SourceNode, size);
      else if (o.op === "insert") for (const n of o.nodes) measure(n as SourceNode, size);
      else if (o.op === "subscribe") channels.add(o.channel);
    }
    checkChannels(channels);
    size.bytes = bytesOf(ops);
    checkSize(size);
    return ops;
  }

  /**
   * A document's parts the host keeps: its root (null for an empty view, or a root that isn't a node), state, and
   * channels; what they come to is put in `size`. What a client would refuse the whole page for is refused here: a
   * duplicate id, a reference in `state`, or too much of anything.
   */
  document(doc: Obj, size = noSize()): { root: SourceNode | null; state: Record<string, Json>; channels: string[] } {
    checkDepth(doc, "a document");
    const state = isObj(doc.state) ? (this.values(doc.state) as Record<string, Json>) : {};
    // Also as the client will read it: putting a key in the namespace can make a literal an ordinary object.
    for (const values of [doc.state, state]) if (isObj(values)) for (const k in values) checkPlain(values[k]);
    const channels = doc.channels === undefined ? [] : this.channels(doc.channels);
    const root = this.node(doc.root);
    if (root) measure(root, size, new Set());
    const out = { root, state, channels };
    size.bytes = bytesOf(out);
    checkSize(size);
    return out;
  }

  private channels(list: unknown): string[] {
    const out = new Set<string>();
    for (const c of listOf(list, "channels")) out.add(this.channel(c));
    checkChannels(out);
    return [...out];
  }

  /** A channel's name: one the page's stream can't ask for would stop the host's channels too. */
  private channel(v: unknown): string {
    const c = this.name(v, "channel");
    if (v === "" || !validChannel(c) || !wellFormed(c)) throw malformed("a channel", v);
    return c;
  }
}

/** The field an action of each built-in kind can't do without. */
const REQUIRED: Record<string, string | undefined> = {
  server: "event",
  setState: "values",
  toggleState: "key",
  navigate: "to",
  openUrl: "url",
  apply: "ops",
  sequence: "actions",
};

/** The members each kind of reference may have besides its own (protocol §4). */
const REFERENCES: readonly (readonly [string, readonly string[]])[] = [
  ["$literal", []],
  ["$state", ["eq", "not"]],
  ["$env", ["eq", "not", "min"]],
];

/** Whether `v`, an object with a `$` key, is a reference or a literal as protocol §4 defines them. */
function isReference(v: Obj, keys: string[]): boolean {
  const kind = REFERENCES.find(([k]) => k in v);
  if (!kind) return false;
  const [k, others] = kind;
  return (k === "$literal" || typeof v[k] === "string") && keys.every((x) => x === k || others.includes(x));
}

/**
 * An object's keys, without `__proto__`: JSON may hold it as an ordinary member, but assigning it to a copy would set the
 * copy's prototype, and whatever reads the copy would see fields that were never rewritten.
 */
const keysOf = (o: Obj): string[] => Object.keys(o).filter((k) => k !== "__proto__");

/** The entries of an object whose members are named (props, handlers, slots, an action): a `$` key would make it a reference. */
function fieldsOf(v: unknown, what: string): [string, unknown][] {
  if (!isObj(v)) throw malformed(what, v);
  return keysOf(v).map((k) => {
    if (k.startsWith("$")) throw malformed(what, v);
    return [k, v[k]];
  });
}

/** `v` as a list. Anything else (an object with a `length`, say) is refused, not kept: it would go out without being rewritten. */
function listOf(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) throw malformed(what, v);
  return v;
}

function typed(v: unknown, type: "string" | "number" | "boolean", what: string): unknown {
  if (typeof v !== type) throw malformed(what, v);
  return v;
}

function checkDepth(v: unknown, what: string, left = MAX_DEPTH): void {
  if (typeof v !== "object" || v === null) return;
  if (left === 0) throw failed(`the platform's output is malformed (${what} nested more than ${MAX_DEPTH} deep)`);
  for (const x of Array.isArray(v) ? v : Object.values(v)) checkDepth(x, what, left - 1);
}

/** Refuses a reference in a document's `state`, which is plain JSON (protocol §5). */
function checkPlain(v: unknown): void {
  if (Array.isArray(v)) {
    for (const x of v) checkPlain(x);
    return;
  }
  if (!isObj(v) || "$literal" in v) return;
  if ("$state" in v || "$env" in v) throw malformed("a reference in state", v);
  for (const x of Object.values(v)) checkPlain(x);
}

/** Counts the nodes of `n` into `size`. With `ids`, one used twice is refused (protocol §3.2). */
function measure(n: SourceNode, size: Size, ids?: Set<string>, depth = 1): void {
  if (depth > MAX_TREE_DEPTH) throw tooLarge(`${MAX_TREE_DEPTH} levels of nodes`);
  size.nodes++;
  if (ids && n.id !== undefined) {
    if (ids.has(n.id)) throw malformed("a duplicate id", n.id);
    ids.add(n.id);
  }
  for (const c of (n.children ?? []) as SourceNode[]) measure(c, size, ids, depth + 1);
  for (const s in n.slots) for (const c of n.slots[s] as SourceNode[]) measure(c, size, ids, depth + 1);
  if (n.fallback) measure(n.fallback as SourceNode, size, ids, depth + 1);
}

const utf8 = new TextEncoder();
const bytesOf = (v: unknown): number => utf8.encode(JSON.stringify(v)).length;

function checkSize(size: Size): void {
  if (size.nodes > MAX_NODES) throw tooLarge(`${MAX_NODES} nodes`);
  if (size.bytes > MAX_BYTES) throw tooLarge(`${MAX_BYTES} bytes`);
}

function checkChannels(channels: ReadonlySet<string>): void {
  if (channels.size > MAX_CHANNELS) throw tooLarge(`${MAX_CHANNELS} channels`);
  let bytes = 0;
  for (const c of channels) bytes += encodeURIComponent(c).length;
  if (bytes > MAX_CHANNEL_BYTES) throw tooLarge(`${MAX_CHANNEL_BYTES} bytes of channel names`);
}

/** Whether `s` is valid Unicode: a lone surrogate can't be put in a URL. */
function wellFormed(s: string): boolean {
  try {
    encodeURIComponent(s);
    return true;
  } catch {
    return false;
  }
}

const tooLarge = (limit: string) => failed(`the platform's output has more than ${limit}`);

const malformed = (what: string, got: unknown) => failed(`the platform's output is malformed (${what}): ${excerpt(got)}`);

/** The start of a value, for a message. */
function excerpt(v: unknown): string {
  try {
    return String(JSON.stringify(v)).slice(0, 200);
  } catch {
    return "a value nested too deep to show";
  }
}

/**
 * The remote ids (`ns/...`) one response shows (sections §8.2): a client refuses a whole page, or an answer's ops, that
 * has one twice.
 */
export class RemoteIds {
  /** For a deferred part: the ids of the placeholder it replaces, which it may use too. */
  private readonly free = new Set<string>();
  /** The ids this document, answer, or part has taken. */
  private readonly mine = new Set<string>();

  constructor(
    private readonly remotes: { has(ns: string): boolean },
    private readonly logger: Logger,
    private readonly shown = new Set<string>(),
    private placeholder?: Promise<readonly string[]>,
  ) {}

  /** For the part of a progressive response that replaces a placeholder with the ids `placeholder`: it may use those too. */
  over(placeholder: Promise<readonly string[]>): RemoteIds {
    return new RemoteIds(this.remotes, this.logger, this.shown, placeholder);
  }

  /** Before a part takes ids: the document has taken its own, so what it shows never depends on how fast the part is. */
  async ready(): Promise<void> {
    const ids = await this.placeholder;
    if (!this.placeholder) return;
    this.placeholder = undefined;
    for (const id of ids!) this.free.add(id);
  }

  /** The part is sent: what only its placeholder showed is gone. */
  replaced(): void {
    for (const id of this.free) if (!this.mine.has(id)) this.shown.delete(id);
    this.free.clear();
  }

  /** What the part rendered isn't shown after all: its placeholder still is, or its fallback comes next. */
  dropped(): void {
    this.release(this.mine);
  }

  private taken = (id: string): boolean => this.shown.has(id) && (this.mine.has(id) || !this.free.has(id));

  private take(id: string): void {
    this.shown.add(id);
    this.mine.add(id);
  }

  private release(ids: Iterable<string>): void {
    for (const id of ids) {
      this.mine.delete(id);
      if (!this.free.has(id)) this.shown.delete(id);
    }
  }

  isRemote(id: unknown): id is string {
    const slash = typeof id === "string" ? id.indexOf("/") : -1;
    return slash > 0 && this.remotes.has((id as string).slice(0, slash));
  }

  /** The remote ids in `out`. What a section reference or a defer in it shows isn't there yet. */
  in(out: Source | undefined, ids: string[] = []): string[] {
    if (!isNode(out)) return ids;
    if (this.isRemote(out.id)) ids.push(out.id);
    for (const c of out.children ?? []) this.in(c, ids);
    for (const s in out.slots) for (const c of out.slots[s]!) this.in(c, ids);
    return this.in(out.fallback, ids);
  }

  /**
   * Takes the ids in the output of a section or a deferred part, which fails when one of them is shown already. Returns
   * how to give them back, for output that isn't shown after all.
   */
  claim(out: Source): () => void {
    const ids = new Set<string>();
    for (const id of this.in(out)) {
      if (this.taken(id) || ids.has(id)) throw failed(`another remote section of this response already has the id "${id}"`);
      ids.add(id);
    }
    for (const id of ids) this.take(id);
    return () => this.release(ids);
  }

  /**
   * Takes the ids in nodes the host wrote itself, with what `ctx.section()` or `remote.view()` returned among them. There
   * is no fallback to show in place of an id that comes again, so that node goes without one. `as`: the id a `replace` is
   * for, which its node has to have.
   */
  own<T extends Source>(out: T, as?: string): T {
    if (!isNode(out)) return out;
    let n: SourceNode = out;
    if (as !== undefined && n.id !== as && this.isRemote(n.id ?? as)) n = { ...n, id: as };
    if (this.isRemote(n.id)) {
      if (this.taken(n.id)) {
        this.logger.error(`two nodes of one response have the remote id "${n.id}": the second is sent without it`);
        n = { ...n };
        delete n.id;
      } else this.take(n.id);
    }
    return mapChildren(n, (c) => this.own(c)) as T;
  }

  /** `own` for the ops of a batch, in their order: an id is free again once an op took away the node that had it. */
  ownOps(ops: SourceOp[]): SourceOp[] {
    // Of each id the batch puts in the page, the id around it, and the other way round.
    const around = new Map<string, string | undefined>();
    const inside = new Map<string | undefined, string[]>();
    const put = (id: string, parent: string | undefined): void => {
      around.set(id, parent);
      const list = inside.get(parent);
      if (list) list.push(id);
      else inside.set(parent, [id]);
    };
    const place = (n: Source | undefined, parent: string | undefined): void => {
      if (!isNode(n)) return;
      if (n.id !== undefined) put(n.id, parent);
      const p = n.id ?? parent;
      for (const c of n.children ?? []) place(c, p);
      for (const s in n.slots) for (const c of n.slots[s]!) place(c, p);
      place(n.fallback, p);
    };
    const gone = (ids: string[]): void => {
      for (let id = ids.pop(); id !== undefined; id = ids.pop()) {
        const list = inside.get(id);
        inside.delete(id);
        around.delete(id);
        this.release([id]);
        for (const c of list ?? []) if (around.get(c) === id) ids.push(c);
      }
    };
    return ops.map((o) => {
      switch (o.op) {
        case "insert": {
          const nodes = o.nodes.map((n) => this.own(n));
          for (const n of nodes) place(n, o.parent);
          return { ...o, nodes };
        }
        case "replace": {
          const parent = o.id === undefined ? undefined : around.get(o.id);
          if (o.id !== undefined) gone([o.id]);
          const node = this.own(o.node, o.id);
          place(o.id !== undefined && isNode(node) ? { ...node, id: o.id } : node, parent);
          return { ...o, node };
        }
        case "root": {
          gone([...around.keys()]);
          if (o.node === null) return o;
          const node = this.own(o.node);
          place(node, undefined);
          return { ...o, node };
        }
        case "remove":
          gone([o.id]);
          return o;
        case "move":
          if (around.has(o.id)) put(o.id, o.parent);
          return o;
        default:
          return o;
      }
    });
  }
}

/**
 * Whether `path` is a platform path (sections §8.3): it has at most 2,048 bytes, starts with a single `/`, holds
 * no `#`, `\\`, or control character, and no segment of it is `.` or `..`, percent-encoded or not, so the host's requests never leave the
 * platform's base URL.
 */
export function isPlatformPath(path: string): boolean {
  if (path.length > MAX_PATH || utf8.encode(path).length > MAX_PATH) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\u0000-\u001f\u007f]/.test(path)) return false;
  const q = path.indexOf("?");
  let decoded: string;
  try {
    decoded = decodeURIComponent(q < 0 ? path : path.slice(0, q));
  } catch {
    return false;
  }
  return !decoded.split(/[/\\]/).some((s) => s === "." || s === "..");
}

/** Splits the `sectionId` of a forwarded event into the platform path and the platform's own sectionId (sections §8.3). */
export function splitSectionId(sectionId: string | undefined): { path: string; sectionId?: string } {
  if (typeof sectionId !== "string") throw invalid("a remote event carries its platform path in sectionId, and this one has none");
  const hash = sectionId.indexOf("#");
  const path = hash < 0 ? sectionId : sectionId.slice(0, hash);
  if (!isPlatformPath(path)) throw invalid(`"${path}" isn't a platform path (sections §8.3)`);
  return hash < 0 ? { path } : { path, sectionId: sectionId.slice(hash + 1) };
}

const invalid = (message: string) => new ViewdatError("invalid_request", { status: 400, message });

// ── What a request's remote sections add (sections §8.1) ────────────────────

/** Collected on the request context while sections render; merged into the response once they have. */
export interface RemoteSink {
  /** State and channels not yet in the response: taken by `withSinkOps`/`withSink`. */
  state: Record<string, Json>;
  channels: Set<string>;
  noStore: boolean;
  /** The smallest `max-age` of the platform answers; 0 for `no-cache` or none. Undefined until one was loaded. */
  maxAge: number | undefined;
  varies: Set<Dimension>;
  /** What the platform answers loaded so far come to. */
  size: Size;
}

/** The request context's sink, set only in apps with remotes (shared by the copies each section's context is made from). */
export const REMOTE_SINK = Symbol("viewdat.remoteSink");

export const newSink = (): RemoteSink => ({
  state: {},
  channels: new Set(),
  noStore: false,
  maxAge: undefined,
  varies: new Set(),
  size: noSize(),
});

/** Whether a sink holds anything for the response's caching. */
export const sinkUsed = (s: RemoteSink | undefined): s is RemoteSink => s !== undefined && (s.maxAge !== undefined || s.noStore || s.varies.size > 0);

/** Whether a platform answer in the sink was for one visitor only. */
export const sinkPersonal = (s: RemoteSink): boolean => s.noStore || s.varies.has("user");

/** Takes the state and channels a sink holds, so each goes into the response once. */
function takeSink(s: RemoteSink): { state: Record<string, Json>; channels: string[] } {
  const taken = { state: s.state, channels: [...s.channels] };
  s.state = {};
  s.channels = new Set();
  return taken;
}

/**
 * Appends what a sink holds to the ops of an event answer, published batch, or deferred part: its state, then its
 * channels. `ops` itself is returned when there is nothing to add.
 */
export function withSinkOps(ops: SourceOp[], s: RemoteSink | undefined): SourceOp[] {
  if (!s || (!s.channels.size && !hasKeys(s.state))) return ops;
  const { state, channels } = takeSink(s);
  const out = [...ops];
  if (hasKeys(state)) out.push({ op: "setState", values: state } as SourceOp);
  for (const channel of channels) out.push({ op: "subscribe", channel } as SourceOp);
  return out;
}

/** Merges a sink's state and channels into a document (the document's own keys win). */
export function withSink<D extends { state?: Record<string, any>; channels?: string[] }>(doc: D, s: RemoteSink | undefined): D {
  if (!s || (!s.channels.size && !hasKeys(s.state))) return doc;
  const { state, channels } = takeSink(s);
  const out = { ...doc };
  if (hasKeys(state)) out.state = { ...state, ...doc.state };
  const own = doc.channels ?? [];
  const added = channels.filter((c) => !own.includes(c));
  if (added.length) out.channels = [...own, ...added];
  return out;
}

const hasKeys = (o: object): boolean => {
  for (const _ in o) return true;
  return false;
};

/** `Vary` headers of a platform answer, as the dimensions they vary on. */
const HEADER_DIMENSION: Record<string, Dimension> = {
  "viewdat-locale": "locale",
  "viewdat-timezone": "timezone",
  "viewdat-platform": "platform",
  "viewdat-catalog": "catalog",
  authorization: "user",
  cookie: "user",
};

/** Folds a platform answer's caching into the sink: no more shareable than the platform's answer to the headers `sent`. */
function noteCaching(sink: RemoteSink, headers: Headers, sent: Record<string, string>): void {
  const custom = new Set(Object.keys(sent).map((h) => h.toLowerCase()));
  // Every response of the host's varies on the protocol itself.
  custom.delete("viewdat-protocol");
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  const directives = cc.split(",").map((d) => d.trim().split("=")[0]);
  if (directives.includes("no-store")) sink.noStore = true;
  if (directives.includes("private")) sink.varies.add("user");
  const m = /(?:^|,)\s*max-age=(\d+)/.exec(cc);
  const age = directives.includes("no-cache") || !m ? 0 : Number(m[1]);
  sink.maxAge = sink.maxAge === undefined ? age : Math.min(sink.maxAge, age);
  for (const h of (headers.get("vary") ?? "").split(",")) {
    const name = h.trim().toLowerCase();
    const d = HEADER_DIMENSION[name];
    if (d) sink.varies.add(d);
    // Nothing the host could name covers it: no cache may share the response.
    else if (name === "*") sink.noStore = true;
    else if (custom.has(name)) sink.varies.add("user");
  }
}

/** The host's `Cache-Control` value after its remote sections (sections §8.1). */
export function mergedCache(cache: string | undefined, sink: RemoteSink): string | undefined {
  if (sink.noStore) return "no-store";
  // Without an answer (the visitor's app doesn't have the part), there is nothing to cap it by.
  if (!cache || sink.maxAge === undefined) return cache;
  const limit = sink.maxAge;
  if (limit === 0) return undefined; // the platform's answer is revalidated every time: so is the host's
  return cache.replace(/\b(s-maxage|max-age)=(\d+)/gi, (_, k: string, n: string) => `${k}=${Math.min(Number(n), limit)}`);
}

// ── The remote ──────────────────────────────────────────────────────────────

interface RemoteHost {
  /** The host's catalog, for the part version (catalog-format §4). */
  catalog: { name: string; version: number; parts?: Record<string, Record<number, number>> };
}

/** What a remote reads from a request context. */
type RemoteCtx = { client: ClientInfo<any>; [REMOTE_SINK]?: RemoteSink };

/** A platform registered with `app.remote(ns, options)` (sections §8). */
export class Remote<C = any> {
  readonly baseUrl: string;
  /** @internal */
  constructor(
    readonly ns: string,
    private readonly options: RemoteOptions<C>,
    private readonly host: RemoteHost,
  ) {
    if (!REMOTE_NAMESPACE.test(ns)) throw new Error(`remote "${ns}": a namespace is a lowercase name (a-z, 0-9, -)`);
    if (!/^https?:\/\//.test(options.baseUrl)) throw new Error(`remote "${ns}": baseUrl must be an http(s) URL`);
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
  }

  /**
   * Loads the platform view at `path` and returns it as the section's output (sections §8.1), or null when there is
   * nothing to show: the platform view is empty, or the visitor's app doesn't have the platform's catalog part.
   */
  async view(ctx: C, path: string): Promise<SourceNode | null> {
    // What the host's response varies on comes from the platform's answer (its `Vary`), not from what is forwarded.
    const c = unguarded(ctx) as unknown as RemoteCtx;
    if (!isPlatformPath(path)) throw new Error(`remote "${this.ns}": "${path}" isn't a platform path (sections §8.3)`);
    const headers = await this.headers(c);
    const sink = c[REMOTE_SINK];
    if (!headers) {
      // Another version of the app may have the part.
      sink?.varies.add("catalog");
      return null;
    }
    const res = await this.request(path, { method: "GET", headers: { ...headers, Accept: CONTENT_TYPE } });
    if (res.status !== 200 && res.status !== 204) {
      await res.body?.cancel();
      throw failed(`GET ${path} answered ${res.status}`);
    }
    // Only an answer that is shown counts: a failure's fallback is the host's own.
    if (res.status === 204) {
      if (sink) noteCaching(sink, res.headers, headers);
      return null;
    }
    const doc = await json(res, `GET ${path}`);
    if (!isObj(doc) || !("root" in doc)) throw failed(`GET ${path} answered something that isn't a document`);
    // Events post to the path the platform says the view is at, which must be a platform path too.
    const at = typeof doc.path === "string" ? doc.path : path;
    if (!isPlatformPath(at)) throw failed(`GET ${path} answered a document whose path "${at}" isn't a platform path`);
    const size = noSize();
    const rewritten = new Rewriter(this.ns, at).document(doc, size);
    if (doc.root !== null && rewritten.root === null) throw failed(`GET ${path} answered a document whose root isn't a node`);
    if (sink) {
      // Checked before anything is kept: a view that is too much leaves the page's other sections their room.
      const total = { nodes: sink.size.nodes + size.nodes, bytes: sink.size.bytes + size.bytes };
      const channels = new Set([...sink.channels, ...rewritten.channels]);
      checkSize(total);
      checkChannels(channels);
      sink.size = total;
      sink.channels = channels;
      noteCaching(sink, res.headers, headers);
      for (const k in rewritten.state) if (!(k in sink.state)) sink.state[k] = rewritten.state[k]!;
    }
    return rewritten.root;
  }

  /** The headers of every request to the platform, or null when the visitor's app doesn't have its part. */
  private async headers(c: RemoteCtx): Promise<Record<string, string> | null> {
    const client = c.client;
    const version = partVersion(this.host.catalog, this.options.part, client.catalog.version);
    if (version === undefined) return null;
    const out: Record<string, string> = { "Viewdat-Protocol": client.protocol, "Viewdat-Catalog": `${this.options.part}@${version}` };
    if (client.platform !== undefined) out["Viewdat-Platform"] = client.platform;
    if (client.appVersion !== undefined) out["Viewdat-App-Version"] = client.appVersion;
    if (client.locale !== undefined) out["Viewdat-Locale"] = client.locale;
    if (client.timezone !== undefined) out["Viewdat-Timezone"] = client.timezone;
    return { ...out, ...(await this.options.headers?.(c as unknown as C)) };
  }

  /** A request to platform path `path`. Redirects aren't followed: the visitor's token stays with the platform. */
  private async request(path: string, init: RequestInit): Promise<Response> {
    const url = this.baseUrl + path;
    try {
      return await (this.options.fetch ?? fetch)(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(this.options.timeout ?? REMOTE_TIMEOUT_MS) });
    } catch (e) {
      throw failed(`${init.method} ${path} failed: ${(e as Error)?.message ?? e}`, e);
    }
  }

  /**
   * Forwards an event of this remote (`ns/event`) to the platform and answers with its ops, rewritten (sections §8.3).
   * Errors are thrown as the platform answered them, with a status that says nothing about the host itself
   * (`errorStatus`). A `401` refuses the host's credentials, which is the host's failure (`502 remote_failed`).
   * @internal
   */
  async forward(
    ctx: C,
    req: { event: string; args?: Record<string, Json>; sealed?: string; state?: Record<string, Json>; sectionId?: string },
    idempotencyKey: string | undefined,
  ): Promise<SourceOp[]> {
    const c = ctx as unknown as RemoteCtx;
    const where = splitSectionId(req.sectionId);
    const headers = await this.headers(c);
    if (!headers)
      throw new ViewdatError("unknown_event", {
        status: 400,
        message: `event "${req.event}": this app version doesn't have the catalog part "${this.options.part}"`,
      });
    const prefix = `${this.ns}/`;
    const state: Record<string, Json> = {};
    for (const k in req.state) if (k.startsWith(prefix)) state[k.slice(prefix.length)] = req.state[k]!;
    const body: Record<string, unknown> = { event: req.event.slice(prefix.length), state };
    if (req.sealed !== undefined) body.sealed = req.sealed;
    else if (req.args !== undefined) body.args = req.args;
    if (where.sectionId !== undefined) body.sectionId = where.sectionId;
    const res = await this.request(where.path, {
      method: "POST",
      headers: {
        ...headers,
        Accept: CONTENT_TYPE,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Viewdat-Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      await res.body?.cancel();
      throw failed(`POST ${where.path}: the platform refused the host's credentials (401)`);
    }
    // Some runtimes answer a redirect that isn't followed with status 0.
    if (res.status < 200 || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel();
      throw failed(`POST ${where.path} answered a redirect (${res.status}), which isn't followed`);
    }
    const answer = await json(res, `POST ${where.path} (${res.status})`);
    const list = isObj(answer) && Array.isArray(answer.ops) ? answer.ops : undefined;
    const rw = new Rewriter(this.ns, where.path);
    if (res.ok) {
      if (!list) throw failed(`POST ${where.path} answered without ops`);
      return rw.batch(list);
    }
    // The platform's error is answered as it is: malformed ops of it are left out.
    let ops = list?.slice(0, MAX_OPS).flatMap((o) => {
      try {
        return rw.ops([o]);
      } catch {
        return [];
      }
    });
    if (ops) {
      try {
        ops = rw.fits(ops);
      } catch {
        ops = [];
      }
    }
    const error = isObj(answer) && isObj(answer.error) ? answer.error : {};
    throw new ViewdatError(typeof error.code === "string" ? error.code : `http_${res.status}`, {
      status: errorStatus(res.status),
      message: typeof error.message === "string" ? error.message : `the platform answered ${res.status}`,
      ...(ops ? { ops } : {}),
    });
  }

  /**
   * Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's channel and ops to publish.
   * @internal
   */
  async receiveBatch(signature: string | null, body: string): Promise<{ channel: string; ops: SourceOp[] }> {
    if (!(await verifySignature(signature, body, this.options.publishKeys ?? []))) {
      throw new ViewdatError("invalid_signature", { status: 401, message: "the batch isn't signed with a key of this remote, or the signature is too old" });
    }
    let batch: unknown;
    try {
      batch = JSON.parse(body);
    } catch {
      throw invalid("the batch isn't JSON");
    }
    if (!isObj(batch) || typeof batch.channel !== "string" || !Array.isArray(batch.ops)) throw invalid("a batch is { channel, ops, path? }");
    const channel = `${this.ns}/${batch.channel}`;
    if (!validChannel(channel)) throw invalid(`the channel "${channel}" is longer than 256 characters`);
    const path = batch.path === undefined ? "/" : batch.path;
    if (typeof path !== "string" || !isPlatformPath(path)) throw invalid(`"${path}" isn't a platform path (sections §8.3)`);
    try {
      return { channel, ops: new Rewriter(this.ns, path).batch(batch.ops) };
    } catch (e) {
      throw invalid(`the batch's ops: ${(e as Error).message}`);
    }
  }
}

/**
 * The status an event's error is answered with. Those about the event itself are the platform's; any other `4xx` is
 * `422`, since a client takes some of them to be about the host (`403` its session, `426` the app's version); the rest is `502`.
 */
function errorStatus(status: number): number {
  if ([400, 404, 409, 422, 429, 503].includes(status)) return status;
  return status >= 400 && status < 500 ? 422 : 502;
}

/** How long a request to a platform may take by default, in ms. */
const REMOTE_TIMEOUT_MS = 10_000;

const failed = (message: string, cause?: unknown) => new ViewdatError("remote_failed", { status: 502, message, cause });

/** A platform answer's JSON body, or `remote_failed`. */
async function json(res: Response, what: string): Promise<unknown> {
  const bytes = await body(res, what);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw failed(`${what} answered something that isn't JSON`);
  }
}

/** The largest platform answer read: 16 MiB, as in the other SDKs. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

/** A platform answer's body, read only up to `MAX_ANSWER_BYTES` (after decompression). */
async function body(res: Response, what: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  try {
    for (let r = await reader?.read(); r && !r.done; r = await reader!.read()) {
      size += r.value.length;
      if (size > MAX_ANSWER_BYTES) break;
      chunks.push(r.value);
    }
  } catch {
    throw failed(`${what}: the answer broke off`);
  }
  if (size > MAX_ANSWER_BYTES) {
    void reader!.cancel().catch(() => {});
    throw failed(`${what}: the answer is larger than ${MAX_ANSWER_BYTES} bytes`);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ── Signatures (sections §8.4) ──────────────────────────────────────────────

const SIGNATURE_WINDOW_S = 300;
const enc = new TextEncoder();
/** Each key's imported HMAC key, imported once. */
const imported = new WeakMap<RemoteKey, Promise<CryptoKey>>();

function cryptoKey(key: RemoteKey): Promise<CryptoKey> {
  let k = imported.get(key);
  if (!k) imported.set(key, (k = crypto.subtle.importKey("raw", enc.encode(key.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])));
  return k;
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function fromBase64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
  } catch {
    return null; // not a base64 length
  }
}

/** `Viewdat-Signature` for a forwarded batch: `t=<unix seconds>,k=<kid>,v1=<base64url HMAC-SHA256 of "t.body">`. */
export async function signBatch(body: string, key: RemoteKey, now = Date.now()): Promise<string> {
  const t = Math.floor(now / 1000);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await cryptoKey(key), enc.encode(`${t}.${body}`)));
  return `t=${t},k=${key.kid},v1=${base64url(sig)}`;
}

/** Whether `header` signs `body` with one of `keys`, within 300 seconds of now (compared in constant time). */
export async function verifySignature(header: string | null, body: string, keys: readonly RemoteKey[], now = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = /^\d{1,15}$/.test(parts.t ?? "") ? Number(parts.t) : Number.NaN;
  const key = keys.find((k) => k.kid === parts.k);
  if (!key || !(Math.abs(now / 1000 - t) <= SIGNATURE_WINDOW_S) || typeof parts.v1 !== "string") return false;
  const sig = fromBase64url(parts.v1);
  return sig !== null && crypto.subtle.verify("HMAC", await cryptoKey(key), sig, enc.encode(`${t}.${body}`));
}

/** Whether a forward target takes `channel`: listed by name, or by a prefix ending in `*`. */
export function takesChannel(target: ForwardTarget, channel: string): boolean {
  if (!target.channels) return true;
  return target.channels.some((p) => (p.endsWith("*") ? channel.startsWith(p.slice(0, -1)) : p === channel));
}
