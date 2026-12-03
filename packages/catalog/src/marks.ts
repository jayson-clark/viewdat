/**
 * Markers that `token()` and `defineCatalog` put on schemas and
 * catalogs. They are registered symbols (`Symbol.for`), stored on the objects
 * themselves, so they survive a second copy of `@viewdat/catalog` in the same
 * process (a global CLI, version skew) and never leak between catalogs.
 * Zod-free: the client imports this module through `@viewdat/catalog/runtime`.
 */

/** On a token schema (and its `_zod.def`, so `.meta()`/`.describe()` clones keep it): `{ group, values }`. */
export const TOKEN_MARK: unique symbol = Symbol.for("viewdat.catalog.token") as never;
/** On a breakpoint map schema from `breakpointMap()` (and its `_zod.def`): the plain value's schema. */
export const BREAKPOINTS_MARK: unique symbol = Symbol.for("viewdat.catalog.breakpoints") as never;
/** On a catalog from `defineCatalog`: a function returning its catalog.json. */
export const CATALOG_JSON: unique symbol = Symbol.for("viewdat.catalog.json") as never;

/** On a theme from `defineTheme`: the built-in `dark` values. */
export const DARK_VALUES: unique symbol = Symbol.for("viewdat.catalog.darkValues") as never;
/** On a theme from `defineTheme`: the `serverOverridable` list. */
export const SERVER_OVERRIDABLE: unique symbol = Symbol.for("viewdat.catalog.serverOverridable") as never;

export interface TokenMark {
  readonly group: string;
  /** Allowed values: the union of every catalog that uses this schema. Null until bound. */
  values: Set<string> | null;
}

type Marked = { [k: symbol]: unknown; _zod?: { def?: { [k: symbol]: unknown } } };

/** Reads a marker from a schema or its def. */
export function readMark(schema: unknown, mark: symbol): unknown {
  if (typeof schema !== "object" || schema === null) return undefined;
  const s = schema as Marked;
  return s[mark] ?? s._zod?.def?.[mark];
}

/** Sets a non-enumerable marker on a schema and its def. */
export function setMark(schema: object, mark: symbol, value: unknown): void {
  Object.defineProperty(schema, mark, { value, configurable: true });
  const def = (schema as Marked)._zod?.def;
  if (def && Object.isExtensible(def)) Object.defineProperty(def, mark, { value, configurable: true });
}
