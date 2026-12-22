/** Including catalogs in another (catalog-format §4): their items under this catalog's versions, and the parts they make. */
import type { z } from "zod";
import type { ActionDef, Catalog, ComponentDef, Deprecated, Include, Since, SlotSpec } from "./define.js";
import { isCatalog, partVersion, type PartTable } from "./info.js";

/** A catalog while `defineCatalog` puts it together: what it declares itself, then what its includes add. */
export interface Draft {
  name: string;
  version: number;
  minProtocol: string;
  tokens: Record<string, Record<string, Since>>;
  components: Record<string, ComponentDef>;
  actions: Record<string, ActionDef>;
  parts: Record<string, Record<number, number>>;
  /** The part each included component or action came from (`"component Name"` → part name). */
  origin: Map<string, string>;
  errors: string[];
}

/** Each catalog's `origin`, for the catalogs that include it. */
export const origins = new WeakMap<object, ReadonlyMap<string, string>>();

/** A key that is an integer: an object lists these first, in numeric order. */
export const INTEGER_KEY = /^[1-9]\d*$/;

/** What the includes of one catalog share. */
interface Shared {
  draft: Draft;
  /** The token groups the app declares itself: they must have every value an included catalog needs. */
  ownGroups: ReadonlySet<string>;
  /** Where each component and action came from so far (`"component Name"` → "the app", or an included catalog's name). */
  owner: Map<string, string>;
  /** The parts included directly. Each supplies its own items, also where another include carries it (catalog-format §4). */
  direct: ReadonlySet<string>;
  /** Parts that only other includes carry, composed into this catalog's versions: part → part version → app version. */
  nested: Draft["parts"];
  /** Parts included directly that another include carries too, to compare once every include is added. */
  carried: { via: string; part: string; table: PartTable; adopted: [number, number][] }[];
}

/** Adds the components, actions, token groups, and parts of `include` to the app's own, and raises `minProtocol` to what they need. */
export function applyIncludes(draft: Draft, include: readonly Include[]): void {
  const { errors, parts } = draft;
  const shared: Shared = {
    draft,
    ownGroups: new Set(Object.keys(draft.tokens)),
    owner: new Map(
      [...Object.keys(draft.components).map((n) => `component ${n}`), ...Object.keys(draft.actions).map((n) => `action ${n}`)].map((k) => [k, "the app"]),
    ),
    direct: new Set(include.flatMap((inc) => (isCatalog(inc?.catalog) ? [inc.catalog.name] : []))),
    nested: {},
    carried: [],
  };
  include.forEach((inc, i) => {
    if (!isCatalog(inc?.catalog)) return void errors.push(`include[${i}]: catalog is not a catalog from defineCatalog`);
    if (inc.catalog.name === draft.name) return void errors.push(`include "${draft.name}": a catalog can't include one with its own name`);
    const adopted = adoptedVersions(draft, inc);
    if (adopted) new Inclusion(shared, inc.catalog, adopted).add();
  });
  for (const [part, table] of Object.entries(shared.nested)) parts[part] = increasing(table);
  // A part carried by another include must be no newer, at each app version, than the one the app includes itself.
  for (const { via, part, table, adopted } of shared.carried) {
    for (const [a, h] of adopted) {
      const carried = partVersion({ parts: { [part]: table } }, part, a);
      const own = partVersion({ parts }, part, h);
      if (carried !== undefined && (own === undefined || carried > own))
        errors.push(
          `${via}@${a} (adopted at ${h}) includes ${part}@${carried}, newer than the ${part}${own === undefined ? "" : `@${own}`} this catalog has at ${h}: adopt it first`,
        );
    }
  }
  for (const inc of include) if (isCatalog(inc?.catalog)) checkOrder(draft, inc.catalog);
}

/** An include's `adopted`, as pairs of its version and the app's; undefined, with the errors noted, when it is malformed. */
function adoptedVersions({ version, errors }: Draft, { catalog, adopted }: Include): [number, number][] | undefined {
  const label = `include "${catalog.name}"`;
  const before = errors.length;
  if (!adopted || typeof adopted !== "object") errors.push(`${label}: adopted must map package versions to app versions`);
  const out: [number, number][] = [];
  for (const [k, v] of Object.entries(adopted ?? {})) {
    if (!INTEGER_KEY.test(k) || Number(k) > catalog.version)
      errors.push(`${label}: adopted key "${k}" must be a version of ${catalog.name} (1 to ${catalog.version})`);
    else if (!Number.isInteger(v) || v < 1 || v > version) errors.push(`${label}: adopted[${k}] must be an app version from 1 to ${version}`);
    else if (v <= (out.at(-1)?.[1] ?? 0)) errors.push(`${label}: adopted app versions must increase with package versions (${k} -> ${v})`);
    else out.push([Number(k), v]);
  }
  return errors.length > before ? undefined : out;
}

/** Adds one included catalog to the draft. */
class Inclusion {
  private readonly draft: Draft;
  private readonly label: string;

