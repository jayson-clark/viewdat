import { z } from "zod";
import { BREAKPOINTS_MARK, CATALOG_JSON, TOKEN_MARK, readMark, setMark, type TokenMark } from "./marks.js";
import { breakpointsOf, defOf, tokenMarkOf } from "./schema-info.js";
import { checkCatalog } from "./compat.js";
import { INTEGER_KEY, applyIncludes, origins, sameOrder } from "./include.js";
import { exportCatalog } from "./json.js";

/**
 * A catalog's `minProtocol` is the *minimum* protocol version it requires (catalog-format §1). Catalogs
 * don't depend on minor-version additions unless they say so, so the default stays at the base
 * version rather than following the current protocol (which would raise every catalog's requirement).
 */
const BASE_PROTOCOL = "1.0";

// ── Markers ────────────────────────────────────────────────────────────────

declare const TOKEN: unique symbol;

/** A prop schema whose value is a token from group `G`. */
export type TokenSchema<G extends string = string> = z.ZodString & { readonly [TOKEN]: G };

/**
 * A prop or param whose value is a design token from `group`. Exports as
 * `{ "$ref": "#/$defs/tokens.<group>" }`; validates against the group's
 * values once the schema is used in `defineCatalog` (which finds it by walking
 * the catalog's schemas). A schema shared by several catalogs accepts the
 * values of all of them.
 */
export function token<G extends string>(group: G): TokenSchema<G> {
  const mark: TokenMark = { group, values: null };
  const schema = z.string().refine((v) => mark.values === null || mark.values.has(v), { message: `not a "${group}" token value` });
  setMark(schema, TOKEN_MARK, mark);
  return schema as unknown as TokenSchema<G>;
}

/** A value, or a breakpoint map of it: `base` and a value per breakpoint name (catalog-format §2). */
export type Responsive<T> = T | ({ base: T } & { readonly [breakpoint: string]: T | undefined });

/**
 * A prop that takes `schema` or a **breakpoint map** of it (catalog-format §2): `{ base, md?: ..., lg?: ... }`,
 * with a key per value of the catalog's `breakpoint` token group. Exports with `x-viewdat-breakpoints: true`.
 * A level applies from its breakpoint up until a wider level sets another value; the component resolves it
 * (the platform packages have helpers). The catalog must declare a `breakpoint` group.
 */
export function breakpointMap<S extends z.ZodType>(schema: S): z.ZodType<Responsive<z.output<S>>, Responsive<z.input<S>>> {
  // The keys are checked against the catalog's breakpoints: `key` is bound like any token schema (walkSchema finds it through the mark).
  const key = token("breakpoint");
  const map = z
    .object({ base: schema })
    .catchall(schema)
    .superRefine((v, ctx) => {
      for (const k of Object.keys(v))
        if (k !== "base" && !key.safeParse(k).success) ctx.addIssue({ code: "custom", path: [k], message: `"${k}" is not a breakpoint` });
    });
  const out = z.union([schema, map]);
  setMark(out, BREAKPOINTS_MARK, { plain: schema, key } satisfies BreakpointsMark);
  return out as never;
}

interface BreakpointsMark {
  plain: z.ZodType;
  key: z.ZodType;
}

/** Schema-valued fields of a zod def that can contain nested schemas. */
const CHILD_KEYS = ["innerType", "element", "options", "items", "rest", "left", "right", "in", "out", "keyType", "valueType", "catchall", "shape"] as const;

/** Visits every schema reachable from `schema` (objects, arrays, unions, wrappers, ...), each once. */
function walkSchema(schema: unknown, visit: (s: z.ZodType) => void, seen = new Set<unknown>()): void {
  if (typeof schema !== "object" || schema === null || seen.has(schema)) return;
  const def = defOf(schema);
  if (!def) return;
  seen.add(schema);
  visit(schema as z.ZodType);
  const bp = readMark(schema, BREAKPOINTS_MARK) as BreakpointsMark | undefined;
  if (bp) walkSchema(bp.key, visit, seen);
  for (const key of CHILD_KEYS) {
    const v = def[key];
    if (Array.isArray(v)) for (const x of v) walkSchema(x, visit, seen);
    else if (key === "shape" && v && typeof v === "object") for (const x of Object.values(v)) walkSchema(x, visit, seen);
    else walkSchema(v, visit, seen);
  }
}

/** Binds every token schema used by `schemas` to the catalog's values (adding to values bound by other catalogs). */
function bindTokens(schemas: Iterable<[string, z.ZodType]>, tokens: Record<string, Record<string, Since>>, errors: string[]): void {
  for (const [where, schema] of schemas) {
    walkSchema(schema, (s) => {
      const mark = tokenMarkOf(s);
      if (!mark) return;
      const values = tokens[mark.group];
      if (!values) {
        errors.push(`${where}: token("${mark.group}") is used but the catalog has no "${mark.group}" token group`);
        return;
      }
      mark.values ??= new Set();
      for (const v of Object.keys(values)) mark.values.add(v);
    });
  }
}

