import type { Action, Json, Op } from "@viewdat/protocol";
import type { z } from "zod";
import { ViewdatError, type Logger } from "./errors.js";
import {
  isDeferRef,
  isNode,
  isSectionRef,
  type DeferRef,
  type OpList,
  type SectionRef,
  type Source,
  type SourceDocument,
  type SourceOp,
  type SourceNode,
  toOps,
} from "./types.js";
import type { RemoteIds } from "./remote.js";
import { mapChildren, mapSame, walk } from "./walk.js";

/** Context dimensions a section's (or view's) output may depend on (sections §2, http.md §7). */
export type Dimension = "locale" | "timezone" | "catalog" | "platform" | "user";

export interface SectionDef<Ctx = any, P = any> {
  params?: z.ZodType<P, any>;
  varies?: Dimension[];
  meta?: Record<string, Json>;
  /** One node, or null to show nothing (sections §2). */
  render(ctx: Ctx, params: P): Source | null | Promise<Source | null>;
}

export interface ExpandEnv {
  sections: ReadonlyMap<string, SectionDef>;
  dev: boolean;
  logger: Logger;
  /** The render context for a section instance; `sectionId` is the innermost reference id, and `ctx.section` continues from `depth`. */
  ctx(sectionId: string | undefined, depth: number): unknown;
  /**
   * Development only (http.md §7): wraps the context a render receives so that reading a dimension outside `declared`
   * fails with `undeclared_varies`. Absent in production, which does no tracking.
   */
  guard?: (ctx: unknown, declared: readonly Dimension[] | undefined, what: string) => unknown;
  /**
   * Failures without a fallback are removed and logged even in development
   * (channel expansion never fails a message, streaming §2.2.2).
   */
  lenient?: boolean;
  /**
   * Called with the `varies` of every section this expansion renders, nested
   * ones included; an unregistered or failing section reports every dimension.
   * Channel fan-out uses it to check that a variant's output may be shared.
   */
  track?: (varies: readonly Dimension[]) => void;
  /**
   * A published batch has no view path to seal for: a section whose own output holds a `seal: true` action
   * fails as `render_failed` (protocol §7.3.1).
   */
  noSeal?: boolean;
  /** How `defer` parts are handled. Default: awaited inline with a 30 s timeout. */
  defer?: DeferEnv;
  /** Apps with remotes: the remote ids the response shows. `ctx.section` has none: its node's are taken where it is put. */
  ids?: RemoteIds;
  /** Stamp `$src` on the expansions of a source document's references (sections §3.1): development and the whole-document preview. */
  src?: boolean;
}

export interface DeferEnv {
  /** Default timeout of a deferred render, in ms. */
  timeout: number;
  /**
   * Progressive responses: called for each defer met while expanding; the
   * placeholder goes into the tree and the part is rendered separately. Without
   * it, defers are awaited inline (streaming §1.3).
   */
  collect?: (d: DeferRef, sectionId: string | undefined, depth: number) => void;
  /** Aborts every deferred render (the response was cancelled). */
  signal?: AbortSignal;
}

/** Default timeout of a deferred render (streaming §1.3). */
export const DEFAULT_DEFER_TIMEOUT = 30_000;

/** Every context dimension, in canonical order. */
export const ALL_DIMENSIONS: readonly Dimension[] = ["locale", "timezone", "platform", "catalog", "user"];

/** A reference in the source is depth 1; a reference in its output depth 2; ... (sections §3). */
export const MAX_SECTION_DEPTH = 8;

type Maybe<T> = T | Promise<T>;
const isPromise = (v: unknown): v is Promise<unknown> => typeof (v as Promise<unknown> | null)?.then === "function";

/**
 * Expands every section reference in a document (sections §3): siblings
 * concurrently with order preserved, recursively to depth 8, ids inherited,
 * failures replaced by their fallback, removed (production), or thrown
 * (development, as a ViewdatError with code `unknown_section`,
 * `invalid_params`, `render_failed`, or `section_depth_exceeded`). Subtrees without
 * references are returned as-is, synchronously; nothing is mutated.
 */
export async function expandDocument<D extends SourceDocument>(doc: D, env: ExpandEnv): Promise<D> {
  if (doc.root === null) return doc; // an empty view (protocol §2.1)
  const source = env.ids ? env.ids.own(doc.root) : doc.root;
  const root = await expandOrNothing(source, 0, undefined, env, env.src ? "root" : undefined);
  // A root section with nothing to show makes the view empty (sections §2).
  if (root === NOTHING) return { ...doc, root: null };
  if (!root) throw new ViewdatError("render_failed", { status: 500, message: "the document root section failed and has no fallback" });
  return root === doc.root ? doc : { ...doc, root };
}

