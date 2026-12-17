import {
  createElement,
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useContext,
  useRef,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import type { BoolOrRef, EnvKey, Json, Node as RNode, Value } from "@viewdat/protocol";
import type { Env } from "@viewdat/client";
import { collectRefKeys, resolve, truthy, type ViewStore, type StateReader } from "@viewdat/client/internal";
import { EditorContext, useViewdatContext, useViewContext, type EditorSeam, type ViewContextValue } from "./context.js";
import { hiddenIn } from "./env.js";
import { actionHref } from "./href.js";
import type { Runtime } from "./runtime.js";
import type { NodeInfo } from "./types.js";

/**
 * The fine-grained renderer (architecture: "Rendering model").
 *
 * - A node with an `id` renders through `NodeById`, which subscribes to that
 *   id. Its parent passes only the id, so the parent re-rendering never
 *   re-renders it (memo).
 * - A node without an `id` renders through `NodeByValue`; its parent passes
 *   the node object, which keeps its identity unless its subtree changed.
 * - Each node subscribes to exactly the state keys its `props`/`visible` read
 *   and re-resolves only when one of them changes.
 * - Ops copy a node's ancestors (copy-on-write), so an ancestor is notified
 *   too. Its snapshot stays the previous object while its own fields and its
 *   children's keys are unchanged ("shell"), so it doesn't re-render.
 */

const EMPTY_LIST: ReactNode[] = [];
const EMPTY_OBJ: Readonly<Record<string, never>> = Object.freeze({});
const noop = () => {};

// ── Shell comparison ──

/**
 * An id'd child renders itself (by id), so only its id matters here. An
 * id-less child renders from the object its parent passes, so it must render
 * the same: compared recursively (its id'd descendants again by id only).
 */
function sameChild(a: RNode, b: RNode): boolean {
  if (a === b) return true;
  if (a.id !== undefined || b.id !== undefined) return a.id === b.id;
  return sameShell(a, b);
}

function sameList(a: RNode[] | undefined, b: RNode[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameChild(a[i]!, b[i]!)) return false;
  return true;
}

/** True when `b` renders exactly like `a` at this level (children by key). */
function sameShell(a: RNode, b: RNode): boolean {
  if (a.type !== b.type || a.props !== b.props || a.on !== b.on || a.visible !== b.visible) return false;
  if (a.fallback !== b.fallback && !(a.fallback && b.fallback && sameChild(a.fallback, b.fallback))) return false;
  if (!sameList(a.children, b.children)) return false;
  if (a.slots === b.slots) return true;
  const as = a.slots ?? EMPTY_OBJ;
  const bs = b.slots ?? EMPTY_OBJ;
  let n = 0;
  for (const k in as) {
    n++;
    if (!sameList(as[k], bs[k])) return false;
  }
  for (const _ in bs) n--;
  return n === 0;
}

/**
 * A getSnapshot that returns the previous node while the shell is unchanged (within one store). A `replace` is a
 * change even when the new node looks the same: its component remounts.
 */
function useShellSnapshot(store: ViewStore, read: () => RNode | undefined): () => RNode | undefined {
  const last = useRef<{ store: ViewStore; node: RNode | undefined; instance: object | undefined }>({ store, node: undefined, instance: undefined });
  return () => {
    const n = read();
    const l = last.current.store === store ? last.current.node : undefined;
    if (n === l) return l;
    const instance = n && store.instanceOfNode(n);
    if (n && l && instance === last.current.instance && sameShell(l, n)) return l;
    last.current = { store, node: n, instance };
    return n;
  };
}

// ── State references ──

interface Resolved {
  props: Record<string, Json>;
  visible: boolean;
}

interface ResolveCache {
  props: Record<string, Value> | undefined;
  visible: BoolOrRef | undefined;
  values: (Json | undefined)[];
  envValues: readonly unknown[];
  out: Resolved;
}

const NO_ENV_KEYS: readonly EnvKey[] = Object.freeze([]);
const NO_ENV: Env = Object.freeze({});

const NO_PROPS: Record<string, Json> = Object.freeze({}) as Record<string, Json>;

/** A prop that resolves to null is absent (protocol §3): components never receive null props. */
function withoutNulls(props: Record<string, Json>): Record<string, Json> {
  for (const k in props) {
    if (props[k] === null) {
      const out: Record<string, Json> = {};
      for (const k2 in props) if (props[k2] !== null) out[k2] = props[k2]!;
      return out;
    }
  }
  return props;
}

function resolveNode(
  cache: { current: ResolveCache | null },
  props: Record<string, Value> | undefined,
  visible: BoolOrRef | undefined,
  keys: readonly string[],
  read: StateReader,
  envKeys: readonly EnvKey[],
  readEnv: () => Env,
  breakpoints: readonly string[],
): Resolved {
  const prev = cache.current;
  const env = envKeys.length === 0 ? NO_ENV : readEnv();
  if (prev && prev.props === props && prev.visible === visible) {
    let same = true;
    for (let i = 0; i < keys.length; i++) {
      if (read(keys[i]!) !== prev.values[i]) {
        same = false;
        break;
      }
    }
    for (let i = 0; same && i < envKeys.length; i++) if (env[envKeys[i]!] !== prev.envValues[i]) same = false;
    if (same) return prev.out;
  }
  const values = keys.map(read);
  const out: Resolved = {
    props: props ? withoutNulls(resolve(props, read, env, breakpoints) as Record<string, Json>) : NO_PROPS,
    // `visible` hides on any falsy value, so an unset key hides (§4.1 truthiness).
    visible: visible === undefined || visible === true ? true : visible === false ? false : truthy(resolve(visible, read, env, breakpoints)),
  };
  cache.current = { props, visible, values, envValues: envKeys.length === 0 ? NO_ENV_KEYS : envKeys.map((k) => env[k]), out };
  return out;
}

function isPlainRef(v: unknown): v is { $state: string } {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const r = v as { $state?: unknown; eq?: unknown; not?: unknown };
  return typeof r.$state === "string" && !("eq" in r) && (r.not === undefined || r.not === false);
}

// ── Instance keys: a `replace` remounts the component ──

const instanceKeys = new WeakMap<object, number>();
let nextInstanceKey = 1;
function instanceKey(store: ViewStore, node: RNode): number | undefined {
  carryReload(store);
  const inst = store.instanceOfNode(node);
  if (!inst) return undefined;
  let k = instanceKeys.get(inst);
  if (k === undefined) instanceKeys.set(inst, (k = nextInstanceKey++));
  return k;
}

/**
 * Makes `to` (a store built from the same document) render with `from`'s instance keys, so the
 * components `from` rendered are kept, not remounted, when the tree switches stores (hydration).
 * The stores copy their nodes, so the two trees are walked in parallel.
 */
export function adoptInstances(from: ViewStore, to: ViewStore): void {
  const pair = (a: RNode, b: RNode) => {
    const x = from.instanceOfNode(a);
    const y = to.instanceOfNode(b);
    if (x && y) instanceKeys.set(y, instanceKey(from, a)!);
    list(a.children, b.children);
    if (a.slots && b.slots) for (const k in a.slots) list(a.slots[k], b.slots[k]);
    if (a.fallback && b.fallback) pair(a.fallback, b.fallback);
  };
  const list = (a: RNode[] | undefined, b: RNode[] | undefined) => {
    if (a && b) for (let i = 0; i < a.length && i < b.length; i++) pair(a[i]!, b[i]!);
  };
  const a = from.getRoot();
  const b = to.getRoot();
  if (a && b) pair(a, b);
}

/**
 * Gives the nodes of a newer tree of the same view the instance keys of the older tree's nodes where the two agree,
 * so the components the old tree rendered are kept, with their scroll positions and other local state, instead of
 * remounting. A node is paired with the old node of the same id, or, for a node without one, with the old id-less
 * sibling at the same position under a paired parent; in both cases only when the types match. Nothing else is
 * compared: what changed is rendered as a change.
 */
function pairTrees(a: RNode, oldInstance: (n: RNode) => object | undefined, b: RNode, newInstance: (n: RNode) => object | undefined): void {
  const byId = new Map<string, RNode>();
  const collect = (n: RNode) => {
    if (n.id !== undefined) byId.set(n.id, n);
    n.children?.forEach(collect);
    for (const k in n.slots) n.slots[k]!.forEach(collect);
    if (n.fallback) collect(n.fallback);
  };
  collect(a);
  const pair = (old: RNode | undefined, next: RNode) => {
    const matched = old !== undefined && old.type === next.type ? old : undefined;
    if (matched) {
      const x = oldInstance(matched);
      const y = newInstance(next);
      const k = x && instanceKeys.get(x);
      if (k !== undefined && y) instanceKeys.set(y, k);
    }
    list(matched?.children, next.children);
    for (const k in next.slots) list(matched?.slots?.[k], next.slots[k]);
    if (next.fallback) pair(matched?.fallback, next.fallback);
  };
  const list = (old: RNode[] | undefined, next: RNode[] | undefined) => {
    if (!next) return;
    const anonymous = old?.filter((n) => n.id === undefined) ?? [];
    let position = 0;
    for (const n of next) pair(n.id !== undefined ? byId.get(n.id) : anonymous[position++], n);
  };
  pair(a.id === b.id ? a : undefined, b);
}

/** `pairTrees` for a store that replaces another (a revalidated copy, a prefetched document). */
export function carryInstances(from: ViewStore, to: ViewStore): void {
  const a = from.getRoot();
  const b = to.getRoot();
  if (a && b)
    pairTrees(
      a,
      (n) => from.instanceOfNode(n),
      b,
      (n) => to.instanceOfNode(n),
    );
}

/** `pairTrees` for a store that reloaded (a refresh, protocol §6.10), before its new tree first renders. */
function carryReload(store: ViewStore): void {
  const prev = store.takePrevious();
  const root = prev && store.getRoot();
  if (prev && root) pairTrees(prev.root, prev.instanceOf, root, (n) => store.instanceOfNode(n));
}

// ── Events ──

function fire(rt: Runtime, view: ViewContextValue, editor: EditorSeam | null, node: RNode, event: string): void {
  const action = node.on?.[event];
  if (!action) return;
  if (editor?.interceptAction?.(action, node) === "handled") return;
  view.dispatch(action, { node, event }).catch((e: unknown) => {
    rt.diagnostic({ code: "action_failed", message: (e as Error)?.message ?? String(e), detail: e });
  });
}

// ── Children ──

const escapePointer = (s: string) => s.replace(/~/g, "~0").replace(/\//g, "~1");

function renderList(list: RNode[] | undefined, base: string | undefined): ReactNode[] {
  if (!list || list.length === 0) return EMPTY_LIST;
  const out: ReactNode[] = new Array(list.length);
  // Id-less children are keyed by their position among id-less siblings, so
  // inserting an id'd node doesn't remount them.
  let position = 0;
  for (let i = 0; i < list.length; i++) {
    const child = list[i]!;
    out[i] = renderChild(child, base === undefined ? undefined : `${base}/${i}`, child.id === undefined ? `p:${position++}` : "");
  }
  return out;
}

function renderChild(child: RNode, path: string | undefined, positionKey: string): ReactElement {
  return child.id !== undefined
    ? createElement(NodeById, { key: `i:${child.id}`, id: child.id, path })
    : createElement(NodeByValue, { key: positionKey, node: child, path });
}

// ── The node renderer ──

function useNodeElement(node: RNode | undefined, path: string | undefined): ReactNode {
  const { rt, registry, env: facts, breakpoints } = useViewdatContext();
  const view = useViewContext();
  const editor = useContext(EditorContext);
  const { store } = view;
  const type = node?.type;
  const entry = type !== undefined ? registry.get(type) : undefined;
  const props = node?.props;
  const nodeVis = node?.visible;
  // A `visible` on `$env.breakpoint` stays mounted and the platform hides it (CSS), so it isn't resolved here.
  const hideBy = rt.platform?.hideByBreakpoint;
  const hidden = useMemo(() => (hideBy && breakpoints ? hiddenIn(nodeVis, breakpoints) : null), [hideBy, breakpoints, nodeVis]);
  const vis = hidden ? undefined : nodeVis;

  // Exactly the state keys and environment keys this node's props and `visible` read.
  const refs = useMemo(() => {
    const s = new Set<string>();
    const e = new Set<EnvKey>();
    if (props) collectRefKeys(props, s, e);
    if (vis !== undefined && typeof vis === "object") collectRefKeys(vis, s, e);
    return { keys: [...s], env: e.size ? [...e] : NO_ENV_KEYS };
  }, [props, vis]);
  const { keys, env: envKeys } = refs;
  const subscribe = useCallback(
    (cb: () => void) => {
      if (keys.length === 0 && envKeys.length === 0) return noop;
      const gated = rt.animator ? rt.animator.gate(store, cb) : cb;
      if (envKeys.length === 0) {
        if (keys.length === 1) return store.subscribeState(keys[0]!, gated);
        const offs = keys.map((k) => store.subscribeState(k, gated));
        return () => {
          for (const off of offs) off();
        };
      }
      const offs = keys.map((k) => store.subscribeState(k, gated));
      for (const k of envKeys) offs.push(facts.subscribe(gated, k));
      return () => {
        for (const off of offs) off();
      };
    },
    [store, keys, envKeys, rt, facts],
  );
  const cache = useRef<ResolveCache | null>(null);
  const getResolved = () => resolveNode(cache, props, vis, keys, store.readState, envKeys, () => store.getEnv(), store.getBreakpoints());
  // Server rendering and hydration read `$env` from the provider's `initialEnv`; the device's facts apply after.
  const getServerResolved =
    envKeys.length === 0
      ? getResolved
      : () => resolveNode(cache, props, vis, keys, store.readState, envKeys, () => rt.initialEnv ?? NO_ENV, store.getBreakpoints());
  const resolved = useSyncExternalStore(subscribe, getResolved, getServerResolved);

  const bind = useMemo(() => {
    if (!entry || entry.bindable.length === 0 || !props) return EMPTY_OBJ;
    let out: Record<string, (value: unknown) => void> | null = null;
    for (const name of entry.bindable) {
      const v = props[name];
      if (isPlainRef(v)) {
        const key = v.$state;
        (out ??= {})[name] = (value) => store.writeState(key, value === undefined ? null : (value as Json));
      }
    }
    return out ?? EMPTY_OBJ;
  }, [entry, props, store]);

  const events = useMemo(() => {
    if (!node?.on) return EMPTY_OBJ;
    const out: Record<string, () => void> = {};
    for (const ev in node.on) out[ev] = () => fire(rt, view, editor, node, ev);
    return out;
  }, [node, rt, view, editor]);

  const links = useMemo(() => {
    let out: Record<string, string> | null = null;
    for (const ev in node?.on) {
      const href = actionHref(node.on[ev], rt);
      if (href !== undefined) (out ??= {})[ev] = href;
    }
    return out ?? EMPTY_OBJ;
  }, [node, rt]);

  // Children and slots are built only for a node that renders its component.
  const active = entry !== undefined && resolved.visible;
  const children = useMemo(
    () => (active ? renderList(node?.children, path === undefined ? undefined : `${path}/children`) : EMPTY_LIST),
    [active, node?.children, path],
  );

  const nodeSlots = node?.slots;
  const slots = useMemo(() => {
    if (!active || !entry) return EMPTY_OBJ;
    if (!nodeSlots && entry.slots.length === 0) return EMPTY_OBJ;
    const out: Record<string, ReactNode[]> = {};
    for (const s of entry.slots) out[s] = EMPTY_LIST;
    if (nodeSlots) {
      for (const s in nodeSlots) out[s] = renderList(nodeSlots[s], path === undefined ? undefined : `${path}/slots/${escapePointer(s)}`);
    }
    return out;
  }, [active, entry, nodeSlots, path]);

  const id = node?.id;
  const info = useMemo<NodeInfo | null>(() => (type === undefined ? null : id !== undefined ? { id, type } : { type }), [id, type]);

  const custom = node && !entry ? editor?.renderUnknown?.(node) : undefined;
  const unknown = node !== undefined && !entry && custom === undefined;
  const hasFallback = node?.fallback !== undefined;
  // Reported in every mode: without a fallback the node renders nothing, which production needs to know about.
  // Props are checked (dev) only for a node with an implementation, so the checked props are null for the rest.
  const checked = entry?.validate && rt.validate ? resolved.props : null;
  useEffect(() => {
    if (unknown) {
      if (!hasFallback) {
        rt.diagnostic(
          { code: "unknown_type", message: `no registry implementation for "${type}"${id !== undefined ? ` (#${id})` : ""}`, detail: { type, id } },
          store.getPath(),
        );
      }
      return;
    }
    if (!checked || !entry?.validate) return;
    const r = entry.validate(checked);
    // A bound prop without a value (a cleared field) is normal, whatever the schema requires.
    const empty = (i: { path: PropertyKey[] }) =>
      i.path.length === 1 && entry.bindable.includes(i.path[0] as string) && isPlainRef(props?.[i.path[0] as string]);
    if (!r.success && !(r.error.issues as { path: PropertyKey[] }[] | undefined)?.every(empty)) {
      rt.diagnostic(
        {
          code: "invalid_props",
          message: `${type}${id !== undefined ? `#${id}` : ""}: ${r.error.message}`,
          detail: { type, id, issues: r.error.issues },
        },
        store.getPath(),
      );
    }
  }, [unknown, hasFallback, entry, checked, props, rt, type, id, store]);

  if (!node || !resolved.visible) return null;

  const hide = hidden && hidden.length > 0 && hideBy ? (el: ReactNode) => hideBy(el, hidden, breakpoints!.widths) : null;
  let element: ReactNode;
  if (entry) {
    element = createElement(entry.impl, {
      key: instanceKey(store, node),
      props: resolved.props,
      bind,
      events,
      links,
      children,
      slots,
      node: info,
    });
  } else if (custom !== undefined) {
    element = custom;
  } else if (node.fallback) {
    // Unknown type: the fallback renders in place (§3.1) and is decorated itself.
    const fallback = renderChild(node.fallback, path === undefined ? undefined : `${path}/fallback`, "fallback");
    return hide ? hide(fallback) : fallback;
  } else {
    return null;
  }
  if (editor?.decorate) {
    element = editor.decorate(node, path ?? "", isValidElement(element) ? element : createElement(Fragment, null, element));
  }
  return hide ? hide(element) : element;
}

/** Renders the node with `id`, subscribed to that node. */
export const NodeById = memo(function NodeById({ id, path }: { id: string; path?: string | undefined }) {
  const { store } = useViewContext();
  const { rt } = useViewdatContext();
  const subscribe = useCallback((cb: () => void) => store.subscribeNode(id, rt.animator ? rt.animator.gate(store, cb) : cb), [store, id, rt]);
  const getSnapshot = useShellSnapshot(store, () => store.getNode(id));
  const node = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useNodeElement(node, path);
});

/** Renders an id-less node passed by its parent. */
export const NodeByValue = memo(function NodeByValue({ node, path }: { node: RNode; path?: string | undefined }) {
  return useNodeElement(node, path);
});

/** Renders the current view's root node. */
export function ViewdatRoot(): ReactNode {
  const { store } = useViewContext();
  const { rt } = useViewdatContext();
  const editor = useContext(EditorContext);
  const subscribe = useCallback((cb: () => void) => store.subscribe(rt.animator ? rt.animator.gate(store, cb) : cb), [store, rt]);
  const getSnapshot = useShellSnapshot(store, () => store.getRoot() ?? undefined);
  const root = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // An empty view (protocol §2.1) renders nothing.
  return root ? renderChild(root, editor?.decorate ? "" : undefined, "root") : null;
}
