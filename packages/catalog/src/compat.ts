import type { CatalogJson, JsonSchema } from "./json.js";
import { narrowings, obj, typeWidened } from "./schema-compat.js";

/**
 * Checks catalog evolution (catalog-format §3). Returns violation codes such as
 * `removed_prop:Badge.max`, sorted; empty means compatible. Codes are listed in
 * spec/conformance/README.md.
 */
export function checkCatalogCompat(old: CatalogJson, next: CatalogJson): string[] {
  const out = new Set<string>();
  const v = next.version;
  let added = false;

  /** Something new: installed apps at the old version don't have it, so servers must be able to tell from its `since`. */
  const add = (subject: string, since: number) => {
    added = true;
    if (v > old.version && since <= old.version) out.add(`since_too_low:${subject}`);
  };
  /** Something both have: with a lower `since`, servers would send it to apps that don't have it. */
  const keep = (subject: string, was: number, is: number) => {
    if (is < was) out.add(`since_lowered:${subject}`);
  };
  const sinceOf = (s: JsonSchema | undefined, owner: number) => (typeof s?.["x-viewdat-since"] === "number" ? s["x-viewdat-since"] : owner);
  /** Whether a children or slot restriction no longer allows a type it allowed. */
  const narrowed = (o: string[] | undefined, n: string[] | undefined) => n !== undefined && (!o || o.some((t) => !n.includes(t)));

  const props = (s: JsonSchema | undefined) => (s?.properties ?? {}) as Record<string, JsonSchema>;
  const required = (s: JsonSchema | undefined) => new Set((s?.required ?? []) as string[]);

  function compareFields(
    subject: string,
    oldS: JsonSchema | undefined,
    newS: JsonSchema | undefined,
    [oldSince, newSince]: [number, number],
    removedCode: string,
  ) {
    const op = props(oldS);
    const np = props(newS);
    const oreq = required(oldS);
    const nreq = required(newS);
    for (const [name, o] of Object.entries(op)) {
      const n = np[name];
      if (!n) {
        out.add(`${removedCode}:${subject}.${name}`);
        continue;
      }
      if (nreq.has(name) && !oreq.has(name)) out.add(`made_required:${subject}.${name}`);
      // Without marks of their own, both follow the owner's since, which is compared itself.
      if (o["x-viewdat-since"] !== undefined || n["x-viewdat-since"] !== undefined) keep(`${subject}.${name}`, sinceOf(o, oldSince), sinceOf(n, newSince));
      // A different `type` is breaking only when the new schema rejects a type the old one accepted;
      // widening (`string` → `anyOf[string, null]`, `integer` → `number`) is left to `narrowings`.
      if (o.type !== undefined && JSON.stringify(o.type) !== JSON.stringify(n.type) && !typeWidened(o, n, old.$defs, next.$defs)) {
        out.add(`type_changed:${subject}.${name}`);
      } else {
        for (const path of narrowings(o, n, `${subject}.${name}`, old.$defs, next.$defs, true)) out.add(`type_narrowed:${path}`);
      }
    }
    for (const [name, n] of Object.entries(np)) {
      if (op[name]) continue;
      add(`${subject}.${name}`, sinceOf(n, newSince));
      // Servers that don't know it yet never send it.
      if (nreq.has(name)) out.add(`made_required:${subject}.${name}`);
    }
  }

  if (next.name !== old.name) out.add("catalog_renamed");

  // Components
  const oc = old.components ?? {};
  const nc = next.components ?? {};
  for (const [name, o] of Object.entries(oc)) {
    const n = nc[name];
    if (!n) {
      out.add(`removed_component:${name}`);
      continue;
    }
    keep(name, o.since, n.since);
    compareFields(name, o.props, n.props, [o.since, n.since], "removed_prop");
    // Bindable has no since of its own, so it can't change on a prop that installed apps have.
    for (const p of Object.keys(props(o.props)))
      if (props(n.props)[p] && (o.bindable ?? []).includes(p) !== (n.bindable ?? []).includes(p)) out.add(`bindable_changed:${name}.${p}`);
    for (const [e, was] of Object.entries(o.events ?? {})) {
      const is = n.events?.[e];
      if (is) keep(`${name}.${e}`, was.since, is.since);
      else out.add(`removed_event:${name}.${e}`);
    }
    for (const [s, was] of Object.entries(o.slots ?? {})) {
      const is = n.slots?.[s];
      if (!is) {
        out.add(`removed_slot:${name}.${s}`);
        continue;
      }
      keep(`${name}.${s}`, was.since, is.since);
      if (narrowed(was.types, is.types)) out.add(`children_narrowed:${name}.${s}`);
    }
    // Children have no since either: a component that should start taking some gets a slot.
    const types = (c: typeof o.children) => (typeof c === "object" ? c.types : undefined);
    if (o.children && !n.children) out.add(`children_removed:${name}`);
    else if (!o.children && n.children) out.add(`children_added:${name}`);
    else if (o.children && narrowed(types(o.children), types(n.children))) out.add(`children_narrowed:${name}`);
    for (const [e, is] of Object.entries(n.events ?? {})) if (!o.events?.[e]) add(`${name}.${e}`, is.since);
    for (const [s, is] of Object.entries(n.slots ?? {})) if (!o.slots?.[s]) add(`${name}.${s}`, is.since);
  }
  for (const [name, n] of Object.entries(nc)) if (!oc[name]) add(name, n.since);

  // App actions
  const oa = old.actions ?? {};
  const na = next.actions ?? {};
  for (const [name, o] of Object.entries(oa)) {
    const n = na[name];
    if (!n) {
      out.add(`removed_action:${name}`);
      continue;
    }
    keep(name, o.since, n.since);
    compareFields(name, o.params, n.params, [o.since, n.since], "removed_param");
  }
  for (const [name, n] of Object.entries(na)) if (!oa[name]) add(name, n.since);

  // Tokens
  const ot = old.tokens ?? {};
  const nt = next.tokens ?? {};
  for (const [group, values] of Object.entries(ot)) {
    for (const [value, was] of Object.entries(values)) {
      const is = nt[group]?.[value];
      if (is === undefined) out.add(`removed_token_value:${group}.${value}`);
      else keep(`${group}.${value}`, was, is);
    }
  }
  for (const [group, values] of Object.entries(nt)) {
    for (const [value, is] of Object.entries(values)) if (ot[group]?.[value] === undefined) add(`${group}.${value}`, is);
  }

  // Breakpoints already listed keep their relative order (catalog-format §3).
  const nb = next.breakpoints ?? [];
  const kept = (old.breakpoints ?? []).filter((b) => nb.includes(b));
  if (kept.join() !== nb.filter((b) => kept.includes(b)).join()) out.add("breakpoints_reordered");

  // A part's adoption history is fixed: installed apps report their part versions from it (catalog-format §4).
  for (const [part, table] of Object.entries(old.parts ?? {}))
    for (const [k, was] of Object.entries(table)) if (next.parts?.[part]?.[k] !== was) out.add(`part_changed:${part}.${k}`);

  for (const issue of checkCatalog(next)) out.add(issue);
  if (added && v <= old.version) out.add("version_not_increased");
  else if (v < old.version) out.add("version_not_increased");
  return [...out].sort();
}

