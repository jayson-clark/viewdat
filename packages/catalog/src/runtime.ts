/*
 * `@viewdat/catalog/runtime`: everything a client needs from a catalog, without zod.
 * Import from here (not the package root) in client code, so a production bundle
 * built with catalog.json contains no zod at all.
 */

export { catalogFromJson, partVersion, type CatalogInfo, type PartTable } from "./info.js";
export {
  darkThemeOf,
  defineTheme,
  type OverridablePath,
  type Theme,
  type ThemeFont,
  type ThemeOptions,
  type ThemeResource,
  type ThemeValues,
} from "./theme.js";
export { checkCatalog, checkCatalogCompat } from "./compat.js";
export { clientCatalog, type ClientCatalogJson } from "./client-catalog.js";
export type { ActionJson, CatalogJson, ComponentJson, JsonSchema } from "./json.js";
export { isBreakpointMap, levelOf, levelsIn, valueAtLevel } from "./breakpoints.js";