/** Expands references in `replace.node`, `root.node`, and `insert.nodes`. Ops left empty are dropped (a `root` op's `null` is kept). */
export async function expandOps(list: OpList, env: ExpandEnv): Promise<SourceOp[]> {
  const source = toOps(list);
  const ops = env.ids ? env.ids.ownOps(source) : source;
  const out = await Promise.all(
    ops.map((o): Maybe<SourceOp | null> => {
      if (o.op === "replace" || (o.op === "root" && o.node !== null)) {
        const r = expandOrNothing(o.node!, 0, undefined, env, undefined, o.op === "replace" ? o.id : undefined);
        const done = (node: Expanded): SourceOp | null => {
          if (node === null) return null; // failed and removed (production)
          if (node !== NOTHING) {
            if (o.op === "replace" && !isNode(o.node)) node = named(node, o.id, env);
            return node === o.node ? o : { ...o, node };
          }
          // A section with nothing to show now takes away what it showed (sections §2).
          if (o.op === "root") return { op: "root", node: null };
          return o.id !== undefined ? { op: "remove", id: o.id, ifExists: true } : null;
        };
        return isPromise(r) ? r.then(done) : done(r);
      }
      if (o.op === "insert") {
        const r = expandList(o.nodes, 0, undefined, env);
        const done = (nodes: Source[]) => (nodes.length === 0 ? null : nodes === o.nodes ? o : { ...o, nodes });
        return isPromise(r) ? r.then(done) : done(r);
      }
      return o;
    }),
  );
  return out.filter((o): o is SourceOp => o !== null);
}

/**
 * Expands one reference and returns its node. Unlike in-tree expansion, a
 * failure without a fallback always throws (this backs `ctx.section`).
 */
export function expandOne(ref: SectionRef, env: ExpandEnv, sectionId: string | undefined, depth: number): Promise<SourceNode> {
  // Its ids are claimed with the output that shows it.
  const { ids: _, ...rest } = env;
  return expandRef(ref, depth, sectionId, rest, true) as Promise<SourceNode>; // strict: a node, or it throws
}

/**
 * `path` is where `src` sits for `$src` (sections §3.1): defined only while expanding a source document's references and
 * the output of those, so everything else (event ops, deferred parts, `ctx.section`) passes undefined and gets no `$src`.
 * `as`: see `named`.
 */
function expandSource(src: Source, depth: number, sid: string | undefined, env: ExpandEnv, path?: string, as?: string): Maybe<SourceNode | null> {
  if (isSectionRef(src)) return expandRef(src, depth + 1, sid, env, false, path, as).then(orNull);
  if (isDeferRef(src)) return expandDefer(src, depth, sid, env);
  return expandNode(src as SourceNode, depth, sid, env, path);
}

/**
 * A section with nothing to show (sections §2), as `expandRef` reports it: in a list or a fallback it is left out like
 * a removed failure, but a document root becomes empty, a `replace` a `remove`, and a reference to it shows nothing.
 */
const NOTHING: unique symbol = Symbol("nothing");
type Expanded = SourceNode | null | typeof NOTHING;
const orNull = (n: Expanded): SourceNode | null => (n === NOTHING ? null : n);

/** `expandSource`, telling a section with nothing to show apart from a failure. */
function expandOrNothing(src: Source, depth: number, sid: string | undefined, env: ExpandEnv, path?: string, as?: string): Maybe<Expanded> {
  return isSectionRef(src) ? expandRef(src, depth + 1, sid, env, false, path, as) : expandSource(src, depth, sid, env, path);
}

/** `path.key`; the empty path (the output root of a section) has no prefix. */
const at = (path: string | undefined, key: string | number): string | undefined => (path === undefined ? undefined : path === "" ? `${key}` : `${path}.${key}`);

// ── Deferred parts (streaming §1.3) ─────────────────────────────────────────

function expandDefer(d: DeferRef, depth: number, sid: string | undefined, env: ExpandEnv): Maybe<SourceNode | null> {
  const collect = env.defer?.collect;
  if (!collect) return awaitDefer(d, depth, sid, env);
  collect(d, sid, depth);
  // A defer inside the placeholder has nothing to stream into: await it inline.
  return expandSource(shownAsIs(placeholderOf(d), env, d.defer), depth, sid, inlineEnv(env), undefined, d.defer);
}