/** Checks one catalog on its own: since values, names it refers to, and $defs consistency. */
export function checkCatalog(cat: CatalogJson): string[] {
  const out: string[] = [];
  const v = cat.version;
  // Names in `children.types`, slot `types`, and `deprecated.use` must exist.
  const known = (where: string, names: (string | undefined)[], kind: "component" | "action" = "component") => {
    const all = (kind === "component" ? cat.components : cat.actions) ?? {};
    for (const n of names) if (n !== undefined && !Object.hasOwn(all, n)) out.push(`unknown_${kind}:${where}.${n}`);
  };
  for (const [name, c] of Object.entries(cat.components ?? {})) {
    if (typeof c.children === "object") known(name, c.children.types);
    for (const [s, slot] of Object.entries(c.slots ?? {})) known(`${name}.${s}`, slot.types ?? []);
    known(name, [c.deprecated?.use]);
    for (const p of c.bindable ?? []) if (!Object.hasOwn((c.props?.properties ?? {}) as object, p)) out.push(`unknown_prop:${name}.${p}`);
    if (c.since > v) out.push(`since_too_high:${name}`);
    for (const [p, s] of Object.entries((c.props?.properties ?? {}) as Record<string, JsonSchema>)) {
      const ps = s["x-viewdat-since"];
      if (typeof ps === "number" && ps > v) out.push(`since_too_high:${name}.${p}`);
    }
    for (const [e, s] of Object.entries(c.events ?? {})) if (s.since > v) out.push(`since_too_high:${name}.${e}`);
    for (const [sl, s] of Object.entries(c.slots ?? {})) if (s.since > v) out.push(`since_too_high:${name}.${sl}`);
  }
  for (const [name, a] of Object.entries(cat.actions ?? {})) {
    known(name, [a.deprecated?.use], "action");
    if (a.since > v) out.push(`since_too_high:${name}`);
    for (const [p, s] of Object.entries((a.params?.properties ?? {}) as Record<string, JsonSchema>)) {
      const ps = s["x-viewdat-since"];
      if (typeof ps === "number" && ps > v) out.push(`since_too_high:${name}.${p}`);
    }
  }
  // `breakpoints` lists exactly the values of the breakpoint group (catalog-format §2).
  const bp = Object.keys(cat.tokens?.breakpoint ?? {});
  const order = cat.breakpoints ?? [];
  if (bp.length !== order.length || new Set(order).size !== order.length || bp.some((b) => !order.includes(b))) out.push("breakpoints_mismatch");
  // A token-typed prop or param whose group the catalog doesn't declare (a breakpoint map needs the breakpoint group).
  const refs = (name: string, schema: JsonSchema | undefined) => {
    for (const [p, raw] of Object.entries((schema?.properties ?? {}) as Record<string, JsonSchema>)) {
      const map = raw["x-viewdat-breakpoints"] === true;
      const s = map ? (((raw.anyOf as JsonSchema[] | undefined)?.[0] ?? {}) as JsonSchema) : raw;
      const ref = s.$ref ?? (s.items as JsonSchema | undefined)?.$ref;
      if (typeof ref === "string" && ref.startsWith("#/$defs/tokens.") && !cat.$defs?.[ref.slice(8)]) out.push(`missing_token_group:${name}.${p}`);
      else if (map && !cat.$defs?.["tokens.breakpoint"]) out.push(`missing_token_group:${name}.${p}`);
    }
  };
  for (const [name, c] of Object.entries(cat.components ?? {})) refs(name, c.props);
  for (const [name, a] of Object.entries(cat.actions ?? {})) refs(name, a.params);
  // Breakpoint maps are for component props: layout is the component's concern (catalog-format §2).
  for (const [name, a] of Object.entries(cat.actions ?? {}))
    for (const [p, s] of Object.entries((a.params?.properties ?? {}) as Record<string, JsonSchema>))
      if (s["x-viewdat-breakpoints"] === true) out.push(`breakpoints_in_params:${name}.${p}`);
  const tokens = cat.tokens ?? {};
  for (const [group, values] of Object.entries(tokens)) {
    for (const [value, since] of Object.entries(values)) if (since > v) out.push(`token_since_too_high:${group}.${value}`);
    const listed = cat.$defs?.[`tokens.${group}`]?.enum;
    const want = Object.keys(values);
    if (!listed || listed.length !== want.length || want.some((x) => !listed.includes(x))) out.push(`defs_mismatch:tokens.${group}`);
  }
  for (const key of Object.keys(cat.$defs ?? {})) {
    if (key.startsWith("tokens.") && !tokens[key.slice(7)]) out.push(`defs_mismatch:${key}`);
  }
  // Parts: each adopting version is this catalog's, and a newer part version is adopted later (catalog-format §4).
  for (const [part, table] of Object.entries(cat.parts ?? {})) {
    let prev = 0;
    for (const k of Object.keys(table)
      .map(Number)
      .sort((a, b) => a - b)) {
      const at = table[String(k)]!;
      if (at > v) out.push(`part_since_too_high:${part}.${k}`);
      if (at <= prev) out.push(`part_not_increasing:${part}.${k}`);
      prev = at;
    }
  }
  return out;
}

