import {
  createElement,
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useContext,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import type { Json, Node as RNode } from "@viewdat/protocol";
import { isPlainRef, type ViewStore } from "@viewdat/client/internal";
import { EditorContext, useViewdatContext, useViewContext, type EditorSeam, type ViewContextValue } from "./context.js";
import { hiddenIn } from "./breakpoints.js";
import { GuardContext, ViewGuard, guarded } from "./guard.js";
import { actionHref } from "./href.js";
import { carryPrevious, instanceKey } from "./instance-keys.js";
import { useResolved } from "./resolved.js";
import type { Runtime } from "./runtime.js";
import { useShellSnapshot } from "./shell.js";
import type { NodeInfo, TypeEntry } from "./types.js";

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

// ── Diagnostics ──

/** Names a node in a message: `Button#save`, or `Button` without an id. */
const label = ({ type, id }: NodeInfo) => (id === undefined ? type : `${type}#${id}`);

/**
 * Reports a node of an unknown type without a fallback (in every mode: it renders nothing, which production needs to
 * know about), and in development props that don't match the component's schema.
 */
function useNodeDiagnostics(
  rt: Runtime,
  store: ViewStore,
  node: RNode | undefined,
  info: NodeInfo | null,
  entry: TypeEntry | undefined,
  unknown: boolean,
  resolved: Record<string, Json>,
): void {
  const missing = unknown && node?.fallback === undefined;
  // Null when nothing checks them, so the effect doesn't run again for each change.
  const checked = entry?.validate && rt.validate ? resolved : null;
  const props = node?.props;
  useEffect(() => {
    if (!info) return;
    if (missing) {
      const at = info.id === undefined ? "" : ` (#${info.id})`;
      rt.diagnostic({ code: "unknown_type", message: `no registry implementation for "${info.type}"${at}`, detail: info }, store.getPath());
    }
    if (!checked || !entry?.validate) return;
    const r = entry.validate(checked);
    // A bound prop without a value (a cleared field) is normal, whatever the schema requires.
    const empty = (i: { path: PropertyKey[] }) =>
      i.path.length === 1 && entry.bindable.includes(i.path[0] as string) && isPlainRef(props?.[i.path[0] as string]);
    if (!r.success && !(r.error.issues as { path: PropertyKey[] }[] | undefined)?.every(empty)) {
      const detail = { ...info, issues: r.error.issues };
      rt.diagnostic({ code: "invalid_props", message: `${label(info)}: ${r.error.message}`, detail }, store.getPath());
    }
  }, [missing, entry, checked, props, rt, info, store]);
}

// ── The node renderer ──

function useNodeElement(node: RNode | undefined, path: string | undefined): ReactNode {
  const { rt, registry, env: facts, breakpoints } = useViewdatContext();
  const view = useViewContext();
  const editor = useContext(EditorContext);
  const guard = useContext(GuardContext);
  const { store } = view;
  const type = node?.type;
  const entry = type !== undefined ? registry.get(type) : undefined;
  const props = node?.props;
  const nodeVis = node?.visible;
  // A `visible` on `$env.breakpoint` stays mounted and the platform hides it (CSS), so it isn't resolved here.
  const hideBy = rt.platform?.hideByBreakpoint;
  const hidden = useMemo(() => (hideBy && breakpoints ? hiddenIn(nodeVis, breakpoints) : null), [hideBy, breakpoints, nodeVis]);
  const vis = hidden ? undefined : nodeVis;

  const resolved = useResolved(rt, store, facts, props, vis);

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
  useNodeDiagnostics(rt, store, node, info, entry, unknown, resolved.props);

  if (!node || !resolved.visible) return null;

  const hide = hidden && hidden.length > 0 && hideBy ? (el: ReactNode) => hideBy(el, hidden, breakpoints!.widths) : null;
  let element: ReactNode;
  const fallbackOf = () => (node.fallback ? renderChild(node.fallback, path === undefined ? undefined : `${path}/fallback`, "fallback") : null);
  if (entry && info) {
    const implProps = { props: resolved.props, bind, events, links, children, slots, node: info };
    element = guarded(entry.impl, implProps, {
      key: instanceKey(store, node),
      node,
      fallback: fallbackOf,
      guard,
      onServerError: rt.onComponentError,
      onError: (e) => rt.diagnostic({ code: "render_error", message: `${label(info)}: ${(e as Error)?.message ?? String(e)}`, detail: e }, store.getPath()),
    });
  } else if (custom !== undefined) {
    element = custom;
  } else if (node.fallback) {
    // Unknown type: the fallback renders in place (§3.1) and is decorated itself.
    const fallback = fallbackOf();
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
  carryPrevious(store, root);
  // An empty view (protocol §2.1) renders nothing.
  return root ? createElement(ViewGuard, null, renderChild(root, editor?.decorate ? "" : undefined, "root")) : null;
}
