/** Rewriting a platform's output into the remote's namespace, within limits (sections §8.2). */
import type { Action, Json } from "@viewdat/protocol";
import { OPTIMISTIC, sendsEvent } from "../encode.js";
import { ViewdatError } from "../errors.js";
import { validChannel } from "../routes.js";
import type { SourceNode, SourceOp } from "../types.js";

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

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

/** What a platform's output comes to. */
export interface Size {
  nodes: number;
  bytes: number;
}
export const noSize = (): Size => ({ nodes: 0, bytes: 0 });

/** What the host keeps of a platform's document. */
export interface RewrittenDocument {
  /** Null for an empty view, or a root that isn't a node. */
  root: SourceNode | null;
  state: Record<string, Json>;
  channels: string[];
  size: Size;
}

/** Rewrites platform output into namespace `ns`, for actions that post to platform path `path`. */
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

  /** The ops of an error answer: malformed ones are left out, and all of them when together they are too much. */
  salvage(list: readonly unknown[]): SourceOp[] {
    const ops = list.slice(0, MAX_OPS).flatMap((o) => {
      try {
        return this.ops([o]);
      } catch {
        return [];
      }
    });
    try {
      return this.fits(ops);
    } catch {
      return [];
    }
  }

  /** `ops` themselves (rewritten ones), refused past the limits. */
  private fits(ops: SourceOp[]): SourceOp[] {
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
   * A document's root, state, and channels. What a client would refuse the whole page for is refused here: a duplicate
   * id, a reference in `state`, or too much of anything.
   */
  document(doc: Obj): RewrittenDocument {
    checkDepth(doc, "a document");
    const state = isObj(doc.state) ? (this.values(doc.state) as Record<string, Json>) : {};
    // Also as the client will read it: putting a key in the namespace can make a literal an ordinary object.
    for (const values of [doc.state, state]) if (isObj(values)) for (const k in values) checkPlain(values[k]);
    const channels = doc.channels === undefined ? [] : this.channels(doc.channels);
    const root = this.node(doc.root);
    const size = noSize();
    if (root) measure(root, size, new Set());
    size.bytes = bytesOf({ root, state, channels });
    checkSize(size);
    return { root, state, channels, size };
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

export function checkSize(size: Size): void {
  if (size.nodes > MAX_NODES) throw tooLarge(`${MAX_NODES} nodes`);
  if (size.bytes > MAX_BYTES) throw tooLarge(`${MAX_BYTES} bytes`);
}

export function checkChannels(channels: ReadonlySet<string>): void {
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

/** A platform's failure, as the host answers it. */
export const failed = (message: string, cause?: unknown) => new ViewdatError("remote_failed", { status: 502, message, cause });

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