// ── Definitions ────────────────────────────────────────────────────────────

/** The catalog version that introduced something. Optional everywhere; defaults to 1. */
export type Since = number;
/** Marks a component or action as deprecated from catalog version `since`; `use` names its replacement (catalog-format §2). */
export interface Deprecated {
  since: Since;
  use?: string;
}
/** A slot: the catalog version that introduced it, or `{ since?, types? }` to also restrict it to these component types. */
export type SlotSpec = Since | { since?: Since; types?: string[] };
/** Event or slot names: a list (all since 1) or a map of name to since (slots: or a spec). */
type Names<V> = readonly string[] | Readonly<Record<string, V>>;
/** The normalized map form of a `Names` input. */
type Normalized<I, V> = I extends readonly (infer N extends string)[] ? { [K in N]: V } : I;
/** Whether a component takes children: `false` (none), `true` (any), or `{ types }` (only these components). */
export type ChildrenSpec = boolean | { types: string[] };

/** What `component()` takes; every field is optional. Events and slots may be a list of names (all since 1) or a map. */
export interface ComponentInput<
  P extends z.ZodObject = z.ZodObject,
  E extends Names<Since> = Names<Since>,
  S extends Names<SlotSpec> = Names<SlotSpec>,
  C extends ChildrenSpec = ChildrenSpec,
  Y extends boolean = boolean,
> {
  since?: Since;
  props?: P;
  /** Names of the props that can be bound to a state key (protocol §5.1): the component's input writes the key. */
  bindable?: readonly string[];
  events?: E;
  children?: C;
  slots?: S;
  /** Adds the standard optional accessibility props (a11yLabel, a11yHint, a11yRole, a11yHidden). */
  a11y?: Y;
  description?: string;
  deprecated?: Deprecated;
  meta?: Record<string, unknown>;
}

/** A component definition, normalized by `component()`: defaults filled in, events and slots in map form. */
export interface ComponentDef<
  P extends z.ZodObject = z.ZodObject,
  E extends Record<string, Since> = Record<string, Since>,
  S extends Record<string, SlotSpec> = Record<string, SlotSpec>,
  C extends ChildrenSpec = ChildrenSpec,
  Y extends boolean = boolean,
  B extends string = string,
> {
  readonly kind: "component";
  since: Since;
  props: P;
  bindable: readonly B[];
  events: E;
  children: C;
  slots: S;
  a11y: Y;
  description?: string;
  deprecated?: Deprecated;
  meta?: Record<string, unknown>;
}

const EMPTY = z.object({});

/** Derives a ComponentDef type from the literal definition (robust to omitted fields inside defineCatalog). */
export type ComponentOf<D> = ComponentDef<
  D extends { props: infer P extends z.ZodObject } ? P : typeof EMPTY,
  D extends { events: infer E extends Names<Since> } ? Normalized<E, Since> : {},
  D extends { slots: infer S extends Names<SlotSpec> } ? Normalized<S, SlotSpec> : {},
  D extends { children: infer C extends ChildrenSpec } ? C : false,
  D extends { a11y: true } ? true : false,
  D extends { bindable: readonly (infer B extends string)[] } ? B : never
>;

type PropNames<D> = D extends { props: infer P extends z.ZodObject } ? keyof P["shape"] & string : never;

/** Normalizes a list of names (all since 1) or a map to the map form. */
function named<V>(input: Names<V> | undefined, one: V): Record<string, V> {
  if (!input) return {};
  return Array.isArray(input) ? Object.fromEntries((input as readonly string[]).map((n) => [n, one])) : { ...(input as Record<string, V>) };
}

/** Defines a catalog component. Omitted fields default to since 1, no props, no events, no children, and no slots. */
export function component<const D extends ComponentInput<z.ZodObject, Names<Since>, Names<SlotSpec>, ChildrenSpec, boolean>>(
  def: D & { bindable?: readonly PropNames<D>[] },
): ComponentOf<D> {
  return {
    kind: "component",
    since: def.since ?? 1,
    props: def.props ?? EMPTY,
    bindable: def.bindable ?? [],
    events: named(def.events, 1),
    children: def.children ?? false,
    slots: named(def.slots, 1),
    a11y: def.a11y ?? false,
    description: def.description,
    deprecated: def.deprecated,
    meta: def.meta,
  } as unknown as ComponentOf<D>;
}

/** An app action definition, normalized by `action()`. */
export interface ActionDef<P extends z.ZodObject = z.ZodObject> {
  readonly kind: "action";
  since: Since;
  params: P;
  description?: string;
  deprecated?: Deprecated;
  meta?: Record<string, unknown>;
}

