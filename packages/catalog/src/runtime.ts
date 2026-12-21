import type { Catalog } from "./define.js";
import type { ClientCatalogJson } from "./client-catalog.js";
import type { CatalogJson, JsonSchema } from "./json.js";
import { CATALOG_JSON } from "./marks.js";

/*
 * `@viewdat/catalog/runtime`: everything a client needs from a catalog, without zod.
 * Import from here (not the package root) in client code, so a production bundle
 * built with catalog.json contains no zod at all.
 */

export {
  currentBreakpoint,
  darkThemeOf,
  defineTheme,
  hasDarkValues,
  mergeServerTheme,
  serverOverridableOf,
  type OverridablePath,
  type Theme,
  type ThemeFont,
  type ThemeOptions,
  type ThemeResource,
  type ThemeValues,
} from "./theme.js";
export { checkCatalog, checkCatalogCompat, catalogJsonErrors } from "./compat.js";
export { clientCatalog, type ClientCatalogJson } from "./client-catalog.js";
export type { CatalogJson, ComponentJson, ActionJson, JsonSchema } from "./json.js";
export { breakpointWidthErrors, isBreakpointMap, levelOf, levelsIn, valueAtLevel } from "./breakpoints.js";

/**
 * Precompiled lookup tables for one catalog.json: what the client core needs
 * (slots, bindable props, app actions) and what a server needs for
 * version-only checks (every `since`). Built from JSON, so any language's
 * tooling can build the same tables.
 */
export interface CatalogInfo {
  readonly name: string;
  readonly version: number;
  /** Whether the catalog defines component `type`. */
  has(type: string): boolean;
  /** Whether `type` accepts `slot` ("children" included). Unknown types accept any slot. */
  hasSlot(type: string, slot: string): boolean;
  /** The bindable props of `type` (protocol §5.1); empty for an unknown type. */
  bindable(type: string): readonly string[];
  /** Whether the catalog defines app action `name`. */
  hasAction(name: string): boolean;
  /** The catalog version that introduced `type`; undefined if unknown. */
  componentSince(type: string): number | undefined;
  /** `x-viewdat-since` of a prop, or the component's since. */
  propSince(type: string, prop: string): number | undefined;
  /** The catalog version that introduced an event of `type`; undefined if unknown. */
  eventSince(type: string, event: string): number | undefined;
  /** The catalog version that introduced a slot of `type` (for "children", the component's since); undefined if unknown. */
  slotSince(type: string, slot: string): number | undefined;
  /** The catalog version that introduced app action `name`; undefined if unknown. */
  actionSince(name: string): number | undefined;
  /** `x-viewdat-since` of an action param, or the action's since; undefined if unknown. */
  paramSince(action: string, param: string): number | undefined;
  /** The catalog version that introduced a token value; undefined if unknown. */
  tokenSince(group: string, value: string): number | undefined;
  /** Token group of a top-level prop (or of its array items), if token-typed. */
  propTokenGroup(type: string, prop: string): string | undefined;
  /** Whether a prop takes a breakpoint map (`x-viewdat-breakpoints`, catalog-format §2); its token group is the plain value's. */
  propBreakpoints(type: string, prop: string): boolean;
  /** The `breakpoint` group's values, narrowest first (empty without the group). */
  readonly breakpoints: readonly string[];
  /** Token group of a top-level action param (or of its array items), if token-typed. */
  paramTokenGroup(action: string, param: string): string | undefined;
  readonly json: CatalogJson;
}

interface PropInfo {
  since: number;
  token?: string;
  breakpoints?: true;
}
interface ComponentInfo {
  since: number;
  props: Map<string, PropInfo>;
  events: Map<string, number>;
  slots: Map<string, number>;
  children: boolean;
  bindable: string[];
}

function tokenOf(schema: JsonSchema | undefined): string | undefined {
  if (!schema) return undefined;
  const ref = (schema.$ref ?? (schema.items as JsonSchema | undefined)?.$ref) as string | undefined;
  return typeof ref === "string" && ref.startsWith("#/$defs/tokens.") ? ref.slice("#/$defs/tokens.".length) : undefined;
}

function propsOf(schema: JsonSchema | undefined, since: number): Map<string, PropInfo> {
  const props = new Map<string, PropInfo>();
  const properties = (schema?.properties ?? {}) as Record<string, JsonSchema>;
  for (const [name, s] of Object.entries(properties)) {
    const ps = typeof s["x-viewdat-since"] === "number" ? (s["x-viewdat-since"] as number) : since;
    if (s["x-viewdat-breakpoints"] === true) props.set(name, { since: ps, token: tokenOf((s.anyOf as JsonSchema[] | undefined)?.[0]), breakpoints: true });
    else props.set(name, { since: ps, token: tokenOf(s) });
  }
  return props;
}

