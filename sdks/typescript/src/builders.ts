import type { Action, BoolOrRef, EnvRef, Json, Literal, StateRef, Value } from "@viewdat/protocol";
import type { AcceptsChildren, Catalog, ComponentDef, ComponentName, EventName, PropsOf, SlotName } from "@viewdat/catalog";
import { actionBuilder, type ActionBuilder } from "./actions.js";
import { isDeferRef, type Child, type DeferRef, type SectionRef, type Source, type SourceNode } from "./types.js";

// ── Types ───────────────────────────────────────────────────────────────────

/** A prop value as the server writes it: the plain value, or a state / environment reference or literal at any depth. */
export type WithRefs<T> =
  | StateRef
  | EnvRef
  | Literal
  | (T extends readonly (infer I)[] ? WithRefs<I>[] : T extends Record<string, unknown> ? { [K in keyof T]: WithRefs<T[K]> } : T);

/** Node fields every component accepts, besides its catalog props. */
export interface NodeFields {
  id?: string;
  visible?: BoolOrRef;
  /** Rendered by clients that don't know this component (protocol §3.1). */
  fallback?: Source;
  /** Accepted for JSX lists; ignored. */
  key?: string | number;
}

type EventProps<Cat, N extends ComponentName<Cat>> = { [E in EventName<Cat, N> as `on${Capitalize<E>}`]?: Action };
type SlotProps<Cat, N extends ComponentName<Cat>> = [SlotName<Cat, N>] extends [never] ? { slots?: never } : { slots?: { [S in SlotName<Cat, N>]?: Child } };
// Lenient when the catalog's types don't say (AcceptsChildren is boolean): only a definite `false` forbids children.
type ChildrenProps<Cat, N extends ComponentName<Cat>> = [AcceptsChildren<Cat, N>] extends [false] ? { children?: never } : { children?: Child };

/** A catalog component's own props, each of which may also be a reference. */
// Zod types an empty object's input as `Record<string, never>`; that means "no props" here.
type CatalogProps<P> = string extends keyof P ? {} : { [K in keyof P]: WithRefs<P[K]> };

/** Props of component `N` in JSX or function form, typed from the catalog: its props (references allowed), `on*` actions, slots, children, and node fields. */
export type ComponentProps<Cat, N extends ComponentName<Cat>> = CatalogProps<PropsOf<Cat, N>> &
  EventProps<Cat, N> &
  SlotProps<Cat, N> &
  ChildrenProps<Cat, N> &
  NodeFields;

/** A component builder: takes props, returns a source node. */
export type Component<P> = (props: P) => SourceNode;

/** The typed builders of every component in a catalog, by name; what `components(catalog)` returns besides `action`. */
export type Components<Cat> = { readonly [N in ComponentName<Cat>]: Component<ComponentProps<Cat, N>> };

// ── Runtime ─────────────────────────────────────────────────────────────────

/** Flattens JSX children / slot values into a list of nodes, dropping null, undefined, and booleans. */
export function flatten(child: Child, out: Source[] = []): Source[] {
  if (child === null || child === undefined || typeof child === "boolean") return out;
  if (Array.isArray(child)) {
    for (const c of child as readonly Child[]) flatten(c, out);
    return out;
  }
  if (typeof child !== "object") throw new TypeError(`Viewdat nodes have no text children; got ${JSON.stringify(child)} (use a Text component)`);
  out.push(child as Source);
  return out;
}

const isEventKey = (k: string) => k.length > 2 && k.charCodeAt(0) === 111 /* o */ && k.charCodeAt(1) === 110 /* n */ && k[2]! >= "A" && k[2]! <= "Z";

/**
 * Builds a node from JSX-style props. Reserved keys map to node fields
 * (`id`, `visible`, `fallback`, `slots`, `children`, `key`); `on<Event>` maps to
 * `on.<event>` unless the component declares a prop with that exact name;
 * everything else is a prop.
 */
export function buildNode(type: string, input: Record<string, unknown> | null | undefined, propNames?: ReadonlySet<string>): SourceNode {
  const n: SourceNode = { type };
  if (!input) return n;
  for (const k in input) {
    const v = input[k];
    if (v === undefined) continue;
    switch (k) {
      case "key":
        break;
      case "id":
        n.id = v as string;
        break;
      case "visible":
        n.visible = v as BoolOrRef;
        break;
      case "fallback":
        n.fallback = v as Source;
        break;
      case "children": {
        const list = flatten(v as Child);
        if (list.length) n.children = list;
        break;
      }
      case "slots": {
        for (const [s, c] of Object.entries(v as Record<string, Child>)) {
          const list = flatten(c);
          if (list.length) (n.slots ??= {})[s] = list;
        }
        break;
      }
      default:
        if (isEventKey(k) && !propNames?.has(k)) (n.on ??= {})[k[2]!.toLowerCase() + k.slice(3)] = v as Action;
        else (n.props ??= {})[k] = v as Value;
    }
  }
  return n;
}