/** Defines an app action. Omitted fields default to since 1 and no params. */
export function action<P extends z.ZodObject = typeof EMPTY>(def: {
  since?: Since;
  params?: P;
  description?: string;
  deprecated?: Deprecated;
  meta?: Record<string, unknown>;
}): ActionDef<P> {
  return {
    kind: "action",
    since: def.since ?? 1,
    params: (def.params ?? EMPTY) as P,
    description: def.description,
    deprecated: def.deprecated,
    meta: def.meta,
  };
}

/** The value names of a token group input. */
export type TokenValuesOf<G> = G extends readonly (infer V extends string)[] ? V : keyof G & string;

/** Token group: a list (all since 1) or a map of value → since. */
export type TokenGroupInput = readonly string[] | Readonly<Record<string, Since>>;

/**
 * A catalog included in another (catalog-format §4), under the same names. `adopted` maps versions of the
 * included catalog to the app catalog version that adopted them: an item with `since: s` gets the app `since`
 * of the smallest adopted package version at least `s`, and an item no adopted version covers is not included.
 */
export interface Include {
  catalog: Catalog<any, any, any>;
  adopted: Readonly<Record<number, number>>;
}

/** What `defineCatalog` takes. */
export interface CatalogInput<
  C extends Record<string, ComponentDef<any, any, any, any, any>>,
  A extends Record<string, ActionDef<any>>,
  T extends Record<string, TokenGroupInput>,
  I extends readonly Include[] = readonly [],
> {
  name: string;
  version: number;
  /** The minimum protocol version the catalog requires. Default: "1.0". */
  minProtocol?: string;
  /** Catalogs whose components, actions, and token groups join this one. */
  include?: I;
  tokens?: T;
  components: C;
  actions?: A;
}

/** A catalog made by `defineCatalog`: its components, app actions, and token groups, normalized. */
export interface Catalog<
  C extends Record<string, ComponentDef<any, any, any, any, any>> = Record<string, ComponentDef<any, any, any, any, any>>,
  A extends Record<string, ActionDef<any>> = Record<string, ActionDef<any>>,
  T extends Record<string, TokenGroupInput> = Record<string, TokenGroupInput>,
> {
  readonly name: string;
  readonly version: number;
  readonly minProtocol: string;
  /** Normalized: group → value → since. */
  readonly tokens: { readonly [G in keyof T]: Readonly<Record<TokenValuesOf<T[G]>, Since>> };
  /** The values of the `breakpoint` token group, narrowest first: the order the group declares them in. Empty without one. */
  readonly breakpoints: readonly string[];
  readonly components: C;
  readonly actions: A;
  /**
   * The catalogs included in this one, directly or through another include (catalog-format §4): part name → part
   * version → the version of this catalog that adopted it. `partVersion` reads it.
   */
  readonly parts: Readonly<Record<string, Readonly<Record<number, number>>>>;
}

/** The components or actions of every include. */
type IncludedOf<I, P extends "components" | "actions"> = UnionToIntersection<I extends { catalog: infer Cat } ? Cat[P & keyof Cat] : never>;
type IncludedTokens<I> = UnionToIntersection<I extends { catalog: Catalog<any, any, infer T> } ? T : never>;
/** The app's token groups (authoritative) plus the groups only included catalogs declare. */
type MergedTokens<T, I> = T & Omit<IncludedTokens<I>, keyof T>;

