import type { CatalogJson } from "@viewdat/catalog";

const NAME_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependentRequired", "events", "slots"]);
/** Keywords whose value is literal data, copied untouched. */
const DATA_KEYWORDS = new Set(["enum", "const", "default", "examples"]);

/**
 * The catalog the generated code embeds (`CATALOG` in Python, `catalog()` in Rust): its version
 * tables, without documentation. Drops `description` and `meta` at keyword level only, inside the top-level `$defs` too. Keys of
 * name maps (`properties`, `events`, `slots`, ...) are names, so a prop called `description`
 * stays; literal data (`enum`, `const`, `default`, `examples`) is copied untouched.
 */
export function slimCatalog(c: CatalogJson): Record<string, unknown> {
  const strip = (s: unknown, names = false): unknown => {
    if (Array.isArray(s)) return s.map((x) => strip(x));
    if (s === null || typeof s !== "object") return s;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s)) {
      if (names) out[k] = strip(v);
      else if (k === "description" || k === "meta") continue;
      else if (DATA_KEYWORDS.has(k)) out[k] = v;
      else out[k] = strip(v, NAME_MAPS.has(k));
    }
    return out;
  };
  const components: Record<string, unknown> = {};
  for (const name of Object.keys(c.components).sort()) components[name] = strip(c.components[name]);
  const actions: Record<string, unknown> = {};
  for (const name of Object.keys(c.actions ?? {}).sort()) actions[name] = strip(c.actions![name]);
  const out: Record<string, unknown> = { name: c.name, version: c.version, minProtocol: c.minProtocol, tokens: c.tokens ?? {} };
  if (c.breakpoints) out.breakpoints = c.breakpoints;
  if (c.parts) out.parts = c.parts; // which versions of a remote section's part a client's version has (sections §8.1)
  if (c.$defs) out.$defs = strip(c.$defs, true);
  out.components = components;
  out.actions = actions;
  return out;
}