/** A placeholder or a fallback: nodes the host wrote, put in the page as they are. */
const shownAsIs = <T extends Source>(n: T, env: ExpandEnv, as?: string): T => (env.ids ? env.ids.own(n, as) : n);

/** The env for content that can't stream: deferred renders, placeholders. */
export function inlineEnv(env: ExpandEnv): ExpandEnv {
  if (!env.defer?.collect) return env;
  const defer: DeferEnv = { timeout: env.defer.timeout };
  if (env.defer.signal) defer.signal = env.defer.signal;
  return { ...env, defer };
}

/** The placeholder, carrying the defer id. */
export function placeholderOf(d: DeferRef): Source {
  const p = d.placeholder;
  if (isDeferRef(p)) throw new ViewdatError("invalid_output", { status: 500, message: `defer "${d.defer}": the placeholder can't itself be deferred` });
  return withDeferId(p, d.defer) as Source;
}

function withDeferId<T extends SourceNode | SectionRef>(n: T, id: string): T {
  return n.id === undefined ? { ...n, id } : n;
}

export type DeferOutcome = { node: SourceNode } | { error: ViewdatError };

/**
 * Renders a deferred part with its timeout, then expands the output inline
 * (nested defers are awaited). The node gets the defer's id; a node with
 * another id is given the defer's id, with a warning in development.
 */
export async function resolveDefer(d: DeferRef, depth: number, sid: string | undefined, env: ExpandEnv): Promise<DeferOutcome> {
  const inline = inlineEnv(env);
  let release: (() => void) | undefined;
  try {
    let out = await runRender(d, inline.defer?.timeout ?? DEFAULT_DEFER_TIMEOUT, inline.defer?.signal);
    if (out === null || typeof out !== "object") throw deferError(d, "returned no node");
    if (isNode(out)) out = named(out, d.defer, env);
    await inline.ids?.ready();
    if (inline.defer?.signal?.aborted) throw deferError(d, "was cancelled"); // its placeholder isn't in the document
    release = inline.ids?.claim(out);
    const node = await expandSource(out, depth, sid, inline, undefined, d.defer);
    if (!node) throw deferError(d, "rendered a section that failed and has no fallback");
    return { node: withDeferId(named(node, d.defer, env), d.defer) };
  } catch (e) {
    release?.();
    return { error: e instanceof ViewdatError ? e : deferError(d, `failed: ${(e as Error)?.message ?? String(e)}`, e) };
  }
}

/** Expands a defer's fallback for its slot (id set). Null if the fallback itself failed (production). */
export function expandDeferFallback(d: DeferRef, depth: number, sid: string | undefined, env: ExpandEnv): Maybe<SourceNode | null> {
  const fb = shownAsIs(withDeferId(d.fallback as SourceNode | SectionRef, d.defer), env, d.defer);
  return expandSource(fb, depth, sid, inlineEnv(env), undefined, d.defer);
}

async function awaitDefer(d: DeferRef, depth: number, sid: string | undefined, env: ExpandEnv): Promise<SourceNode | null> {
  const r = await resolveDefer(d, depth, sid, env);
  if ("node" in r) return r.node;
  if (d.fallback !== undefined) {
    env.logger.error(`${r.error.message}; using its fallback`, r.error.cause);
    return expandDeferFallback(d, depth, sid, env);
  }
  if (env.dev && !env.lenient) throw r.error;
  env.logger.error(`${r.error.message}; removed`, r.error.cause);
  return null;
}

/**
 * What is put in place of the node `id`, by a `replace` or a deferred part, has that id, whatever its output calls it: a
 * client refuses the whole batch otherwise. One without an id gets it here only when it counts as a remote id.
 */
function named(node: SourceNode, id: string, env: ExpandEnv): SourceNode {
  if (node.id === id || (node.id === undefined && !env.ids?.isRemote(id))) return node;
  if (env.dev && node.id !== undefined) env.logger.warn(`the node put in place of "${id}" has the id "${node.id}", which was replaced`);
  return { ...node, id };
}

/** Runs a defer's render with its timeout; rejects with `render_failed` on a throw, timeout, or abort of `outer`. */
export function renderDefer(d: DeferRef, defaultTimeout: number, outer?: AbortSignal): Promise<Source> {
  return runRender(d, defaultTimeout, outer);
}