const CATALOG_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * Defines a catalog. Throws if a schema can't be represented as JSON Schema,
 * if a token group is unknown, if names or `since` values are invalid
 * (every `since` must be at most the catalog's version), or if an `include` is
 * malformed or collides with the app's names or token values.
 */
export function defineCatalog<
  const C extends Record<string, ComponentDef<any, any, any, any, any>>,
  const A extends Record<string, ActionDef<any>> = {},
  const T extends Record<string, TokenGroupInput> = {},
  const I extends readonly Include[] = readonly [],
>(input: CatalogInput<C, A, T, I>): Catalog<C & IncludedOf<I[number], "components">, A & IncludedOf<I[number], "actions">, MergedTokens<T, I[number]>> {
  const errors: string[] = [];
  const tokens: Record<string, Record<string, Since>> = {};
  for (const [group, spec] of Object.entries(input.tokens ?? {})) {
    tokens[group] = Array.isArray(spec) ? Object.fromEntries(spec.map((v) => [v, 1])) : { ...(spec as Record<string, Since>) };
  }

  const components = { ...input.components } as Record<string, ComponentDef>;
  for (const [name, def] of Object.entries(components)) {
    if (!/^[A-Z][A-Za-z0-9]*$/.test(name)) errors.push(`component name "${name}" must be PascalCase`);
    if (def.a11y) components[name] = { ...def, props: withA11y(def.props, tokens) };
    for (const [prop, schema] of Object.entries(def.props.shape as Record<string, z.ZodType>)) {
      if (prop.startsWith("$")) errors.push(`${name}.${prop}: prop names can't start with $`);
      checkRepresentable(`${name}.${prop}`, schema, errors);
    }
  }
  const actions = { ...input.actions } as Record<string, ActionDef>;
  for (const [name, def] of Object.entries(actions)) {
    if (!/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$/.test(name)) errors.push(`action name "${name}" must be namespaced (e.g. "toast.show")`);
    for (const [param, schema] of Object.entries(def.params.shape as Record<string, z.ZodType>)) {
      if (param === "do" || param === "once") errors.push(`${name}.${param}: "${param}" is reserved`);
      if (breakpointsOf(schema)) errors.push(`${name}.${param}: breakpoint maps are for component props, not action params`);
      checkRepresentable(`${name}.${param}`, schema, errors);
    }
  }
  let minProtocol = input.minProtocol ?? BASE_PROTOCOL;
  const parts: Record<string, Record<number, number>> = {};
  const origin = new Map<string, string>();
  if (input.include) minProtocol = applyIncludes(input.include, input.name, input.version, minProtocol, tokens, components, actions, parts, origin, errors);
  for (const inc of input.include ?? []) sameOrder(inc.catalog, tokens, errors);
  const catalog = finish(input.name, input.version, minProtocol, tokens, components, actions, parts, errors);
  origins.set(catalog, origin);
  return catalog;
}

/** The tail of defineCatalog: binds tokens, validates, brands, and freezes. */
function finish(
  name: string,
  version: number,
  minProtocol: string,
  tokens: Record<string, Record<string, Since>>,
  components: Record<string, ComponentDef>,
  actions: Record<string, ActionDef>,
  parts: Record<string, Record<number, number>>,
  errors: string[],
): never {
  if (typeof name !== "string" || !CATALOG_NAME.test(name)) errors.push(`catalog name "${name}" must be lowercase (a-z, 0-9, -)`);
  if (!Number.isInteger(version) || version < 1) errors.push("version must be a positive integer");
  for (const [group, values] of Object.entries(tokens)) {
    for (const [value, since] of Object.entries(values)) {
      if (!Number.isInteger(since) || since < 1) errors.push(`token ${group}.${value}: since must be a positive integer`);
    }
  }
  const schemas: [string, z.ZodType][] = [];
  for (const [n, def] of Object.entries(components)) {
    if (!Number.isInteger(def.since) || def.since < 1) errors.push(`${n}: since must be a positive integer`);
    for (const [prop, schema] of Object.entries(def.props.shape as Record<string, z.ZodType>)) schemas.push([`${n}.${prop}`, schema]);
  }
  for (const [n, def] of Object.entries(actions)) {
    if (!Number.isInteger(def.since) || def.since < 1) errors.push(`${n}: since must be a positive integer`);
    for (const [param, schema] of Object.entries(def.params.shape as Record<string, z.ZodType>)) schemas.push([`${n}.${param}`, schema]);
  }
  bindTokens(schemas, tokens, errors);
  const breakpoints = Object.keys(tokens.breakpoint ?? {});
  for (const b of breakpoints) if (INTEGER_KEY.test(b) || b === "base") errors.push(`breakpoint "${b}": a breakpoint name can't be "base" or an integer`);

  const catalog = { name, version, minProtocol, tokens, breakpoints, components, actions, parts };
  Object.defineProperty(catalog, CATALOG_JSON, { value: () => exportCatalog(catalog as Catalog) });
  if (!errors.length) {
    // `since` values past the catalog's version (components, props, events, slots, actions, params, tokens).
    for (const issue of checkCatalog(exportCatalog(catalog as Catalog))) {
      const [code, path] = issue.split(":") as [string, string];
      if (code === "since_too_high" || code === "token_since_too_high") errors.push(`${path}: since is greater than the catalog version ${version}`);
      else errors.push(issue);
    }
  }
  if (errors.length) throw new Error(`defineCatalog(${name}):\n  ${errors.join("\n  ")}`);
  return Object.freeze(catalog) as never;
}

function withA11y(props: z.ZodObject, tokens: Record<string, Record<string, Since>>): z.ZodObject {
  return props.extend({
    a11yLabel: z.string().optional(),
    a11yHint: z.string().optional(),
    a11yRole: (tokens.a11yRole ? token("a11yRole") : z.string()).optional(),
    a11yHidden: z.boolean().optional(),
  });
}

function checkRepresentable(where: string, schema: z.ZodType, errors: string[]) {
  for (const io of ["input", "output"] as const) {
    try {
      z.toJSONSchema(schema, { io, unrepresentable: "throw" });
    } catch (e) {
      errors.push(`${where}: schema is not representable as JSON Schema (${(e as Error).message})`);
      return;
    }
  }
}

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;
