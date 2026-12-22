/** Including catalogs in another (catalog-format §4): their items under this catalog's versions, and the parts they make. */
import type { z } from "zod";
import type { ActionDef, Catalog, ComponentDef, Deprecated, Include, Since, SlotSpec } from "./define.js";
import { isCatalog, partVersion, type PartTable } from "./info.js";

/** The part each included component or action came from (`"component Name"` → part name), for nested includes. */
export const origins = new WeakMap<object, ReadonlyMap<string, string>>();

/** A key that is an integer: an object lists these first, in numeric order. */
export const INTEGER_KEY = /^[1-9]\d*$/;

/** catalog-format §2: the breakpoints a part declares keep their relative order in the catalog that takes them in. */
export function sameOrder(part: Catalog<any, any, any>, tokens: Record<string, Record<string, Since>>, errors: string[]): void {
  const order = Object.keys(tokens.breakpoint ?? {});
  const theirs = (part.breakpoints ?? []).filter((b: string) => order.includes(b));
  const ours = order.filter((b) => theirs.includes(b));
  if (ours.join() !== theirs.join())
    errors.push(`the breakpoint order ${ours.join(", ")} disagrees with ${part.name}'s (${theirs.join(", ")}): list the breakpoint group narrowest first`);
}

/**
 * Adds the components, actions, and token groups of `include` to the app's own (mutating the maps) and
 * returns the catalog's `minProtocol` (the most demanding of the app's and the included catalogs').
 */
export function applyIncludes(
  include: readonly Include[],
  name: string,
  version: number,
  minProtocol: string,
  tokens: Record<string, Record<string, Since>>,
  components: Record<string, ComponentDef>,
  actions: Record<string, ActionDef>,
  parts: Record<string, Record<number, number>>,
  origin: Map<string, string>,
  errors: string[],
): string {
  const ownGroups = new Set(Object.keys(tokens));
  const owner = new Map<string, string>();
  for (const n of Object.keys(components)) owner.set(`component ${n}`, "the app");
  for (const n of Object.keys(actions)) owner.set(`action ${n}`, "the app");
  // A part included directly supplies its own components, also where another include carries it (catalog-format §4).
  const direct = new Set(include.map((inc) => (isCatalog(inc?.catalog) ? inc.catalog.name : undefined)).filter((n) => n !== undefined));
  /** Nested parts, composed into this catalog's versions: part → part version → app version. */
  const nested: Record<string, Record<number, number>> = {};
  /** For each include of a part that also includes a directly included part: the versions to check after the loop. */
  const checks: { via: string; part: string; table: PartTable; adopted: [number, number][] }[] = [];

  include.forEach((inc, i) => {
    const cat = inc?.catalog;
    if (!cat || !isCatalog(cat)) return void errors.push(`include[${i}]: catalog is not a catalog from defineCatalog`);
    const label = `include "${cat.name}"`;
    if (cat.name === name) return void errors.push(`${label}: a catalog can't include one with its own name`);
    const adopted = Object.entries(inc.adopted ?? {});
    const before = errors.length;
    if (!inc.adopted || typeof inc.adopted !== "object") errors.push(`${label}: adopted must map package versions to app versions`);
    let prev: [number, number] = [0, 0];
    for (const [k, v] of adopted) {
      const key = Number(k);
      if (!INTEGER_KEY.test(k) || key > cat.version) errors.push(`${label}: adopted key "${k}" must be a version of ${cat.name} (1 to ${cat.version})`);
      else if (!Number.isInteger(v) || v < 1 || v > version) errors.push(`${label}: adopted[${k}] must be an app version from 1 to ${version}`);
      else if (v <= prev[1]) errors.push(`${label}: adopted app versions must increase with package versions (${k} -> ${v})`);
      else prev = [key, v];
    }
    if (errors.length > before) return;

    /** The app version of a package `since`: the first adopted package version at least `since`. */
    const map = (since: Since): Since | undefined => {
      for (const [k, v] of adopted) if (Number(k) >= since) return v;
      return undefined;
    };
    parts[cat.name] = Object.fromEntries(adopted.map(([k, v]) => [Number(k), v]));
    for (const [part, table] of Object.entries(cat.parts ?? {})) {
      if (part === name) errors.push(`${label}: it includes ${name}, the catalog including it`);
      else if (direct.has(part)) checks.push({ via: cat.name, part, table, adopted: adopted.map(([k, v]) => [Number(k), v]) });
      else
        for (const [s, a] of Object.entries(table)) {
          const h = map(a);
          if (h === undefined) continue;
          const into = (nested[part] ??= {});
          into[Number(s)] = Math.min(into[Number(s)] ?? h, h);
        }
    }
    const from = origins.get(cat);
    /** The part an item of `cat` came from; skipped when that part is included directly (it supplies the item). */
    const partOf = (key: string) => from?.get(key) ?? cat.name;
    /** Whether an adopted version has the component or action, so references to it stay. */
    const has = (defs: Record<string, { since: Since }>) => (name: string) => Object.hasOwn(defs, name) && map(defs[name]!.since) !== undefined;
    const hasComponent = has(cat.components);
    const add = <D>(kind: "component" | "action", into: Record<string, D>, name: string, def: D) => {
      const key = `${kind} ${name}`;
      const part = partOf(key);
      const had = owner.get(key);
      if (had && part !== cat.name && origin.get(key) === part)
        errors.push(`${part} reaches this catalog through ${had} and ${cat.name}: include ${part} directly`);
      else if (had) errors.push(`${kind} "${name}" from ${cat.name} collides with the one from ${had}`);
      else {
        owner.set(key, cat.name);
        into[name] = def;
        origin.set(key, part);
      }
    };
    /** Whether an item comes from a part that is included directly, which supplies it instead. */
    const suppliedDirectly = (key: string) => partOf(key) !== cat.name && direct.has(partOf(key));

    for (const [group, values] of Object.entries(cat.tokens as Record<string, Record<string, Since>>)) {
      const into = tokens[group] ?? {};
      for (const [value, since] of Object.entries(values)) {
        const a = map(since);
        if (a === undefined) continue;
        if (ownGroups.has(group)) {
          if (!Object.hasOwn(into, value)) errors.push(`${label}: the app's "${group}" token group lacks "${value}", which ${cat.name} requires`);
        } else into[value] = Math.min(into[value] ?? a, a);
      }
      if (!ownGroups.has(group) && Object.keys(into).length) tokens[group] = into;
    }
    for (const [name, def] of Object.entries(cat.components as Record<string, ComponentDef>)) {
      const since = map(def.since);
      if (since === undefined || suppliedDirectly(`component ${name}`)) continue;
      const slots: Record<string, SlotSpec> = {};
      for (const [slot, spec] of Object.entries(def.slots)) {
        const s = map(typeof spec === "number" ? spec : (spec.since ?? 1));
        if (s === undefined) continue;
        slots[slot] = typeof spec === "number" || !spec.types ? s : { since: s, types: spec.types.filter(hasComponent) };
      }
      const events: Record<string, Since> = {};
      for (const [event, e] of Object.entries(def.events)) {
        const s = map(e);
        if (s !== undefined) events[event] = s;
      }
      const props = remapProps(def.props, map);
      add("component", components, name, {
        ...def,
        since,
        props,
        bindable: def.bindable.filter((p) => Object.hasOwn(props.shape, p)),
        events,
        slots,
        children: typeof def.children === "object" ? { types: def.children.types.filter(hasComponent) } : def.children,
        deprecated: remapDeprecated(def.deprecated, map, hasComponent),
      });
    }
    for (const [name, def] of Object.entries(cat.actions as Record<string, ActionDef>)) {
      const since = map(def.since);
      if (since !== undefined && !suppliedDirectly(`action ${name}`))
        add("action", actions, name, {
          ...def,
          since,
          params: remapProps(def.params, map),
          deprecated: remapDeprecated(def.deprecated, map, has(cat.actions)),
        });
    }
    if (minor(cat.minProtocol) > minor(minProtocol)) minProtocol = cat.minProtocol;
  });
  for (const [part, table] of Object.entries(nested)) parts[part] = increasing(table);
  // A part carried by another include must be no newer, at each app version, than the one the app includes itself.
  for (const { via, part, table, adopted } of checks) {
    for (const [a, h] of adopted) {
      const carried = partVersion({ parts: { [part]: table } }, part, a);
      const own = partVersion({ parts }, part, h);
      if (carried !== undefined && (own === undefined || carried > own))
        errors.push(
          `${via}@${a} (adopted at ${h}) includes ${part}@${carried}, newer than the ${part}${own === undefined ? "" : `@${own}`} this catalog has at ${h}: adopt it first`,
        );
    }
  }
  return minProtocol;
}