/**
 * Structural check of a catalog.json read from disk (spec/schema/catalog.schema.json, the parts tools
 * rely on). Returns human-readable problems; empty means the shape is usable. Zod-free.
 */
export function catalogJsonErrors(v: unknown): string[] {
  const out: string[] = [];
  if (!obj(v)) return ["catalog.json must be a JSON object"];
  if (v.client === true) return ["it is a client catalog (`viewdat export --client`), which has no schemas: pass the full catalog.json"];
  const posInt = (x: unknown) => Number.isInteger(x) && (x as number) >= 1;
  const strings = (x: unknown) => Array.isArray(x) && x.every((s) => typeof s === "string");
  if (typeof v.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(v.name)) out.push("`name` must be a lowercase name (a-z, 0-9, -)");
  if (!posInt(v.version)) out.push("`version` must be a positive integer");
  if (typeof v.minProtocol !== "string") out.push("`minProtocol` must be a protocol version string");
  if (v.tokens !== undefined) {
    if (!obj(v.tokens)) out.push("`tokens` must be an object");
    else
      for (const [g, values] of Object.entries(v.tokens)) {
        if (!obj(values) || !Object.values(values).every(posInt)) out.push(`tokens.${g} must map each value to a positive integer since`);
      }
  }
  if (v.breakpoints !== undefined && !strings(v.breakpoints)) out.push("`breakpoints` must be an array of strings");
  if (v.parts !== undefined) {
    if (!obj(v.parts)) out.push("`parts` must be an object");
    else
      for (const [p, table] of Object.entries(v.parts)) {
        if (!/^[a-z][a-z0-9-]*$/.test(p)) out.push(`parts: "${p}" must be a catalog name`);
        if (!obj(table) || !Object.entries(table).every(([k, x]) => /^[1-9]\d*$/.test(k) && posInt(x)))
          out.push(`parts.${p} must map part versions to positive integer catalog versions`);
      }
  }
  if (v.$defs !== undefined && !obj(v.$defs)) out.push("`$defs` must be an object");
  const sinceMap = (where: string, m: unknown) => {
    if (m === undefined) return;
    if (!obj(m)) return void out.push(`${where} must be an object`);
    for (const [k, e] of Object.entries(m)) {
      if (!obj(e) || !posInt(e.since)) out.push(`${where}.${k}.since must be a positive integer`);
      else if (e.types !== undefined && !strings(e.types)) out.push(`${where}.${k}.types must be an array of strings`);
    }
  };
  if (!obj(v.components)) out.push("`components` must be an object");
  else
    for (const [name, c] of Object.entries(v.components)) {
      const at = `components.${name}`;
      if (!obj(c)) {
        out.push(`${at} must be an object`);
        continue;
      }
      if (!posInt(c.since)) out.push(`${at}.since must be a positive integer`);
      if (!obj(c.props)) out.push(`${at}.props must be a JSON Schema object`);
      if (c.bindable !== undefined && !strings(c.bindable)) out.push(`${at}.bindable must be an array of strings`);
      if (c.children !== undefined && typeof c.children !== "boolean" && !(obj(c.children) && strings(c.children.types))) {
        out.push(`${at}.children must be a boolean or { types: string[] }`);
      }
      sinceMap(`${at}.events`, c.events);
      sinceMap(`${at}.slots`, c.slots);
    }
  if (v.actions !== undefined) {
    if (!obj(v.actions)) out.push("`actions` must be an object");
    else
      for (const [name, a] of Object.entries(v.actions)) {
        if (!obj(a) || !posInt(a.since)) out.push(`actions.${name}.since must be a positive integer`);
        else if (a.params !== undefined && !obj(a.params)) out.push(`actions.${name}.params must be a JSON Schema object`);
      }
  }
  return out;
}