/** Builds the lookup tables for a catalog.json. `infoOf` caches them per catalog. */
export function catalogInfo(json: CatalogJson): CatalogInfo {
  const components = new Map<string, ComponentInfo>();
  for (const [name, c] of Object.entries(json.components)) {
    const slots = new Map<string, number>(Object.entries(c.slots ?? {}).map(([s, v]) => [s, v.since]));
    components.set(name, {
      since: c.since,
      props: propsOf(c.props, c.since),
      events: new Map(Object.entries(c.events ?? {}).map(([e, v]) => [e, v.since])),
      slots,
      children: c.children !== undefined && c.children !== false,
      bindable: c.bindable ?? [],
    });
  }
  const actions = new Map(Object.entries(json.actions ?? {}).map(([n, a]) => [n, { since: a.since, params: propsOf(a.params, a.since) }]));
  const tokens = json.tokens ?? {};

  return {
    name: json.name,
    version: json.version,
    json,
    has: (type) => components.has(type),
    hasSlot(type, slot) {
      const c = components.get(type);
      if (!c) return true;
      return slot === "children" ? c.children : c.slots.has(slot);
    },
    bindable: (type) => components.get(type)?.bindable ?? [],
    hasAction: (name) => actions.has(name),
    componentSince: (type) => components.get(type)?.since,
    propSince: (type, prop) => components.get(type)?.props.get(prop)?.since,
    eventSince: (type, event) => components.get(type)?.events.get(event),
    slotSince: (type, slot) => (slot === "children" ? components.get(type)?.since : components.get(type)?.slots.get(slot)),
    actionSince: (name) => actions.get(name)?.since,
    paramSince: (action, param) => actions.get(action)?.params.get(param)?.since,
    tokenSince: (group, value) => tokens[group]?.[value],
    propTokenGroup: (type, prop) => components.get(type)?.props.get(prop)?.token,
    propBreakpoints: (type, prop) => components.get(type)?.props.get(prop)?.breakpoints === true,
    breakpoints: json.breakpoints ?? Object.keys(tokens.breakpoint ?? {}),
    paramTokenGroup: (action, param) => actions.get(action)?.params.get(param)?.token,
  };
}

/** True for a catalog made by `defineCatalog` (any copy of `@viewdat/catalog` with marker support). */
export function isCatalog(v: unknown): v is Catalog<any, any, any> {
  return typeof v === "object" && v !== null && typeof (v as { [CATALOG_JSON]?: unknown })[CATALOG_JSON] === "function";
}

/** True for a catalog.json object (structurally: `catalog`, `version`, `components`). */
export function isCatalogJson(v: unknown): v is CatalogJson {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.name === "string" && typeof o.version === "number" && typeof o.components === "object" && o.components !== null;
}

/** catalog.json for a TypeScript catalog (through its marker; no zod import here) or a catalog.json itself. */
export function catalogJsonOf(catalog: Catalog<any, any, any> | CatalogJson | ClientCatalogJson): CatalogJson {
  if (isCatalog(catalog)) return (catalog as unknown as { [CATALOG_JSON]: () => CatalogJson })[CATALOG_JSON]();
  if (isCatalogJson(catalog)) return catalog; // a client catalog too: every reader of its tables takes missing schemas
  throw new TypeError(
    "@viewdat/catalog: not a catalog. Pass catalog.json, or a catalog from defineCatalog (a catalog defined with an older @viewdat/catalog has no markers; upgrade it).",
  );
}

/** Whether `json` is a client catalog (`viewdat export --client`): it has no schemas, so servers and tools can't use it. */
export const isClientCatalog = (json: object): boolean => (json as { client?: unknown }).client === true;

/**
 * A catalog.json, or its client part (`viewdat export --client`, much smaller), with the types of the TypeScript catalog it was exported from, for client code that should
 * not ship zod: `catalogFromJson<typeof catalog>(json)`, with `catalog` imported as a type. Pass the result to
 * `createClient`, `createRegistry`, `defineActions`, and `defineTheme`. It has no zod schemas, so it validates
 * no props or params in development.
 */
export function catalogFromJson<Cat extends Catalog<any, any, any>>(json: CatalogJson | ClientCatalogJson): Cat {
  return { ...json, tokens: json.tokens ?? {}, breakpoints: json.breakpoints ?? [], actions: json.actions ?? {}, parts: json.parts ?? {} } as unknown as Cat;
}

const infoCache = new WeakMap<object, CatalogInfo>();
/** Cached CatalogInfo for a TypeScript catalog or a catalog.json. */
export function infoOf(catalog: Catalog<any, any, any> | CatalogJson | ClientCatalogJson): CatalogInfo {
  let info = infoCache.get(catalog);
  if (!info) infoCache.set(catalog, (info = catalogInfo(catalogJsonOf(catalog))));
  return info;
}

/** A parts table: part version → the catalog version that adopted it. */
export type PartTable = Readonly<Record<number, number>>;

/**
 * The version of part `part` a catalog at `version` (default: its own) contains: the newest part version adopted at
 * or before it. Undefined when the catalog doesn't include the part, or included it only later.
 */
export function partVersion(catalog: { readonly parts?: Readonly<Record<string, PartTable>> }, part: string, version?: number): number | undefined {
  const table = catalog.parts?.[part];
  const at = version ?? (catalog as { version?: number }).version ?? Number.POSITIVE_INFINITY;
  let best: number | undefined;
  for (const [k, v] of Object.entries(table ?? {})) if (v <= at && (best === undefined || Number(k) > best)) best = Number(k);
  return best;
}