/**
 * Untyped node builder, in wire field names:
 * `node("Text", { id: "t", props: { text: "Hi" } })`.
 */
export function node(
  type: string,
  fields: {
    id?: string;
    props?: Record<string, Value>;
    children?: Child;
    slots?: Record<string, Child>;
    on?: Record<string, Action>;
    visible?: BoolOrRef;
    fallback?: Source;
  } = {},
): SourceNode {
  const n: SourceNode = { type };
  if (fields.id !== undefined) n.id = fields.id;
  if (fields.props) n.props = fields.props;
  if (fields.children !== undefined) {
    const list = flatten(fields.children);
    if (list.length) n.children = list;
  }
  if (fields.slots) {
    for (const [s, c] of Object.entries(fields.slots)) {
      const list = flatten(c);
      if (list.length) (n.slots ??= {})[s] = list;
    }
  }
  if (fields.on) n.on = fields.on;
  if (fields.visible !== undefined) n.visible = fields.visible;
  if (fields.fallback !== undefined) n.fallback = fields.fallback;
  return n;
}

/**
 * Typed component functions for a catalog. They work as JSX components and as
 * plain functions (`Text({ text: "Hi" })`):
 *
 *   const { Stack, Text, Button } = components(catalog);
 *
 * It also carries the typed app-action builder, `action(name, params?, opts?)`:
 *
 *   const { Button, action } = components(catalog);
 *   <Button label="Hi" onPress={action("toast.show", { text: "Hi" })} />
 */
export function components<Cat extends Catalog<any, any, any>>(catalog: Cat): Components<Cat> & { readonly action: ActionBuilder<Cat> } {
  const out: Record<string, Component<any>> = {};
  for (const [type, def] of Object.entries(catalog.components as Record<string, ComponentDef>)) {
    const propNames = new Set(Object.keys(def.props.shape));
    const fn = (props: Record<string, unknown>) => buildNode(type, props, propNames);
    Object.defineProperty(fn, "name", { value: type });
    out[type] = fn;
  }
  out.action = actionBuilder() as never;
  return Object.freeze(out) as Components<Cat> & { readonly action: ActionBuilder<Cat> };
}

/**
 * A section reference (spec/sections.md §1), usable anywhere a node goes:
 * `section("recommendedProducts", { limit: 6 }, { id: "recs" })`.
 */
export function section(name: string, params?: Record<string, Json>, opts?: { id?: string; fallback?: SourceNode }): SectionRef {
  const ref: SectionRef = { section: name };
  if (params !== undefined) ref.params = params;
  if (opts?.id !== undefined) ref.id = opts.id;
  if (opts?.fallback !== undefined) ref.fallback = opts.fallback;
  return ref;
}

/**
 * A deferred part of a view (streaming §1.3), usable anywhere a node goes,
 * including inside section output:
 *
 *   defer("recs", <Skeleton id="recs" />, async () => <ProductGrid items={await recs()} />, { fallback: <Text text="" /> })
 *
 * Clients that accept NDJSON get the placeholder in the first line and a
 * `replace` op when `render` finishes; plain JSON clients get the rendered
 * node inline. The placeholder and the rendered node get `id` unless they
 * carry it already. A render that throws or passes its timeout (default: the
 * app's `deferTimeout`, 30 s) is replaced by `fallback`; without one, the id
 * stays pending (NDJSON) or the node fails like a section (plain JSON).
 * `render` receives an AbortSignal that fires on timeout or when the response
 * is cancelled.
 */
export function defer(id: string, placeholder: Source, render: DeferRef["render"], opts?: { fallback?: Source; timeout?: number }): DeferRef {
  if (typeof id !== "string" || !id) throw new TypeError("defer: the id must be a non-empty string");
  const pid = isDeferRef(placeholder) ? undefined : (placeholder as SourceNode | SectionRef).id;
  if (pid !== undefined && pid !== id) throw new Error(`defer("${id}"): the placeholder has another id ("${pid}")`);
  const d: DeferRef = { defer: id, placeholder, render };
  if (opts?.fallback !== undefined) d.fallback = opts.fallback;
  if (opts?.timeout !== undefined) d.timeout = opts.timeout;
  return d;
}