function runRender(d: DeferRef, defaultTimeout: number, outer: AbortSignal | undefined): Promise<Source> {
  const ac = new AbortController();
  const ms = d.timeout ?? defaultTimeout;
  return new Promise<Source>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => fail(deferError(d, "was cancelled"));
    const done = () => {
      if (timer !== undefined) clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    };
    const fail = (e: unknown) => {
      done();
      ac.abort(e);
      reject(e);
    };
    if (outer?.aborted) return fail(deferError(d, "was cancelled"));
    outer?.addEventListener("abort", onAbort, { once: true });
    if (Number.isFinite(ms)) timer = setTimeout(() => fail(deferError(d, `timed out after ${ms} ms`)), ms);
    Promise.resolve()
      .then(() => d.render({ signal: ac.signal }))
      .then(
        (v) => {
          done();
          resolve(v);
        },
        (e) => {
          done();
          reject(deferError(d, `threw: ${(e as Error)?.message ?? String(e)}`, e));
        },
      );
  });
}

function deferError(d: DeferRef, what: string, cause?: unknown): ViewdatError {
  return new ViewdatError("render_failed", { status: 500, message: `defer "${d.defer}" ${what}`, cause });
}

function expandList(list: Source[], depth: number, sid: string | undefined, env: ExpandEnv, path?: string): Maybe<Source[]> {
  let async = false;
  let changed = false;
  const results = list.map((s, i) => {
    const r = expandSource(s, depth, sid, env, at(path, i));
    if (isPromise(r)) async = true;
    else if (r !== s) changed = true;
    return r;
  });
  const finish = (rs: (SourceNode | null)[]) => rs.filter((n): n is SourceNode => n !== null);
  if (async) return Promise.all(results).then(finish);
  return changed ? finish(results as (SourceNode | null)[]) : list;
}

function expandNode(n: SourceNode, depth: number, sid: string | undefined, env: ExpandEnv, path?: string): Maybe<SourceNode> {
  const children = n.children ? expandList(n.children, depth, sid, env, at(path, "children")) : undefined;
  let slots: [string, Maybe<Source[]>][] | undefined;
  if (n.slots) {
    const base = at(path, "slots");
    for (const s in n.slots) (slots ??= []).push([s, expandList(n.slots[s]!, depth, sid, env, at(base, s))]);
  }
  const fallback = n.fallback ? expandSource(n.fallback, depth, sid, env, at(path, "fallback")) : undefined;

  const parts: unknown[] = [children, fallback, ...(slots?.map((s) => s[1]) ?? [])];
  const assemble = (vals: unknown[]): SourceNode => {
    const [c, f, ...s] = vals as [Source[] | undefined, SourceNode | null | undefined, ...Source[][]];
    let same = c === n.children && f === n.fallback && n.$src === undefined;
    if (slots) slots.forEach(([name], i) => (same &&= s[i] === n.slots![name]));
    if (same) return n;
    const out: SourceNode = { ...n };
    delete out.$src; // sources never carry one: production output has none, and development writes its own (protocol §3.3)
    if (c !== undefined) out.children = c;
    if (f === null) delete out.fallback;
    else if (f !== undefined) out.fallback = f;
    if (slots) out.slots = Object.fromEntries(slots.map(([name], i) => [name, s[i]!]));
    return out;
  };
  return parts.some(isPromise) ? Promise.all(parts).then(assemble) : assemble(parts);
}