/** A parts table without versions adopted no earlier than a newer one (they add nothing). */
function increasing(table: Record<number, number>): Record<number, number> {
  const out: Record<number, number> = {};
  let floor = Number.POSITIVE_INFINITY;
  for (const k of Object.keys(table)
    .map(Number)
    .sort((x, y) => y - x)) {
    const v = table[k]!;
    if (v < floor) out[k] = floor = v;
  }
  return out;
}

function remapDeprecated(d: Deprecated | undefined, map: (s: Since) => Since | undefined, has: (name: string) => boolean): Deprecated | undefined {
  const since = d && map(d.since);
  return d && since !== undefined ? { since, ...(d.use !== undefined && has(d.use) ? { use: d.use } : {}) } : undefined;
}

/** Maps the `since` of each prop of an included component or action; props no adopted version covers are dropped. */
function remapProps<P extends z.ZodObject>(props: P, map: (s: Since) => Since | undefined): P {
  let out: z.ZodObject = props;
  const drop: Record<string, true> = {};
  const set: Record<string, z.ZodType> = {};
  for (const [key, schema] of Object.entries(props.shape as Record<string, z.ZodType>)) {
    const meta = schema.meta();
    if (typeof meta?.since !== "number") continue;
    const s = map(meta.since);
    if (s === undefined) drop[key] = true;
    else if (s !== meta.since) set[key] = schema.meta({ ...meta, since: s });
  }
  if (Object.keys(drop).length) out = out.omit(drop);
  if (Object.keys(set).length) out = out.extend(set);
  return out as P;
}

// The minor of a protocol version, compared as an integer.
const minor = (v: string) => Number(v.split(".")[1] ?? 0);