  constructor(
    private readonly shared: Shared,
    private readonly cat: Catalog,
    private readonly adopted: [number, number][],
  ) {
    this.draft = shared.draft;
    this.label = `include "${cat.name}"`;
  }

  add(): void {
    this.addParts();
    this.addTokens();
    this.addComponents();
    this.addActions();
    if (minor(this.cat.minProtocol) > minor(this.draft.minProtocol)) this.draft.minProtocol = this.cat.minProtocol;
  }

  /** The app version of a package `since`: that of the first adopted package version at least `since`. */
  private readonly map = (since: Since): Since | undefined => this.adopted.find(([k]) => k >= since)?.[1];

  /** Whether an adopted version has the component or action, so references to it stay. */
  private has(defs: Record<string, { since: Since }>): (name: string) => boolean {
    return (name) => Object.hasOwn(defs, name) && this.map(defs[name]!.since) !== undefined;
  }

  private addParts(): void {
    const { cat, draft, shared, adopted } = this;
    draft.parts[cat.name] = Object.fromEntries(adopted);
    for (const [part, table] of Object.entries(cat.parts ?? {})) {
      if (part === draft.name) draft.errors.push(`${this.label}: it includes ${draft.name}, the catalog including it`);
      else if (shared.direct.has(part)) shared.carried.push({ via: cat.name, part, table, adopted });
      else
        for (const [s, a] of Object.entries(table)) {
          const h = this.map(a);
          if (h === undefined) continue;
          const into = (shared.nested[part] ??= {});
          into[Number(s)] = Math.min(into[Number(s)] ?? h, h);
        }
    }
  }

  private addTokens(): void {
    const { tokens, errors } = this.draft;
    for (const [group, values] of Object.entries(this.cat.tokens)) {
      const own = this.shared.ownGroups.has(group);
      const into = tokens[group] ?? {};
      for (const [value, since] of Object.entries(values)) {
        const a = this.map(since);
        if (a === undefined) continue;
        if (!own) into[value] = Math.min(into[value] ?? a, a);
        else if (!Object.hasOwn(into, value)) errors.push(`${this.label}: the app's "${group}" token group lacks "${value}", which ${this.cat.name} requires`);
      }
      if (!own && Object.keys(into).length) tokens[group] = into;
    }
  }

  private addComponents(): void {
    const { map } = this;
    const hasComponent = this.has(this.cat.components);
    for (const [name, def] of Object.entries(this.cat.components as Record<string, ComponentDef>)) {
      this.addItem("component", this.draft.components, name, def, (since) => {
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
        return {
          ...def,
          since,
          props,
          bindable: def.bindable.filter((p) => Object.hasOwn(props.shape, p)),
          events,
          slots,
          children: typeof def.children === "object" ? { types: def.children.types.filter(hasComponent) } : def.children,
          deprecated: remapDeprecated(def.deprecated, map, hasComponent),
        };
      });
    }
  }

  private addActions(): void {
    const { map } = this;
    const hasAction = this.has(this.cat.actions);
    for (const [name, def] of Object.entries(this.cat.actions)) {
      this.addItem("action", this.draft.actions, name, def, (since) => ({
        ...def,
        since,
        params: remapProps(def.params, map),
        deprecated: remapDeprecated(def.deprecated, map, hasAction),
      }));
    }
  }

  /** Adds a component or action as `remap` makes it, unless no adopted version has it or a directly included part supplies it. */
  private addItem<D extends { since: Since }>(kind: "component" | "action", into: Record<string, D>, name: string, def: D, remap: (since: Since) => D): void {
    const { cat, shared } = this;
    const { origin, errors } = this.draft;
    const key = `${kind} ${name}`;
    const since = this.map(def.since);
    /** The part it came from: this catalog itself, or one it includes. */
    const part = origins.get(cat)?.get(key) ?? cat.name;
    if (since === undefined || (part !== cat.name && shared.direct.has(part))) return;
    const had = shared.owner.get(key);
    if (had && part !== cat.name && origin.get(key) === part)
      errors.push(`${part} reaches this catalog through ${had} and ${cat.name}: include ${part} directly`);
    else if (had) errors.push(`${kind} "${name}" from ${cat.name} collides with the one from ${had}`);
    else {
      shared.owner.set(key, cat.name);
      origin.set(key, part);
      into[name] = remap(since);
    }
  }
}

/** catalog-format §2: the breakpoints a part declares keep their relative order in the catalog that takes them in. */
function checkOrder({ tokens, errors }: Draft, part: Catalog): void {
  const order = Object.keys(tokens.breakpoint ?? {});
  const theirs = (part.breakpoints ?? []).filter((b) => order.includes(b));
  const ours = order.filter((b) => theirs.includes(b));
  if (ours.join() !== theirs.join())
    errors.push(`the breakpoint order ${ours.join(", ")} disagrees with ${part.name}'s (${theirs.join(", ")}): list the breakpoint group narrowest first`);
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

/** The minor of a protocol version. */
const minor = (v: string) => Number(v.split(".")[1] ?? 0);
