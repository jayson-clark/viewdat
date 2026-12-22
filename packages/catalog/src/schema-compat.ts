/** Whether a JSON Schema accepts less than an earlier one: what makes a prop or param change incompatible (catalog-format §3). */
import type { CatalogJson, JsonSchema } from "./json.js";

type Defs = CatalogJson["$defs"];
export const obj = (x: unknown): x is JsonSchema => typeof x === "object" && x !== null && !Array.isArray(x);
const typeSet = (t: unknown): Set<string> | undefined => (t === undefined ? undefined : new Set(Array.isArray(t) ? (t as string[]) : [t as string]));

function deref(s: JsonSchema, defs: Defs): JsonSchema {
  const ref = s.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) return s;
  const target = (defs as Record<string, JsonSchema> | undefined)?.[ref.slice(8)];
  if (!target) return s;
  const { $ref: _ref, ...rest } = s;
  return { ...target, ...rest };
}

/** The values a schema's `const`/`enum` allows, or undefined when unconstrained. */
function allowed(s: JsonSchema): unknown[] | undefined {
  if ("const" in s) return [s.const];
  return Array.isArray(s.enum) ? s.enum : undefined;
}

/** The JSON types a schema accepts (`integer` included in `number`), or undefined when unconstrained. */
function acceptedTypes(s0: JsonSchema, defs: Defs, depth = 0): Set<string> | undefined {
  if (depth > 16) return undefined;
  const s = deref(s0, defs);
  const branches = (s.anyOf ?? s.oneOf) as JsonSchema[] | undefined;
  if (branches) {
    const all = new Set<string>();
    for (const b of branches) {
      if (!obj(b)) return undefined;
      const { anyOf: _a, oneOf: _o, ...rest } = s;
      const t = acceptedTypes({ ...rest, ...b }, defs, depth + 1);
      if (!t) return undefined;
      for (const x of t) all.add(x);
    }
    return all;
  }
  const t = typeSet(s.type);
  if (t) return t;
  const values = allowed(s);
  if (values) return new Set(values.map((v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v)));
  return undefined;
}

/** True when every JSON type the old schema accepts is still accepted by the new one. */
export function typeWidened(o: JsonSchema, n: JsonSchema, od: Defs, nd: Defs): boolean {
  const ot = acceptedTypes(o, od);
  const nt = acceptedTypes(n, nd);
  if (!nt) return true;
  if (!ot) return false;
  for (const t of ot) if (!nt.has(t) && !(t === "integer" && nt.has("number"))) return false;
  return true;
}

/** Effective [value, exclusive] lower/upper bound from the inclusive and exclusive keywords. */
function bound(s: JsonSchema, lower: boolean): [number, boolean] | undefined {
  const incl = s[lower ? "minimum" : "maximum"];
  const excl = s[lower ? "exclusiveMinimum" : "exclusiveMaximum"];
  const a = typeof incl === "number" ? incl : undefined;
  const b = typeof excl === "number" ? excl : undefined;
  if (a === undefined && b === undefined) return undefined;
  if (a === undefined) return [b!, true];
  if (b === undefined) return [a, false];
  if (a === b) return [a, true];
  return (lower ? a > b : a < b) ? [a, false] : [b, true];
}