async function expandRef(
  ref: SectionRef,
  depth: number,
  outerSid: string | undefined,
  env: ExpandEnv,
  strict: boolean,
  path?: string,
  as?: string,
): Promise<Expanded> {
  const sid = ref.id ?? outerSid;
  let node: Expanded;
  let release: (() => void) | undefined;
  try {
    if (depth > MAX_SECTION_DEPTH) throw sectionError("section_depth_exceeded", ref, `nested deeper than ${MAX_SECTION_DEPTH} references`);
    const def = env.sections.get(ref.section);
    if (!def) throw sectionError("unknown_section", ref, "is not registered");
    env.track?.(def.varies ?? ALL_DIMENSIONS);
    let params: unknown = ref.params ?? {};
    if (def.params) {
      const r = def.params.safeParse(params);
      if (!r.success)
        throw sectionError(
          "invalid_params",
          ref,
          `has invalid params: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
        );
      params = r.data;
    }
    let out: Source | null;
    try {
      const ctx = env.ctx(sid, depth);
      const rendered = def.render(env.guard ? env.guard(ctx, def.varies, `section "${ref.section}"`) : ctx, params);
      out = await (env.lenient ? inTime(rendered) : rendered);
    } catch (e) {
      if (e instanceof ViewdatError && e.code === "undeclared_varies") throw e;
      throw sectionError("render_failed", ref, `threw: ${(e as Error)?.message ?? String(e)}`, e);
    }
    // Nothing to show is not a failure (sections §2): no fallback, nothing in its place.
    if (out === null && !strict) return NOTHING;
    if (out === null || typeof out !== "object") throw sectionError("render_failed", ref, "returned no node");
    if (env.noSeal && holdsSeal(out))
      throw sectionError("render_failed", ref, "seals an action, which a published batch can't: it has no view path to bind (protocol §7.3.1)");
    if (as === undefined) {
      // The id it inherits below counts too.
      if (!isDeferRef(out) && out.id === undefined && env.ids?.isRemote(ref.id)) out = { ...out, id: ref.id };
    } else if (isNode(out)) out = named(out, as, env);
    release = env.ids?.claim(out);
    node = await expandOrNothing(out, depth, sid, env, path === undefined ? undefined : "", as);
  } catch (e) {
    release?.();
    env.track?.(ALL_DIMENSIONS);
    return failed(ref, e, env, strict);
  }
  if (node === NOTHING) {
    // Its output is a reference to a section with nothing to show: so has this one.
    if (strict) throw sectionError("render_failed", ref, "rendered a section with nothing to show");
    return NOTHING;
  }
  if (!node) {
    // Its output root failed (production) and was removed.
    if (ref.fallback) return shownAsIs(withId(ref.fallback, ref.id), env);
    if (strict) throw sectionError("render_failed", ref, "rendered a section that failed and has no fallback");
    return null;
  }
  if (ref.id !== undefined) {
    if (node.id === undefined) node = { ...node, id: ref.id };
    else if (node.id !== ref.id && env.dev)
      env.logger.warn(`section "${ref.section}": the output's id "${node.id}" wins; the reference id "${ref.id}" was ignored`);
    node = stampNode(node, ref.id);
  }
  if (path !== undefined) node = { ...node, $src: ref.id === undefined ? { section: ref.section, path } : { section: ref.section, ref: ref.id, path } };
  return node;
}

/** A section of a published batch may take this long: later batches of the channel wait for it (streaming §2.2.2). */
const CHANNEL_SECTION_MS = 10_000;

async function inTime<T>(rendered: T | Promise<T>): Promise<T> {
  if (!(rendered instanceof Promise)) return rendered;
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`took longer than ${CHANNEL_SECTION_MS / 1000} s`)), CHANNEL_SECTION_MS);
  });
  return Promise.race([rendered, late]).finally(() => clearTimeout(timer));
}

function failed(ref: SectionRef, e: unknown, env: ExpandEnv, strict: boolean): SourceNode | null {
  const err = e instanceof ViewdatError ? e : sectionError("render_failed", ref, String(e), e);
  if (ref.fallback) {
    env.logger.error(`${err.message} (${err.code}); using its fallback`, err.cause);
    return shownAsIs(withId(ref.fallback, ref.id), env);
  }
  if ((env.dev && !env.lenient) || strict) throw err;
  env.logger.error(`${err.message} (${err.code}); removed`, err.cause);
  return null;
}

function sectionError(code: string, ref: SectionRef, what: string, cause?: unknown): ViewdatError {
  const name = `section "${ref.section}"${ref.id ? ` (id "${ref.id}")` : ""}`;
  return new ViewdatError(code, { status: 500, message: `${name} ${what}`, cause });
}

const withId = (n: SourceNode, id: string | undefined): SourceNode => {
  const f = dropSrc(n);
  return id !== undefined && f.id === undefined ? { ...f, id } : f;
};

/** A fallback is used as written, minus any stale `$src` in it (sections §3.1); copies only the nodes that had one. */
function dropSrc(n: SourceNode): SourceNode {
  let out: SourceNode | undefined;
  if (n.$src !== undefined) {
    out = { ...n };
    delete out.$src;
  }
  const kids = n.children && dropSrcList(n.children as SourceNode[]);
  if (kids !== n.children) (out ??= { ...n }).children = kids;
  if (n.slots) {
    for (const k in n.slots) {
      const list = dropSrcList(n.slots[k] as SourceNode[]);
      if (list !== n.slots[k]) {
        out ??= { ...n };
        out.slots = { ...(out.slots === n.slots ? n.slots : out.slots), [k]: list };
      }
    }
  }
  return out ?? n;
}

function dropSrcList(list: SourceNode[]): SourceNode[] {
  let out: SourceNode[] | undefined;
  list.forEach((c, i) => {
    const d = typeof c === "object" && c !== null && "type" in c ? dropSrc(c) : c;
    if (d !== c) (out ??= list.slice())[i] = d;
  });
  return out ?? list;
}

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

/** Whether a tree holds a sealing action. A section reference counts for its fallback only: its rendering is checked when it expands. */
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