/** True when `n` is a tighter bound than `o`. */
function tighter(o: [number, boolean] | undefined, n: [number, boolean] | undefined, lower: boolean): boolean {
  if (!n) return false;
  if (!o) return true;
  if (n[0] !== o[0]) return lower ? n[0] > o[0] : n[0] < o[0];
  return n[1] && !o[1];
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const PLAIN_BOUNDS = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"] as const;

/**
 * Paths (subject strings) where `n` accepts less than `o`: some value valid under the old schema is invalid
 * under the new one. Both directions of data flow need this: a new client must still render everything an old
 * server sent (props), and a new server must still accept everything an old client sends (action params).
 * `allOf`, `not`, `if`/`then`, `prefixItems` and `patternProperties` are not analysed.
 */
export function narrowings(o0: JsonSchema, n0: JsonSchema, path: string, od: Defs, nd: Defs, top = false, depth = 0): string[] {
  if (depth > 16) return [];
  if (typeof o0.$ref === "string" && o0.$ref === n0.$ref && sameJson(od, nd)) return [];
  const o = deref(o0, od);
  const n = deref(n0, nd);
  const recurse = (a: JsonSchema, b: JsonSchema, p: string) => narrowings(a, b, p, od, nd, false, depth + 1);
  const found: string[] = [];
  const hit = (p = path) => found.push(p);

  // Unions: every old branch must fit the new schema; for a new union, the old schema must fit some branch.
  const ob = (o.anyOf ?? o.oneOf) as JsonSchema[] | undefined;
  const nb = (n.anyOf ?? n.oneOf) as JsonSchema[] | undefined;
  const { anyOf: _a, oneOf: _o, ...oRest } = o;
  const { anyOf: _a2, oneOf: _o2, ...nRest } = n;
  if (ob) {
    if (ob.some((b) => obj(b) && recurse({ ...oRest, ...b }, n, path).length > 0)) hit();
    return found;
  }
  if (nb) {
    if (recurse(o, nRest, path).length > 0) hit();
    else if (!nb.some((b) => obj(b) && recurse(o, { ...nRest, ...b }, path).length === 0)) hit();
    return found;
  }

  if (!top) {
    const ot = typeSet(o.type);
    const nt = typeSet(n.type);
    if (nt && (!ot || [...ot].some((t) => !nt.has(t) && !(t === "integer" && nt.has("number"))))) hit();
  }

  const oa = allowed(o);
  const na = allowed(n);
  if (na && (!oa || oa.some((v) => !na.some((w) => sameJson(v, w))))) hit();

  if (typeof n.pattern === "string" && n.pattern !== o.pattern) hit();
  if (typeof n.format === "string" && n.format !== o.format) hit();

  for (const lower of [true, false]) {
    if (tighter(bound(o, lower), bound(n, lower), lower)) hit();
  }
  for (const k of PLAIN_BOUNDS) {
    const nv = n[k];
    if (typeof nv !== "number") continue;
    const ov = o[k];
    const isMin = k.startsWith("min");
    if (typeof ov !== "number" || (isMin ? nv > ov : nv < ov)) hit();
  }
  if (typeof n.multipleOf === "number") {
    const ratio = typeof o.multipleOf === "number" ? o.multipleOf / n.multipleOf : NaN;
    if (!(ratio >= 1 && Math.abs(ratio - Math.round(ratio)) < 1e-9)) hit();
  }
  if (n.uniqueItems === true && o.uniqueItems !== true) hit();

  // Objects.
  const oreq = new Set((o.required ?? []) as string[]);
  const nreq = (n.required ?? []) as string[];
  const oprops = (o.properties ?? {}) as Record<string, JsonSchema>;
  const nprops = (n.properties ?? {}) as Record<string, JsonSchema>;
  const sub = (name: string) => `${path}.${name}`;
  for (const name of nreq) if (!oreq.has(name)) hit(sub(name));
  const oExtra = o.additionalProperties;
  const nExtra = n.additionalProperties;
  if (nExtra === false && oExtra !== false) hit();
  for (const [name, os] of Object.entries(oprops)) {
    const ns = nprops[name];
    if (ns) found.push(...recurse(os, ns, sub(name)));
    else if (nExtra === false) hit(sub(name));
    else if (obj(nExtra)) found.push(...recurse(os, nExtra, sub(name)));
  }
  for (const [name, ns] of Object.entries(nprops)) {
    if (oprops[name] || oExtra === false) continue;
    found.push(...recurse(obj(oExtra) ? oExtra : {}, ns, sub(name)));
  }
  if (obj(nExtra) && oExtra !== false) found.push(...recurse(obj(oExtra) ? oExtra : {}, nExtra, path));

  // Arrays.
  if (obj(n.items) && n.items !== undefined) found.push(...recurse(obj(o.items) ? o.items : {}, n.items, `${path}[]`));
  else if (n.items === false && o.items !== false) hit();

  return [...new Set(found)];
}
