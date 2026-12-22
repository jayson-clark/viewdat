import type {
  Action,
  Animate,
  Document,
  InsertOp,
  MoveOp,
  Node,
  Op,
  OptimisticOp,
  RemoveOp,
  ReplaceOp,
  RootOp,
  ServerAction,
  UpdateOp,
  Value,
} from "@viewdat/protocol";
import { BUILTIN_ACTIONS, PROTOCOL_VERSION, isEnvRef, isLiteral, isStateRef, isThemeId } from "@viewdat/protocol";
import { infoOf } from "@viewdat/catalog/internal";
import { isBreakpointMap, type Catalog, type CatalogInfo, type ComponentDef, type ActionDef } from "@viewdat/catalog";
import type { z } from "zod";
import { ViewdatError, consoleLogger, type Logger } from "./errors.js";
import { routedPath, type Sealer, Unsealable } from "./seal.js";
import { isDeferRef, isSectionRef, toOps, type OpList, type Source, type SourceDocument, type SourceOp, type SourceNode } from "./types.js";

/** The app's mode: `"development"` adds checks and warnings (output validation by default, undeclared `varies`); `"production"` is for deployed apps. */
export type Mode = "development" | "production";

export interface EncoderOptions {
  /**
   * The server's catalog. With it, output is checked against the client's
   * catalog `version` (catalog-format §3). Without it, the encoder only
   * canonicalizes.
   */
  catalog?: Catalog<any, any, any>;
  /** The client's catalog version (`Viewdat-Catalog: name@N`). Default: the catalog's own version. */
  version?: number;
  /** development: anything too new throws. production: it is stripped and logged. Default "development". */
  mode?: Mode;
  /** Full Zod validation of props and app-action params. Default: `mode === "development"`. */
  validate?: boolean;
  logger?: Logger;
  /** What `seal: true` on a `server` action does (protocol §7.3.1). Default: `{ mode: "off" }`. */
  sealing?: SealContext;
  /**
   * The routed path seals bind, for ops answering an event request. Null (the default): there is none (a
   * published batch) or it doesn't decode, so sealing fails. Documents seal with their own `path`.
   */
  sealPath?: string | null;
  /** Write `$src` (protocol §3.3), which development always does; the whole-document preview sets it in any mode. Production output never has one. */
  src?: boolean;
}

/**
 * How an encoder treats `seal: true`. `off`: it fails the encoding (`500 internal`: there are no keys). `preview`:
 * the action keeps its plain `args` (section previews). `seal`: the action is sealed.
 */
export type SealContext = { mode: "off" } | { mode: "preview" } | { mode: "seal"; sealer: Sealer };

const OFF: SealContext = { mode: "off" };

/** The op kinds a `server` action's `optimistic` may hold (protocol §7.3.2). */
export const OPTIMISTIC: ReadonlySet<string> = new Set<string>(["replace", "update", "insert", "remove", "move", "root", "setState"]);

/** Whether running `a` sends an event: a `server` action, or a sequence with one in it. A `run` op can't (protocol §6.9). */
export const sendsEvent = (a: Action | undefined): boolean =>
  a?.do === "server" || (a?.do === "sequence" && Array.isArray(a.actions) && (a.actions as Action[]).some(sendsEvent));

const BUILTINS = new Set<string>(BUILTIN_ACTIONS);

/**
 * Encodes source output into canonical wire form (protocol §1: defaults and
 * empties omitted) and, given a catalog, checks it against the client's
 * catalog version in the same single pass of hash lookups. One encoder
 * handles one response.
 *
 * Too new (or unknown) for the client:
 * - a component: the node is kept if it has a `fallback` valid at the client's
 *   version (the client renders the fallback and the node stays targetable),
 *   otherwise it is removed (and an op whose node is removed is dropped);
 * - a prop, event, slot, token value, app action, or app-action param: stripped.
 * In development each of these throws instead.
 */
export class Encoder {
  private readonly info: CatalogInfo | undefined;
  private readonly catalog: Catalog<any, any, any> | undefined;
  private readonly version: number;
  private readonly dev: boolean;
  private readonly validate: boolean;
  private readonly logger: Logger;
  private readonly hasTransitions: boolean;
  private readonly src: boolean;
  private readonly sealing: SealContext;
  /** The routed path seals bind: the option's, or the document's once `seal` needs it (`docPath` is its source). */
  private sealPath: string | null;
  private docPath: string | undefined;
  private readonly types: Map<string, TypeTable> | undefined;
  /** > 0 while encoding a subtree the client never renders (unknown type with a fallback). */
  private unchecked = 0;
  /** Where the encoder is: names, and an index right after a list's name (see `where`). */
  private readonly path: (string | number)[] = [];
  private ids: Set<string> | null = null;
  /**
   * What was stripped (production), by message: how often, and where first. Paths are
   * formatted only for a message's first occurrence, and repeats are logged as a count.
   */
  private readonly stripped = new Map<string, { count: number; at: string }>();

  constructor(opts: EncoderOptions = {}) {
    this.catalog = opts.catalog;
    this.info = opts.catalog ? infoOf(opts.catalog) : undefined;
    this.version = opts.version ?? opts.catalog?.version ?? Infinity;
    this.dev = (opts.mode ?? "development") === "development";
    this.validate = opts.validate ?? this.dev;
    this.logger = opts.logger ?? consoleLogger;
    this.sealing = opts.sealing ?? OFF;
    this.sealPath = opts.sealPath ?? null;
    this.src = opts.src ?? this.dev;
    this.hasTransitions = !!this.info?.json.tokens?.transition;
    if (this.info) {
      let types = tables.get(this.info);
      if (!types) tables.set(this.info, (types = new Map()));
      this.types = types;
    }
  }

  // ── Entry points ──────────────────────────────────────────────────────────

  document(d: SourceDocument): Document {
    this.ids = this.dev ? new Set() : null;
    this.path.length = 0;
    this.path.push("root");
    if (this.sealing.mode === "seal") this.docPath = d.path ?? "/";
    // `null`: an empty view (protocol §2.1).
    const root = d.root === null ? null : this.encodeNode(d.root);
    this.path.pop();
    if (!root && d.root !== null) {
      this.flush();
      throw new ViewdatError("upgrade_required", {
        status: 426,
        message: `the document root (${describe(d.root)}) is not available at ${this.clientName()} and has no valid fallback`,
      });
    }
    // A document says the server's version, whatever its source says (protocol §8).
    const out: Document = { viewdat: PROTOCOL_VERSION, path: d.path ?? "/", root };
    if (d.theme !== undefined) out.theme = this.themeId(d.theme);
    if (d.state && hasKeys(d.state)) out.state = d.state;
    if (d.channels?.length) out.channels = d.channels;
    if (d.meta && hasKeys(d.meta)) out.meta = d.meta;
    if (d.options) {
      const o: Document["options"] = {};
      if (d.options.refreshOnFocus) o.refreshOnFocus = true;
      if (d.options.offline) o.offline = d.options.offline === "first" ? "first" : true;
      if (hasKeys(o)) out.options = o;
    }
    this.ids = null;
    this.flush();
    return out;
  }

  /** Encodes a batch. Falsy entries are skipped; ops emptied by stripping are dropped. */
  ops(list: OpList): Op[] {
    const out: Op[] = [];
    this.path.length = 0;
    const ops = toOps(list);
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i]!;
      this.ids = this.dev ? new Set() : null;
      this.path.push(`ops[${i}]`);
      const enc = this.op(o);
      this.path.pop();
      if (enc) out.push(enc);
    }
    this.ids = null;
    this.flush();
    return out;
  }

  /** Encodes one node; null if it was removed (production). */
  node(src: Source): Node | null {
    this.ids = this.dev ? new Set() : null;
    this.path.length = 0;
    try {
      return this.encodeNode(src);
    } finally {
      this.ids = null;
      this.flush();
    }
  }

  private encodeNode(src: Source): Node | null {
    if (typeof (src as SourceNode | undefined)?.type !== "string") {
      throw this.fail(
        "invalid_output",
        isSectionRef(src)
          ? `unexpanded section reference "${src.section}"`
          : isDeferRef(src)
            ? `unexpanded defer "${src.defer}"`
            : `not a node: ${JSON.stringify(src)}`,
      );
    }
    const n = src as SourceNode;
    const t = this.checking() ? this.table(n.type) : undefined;
    if (t) {
      const since = t.since;
      if (since === undefined || since > this.version) {
        if (n.fallback) {
          // The client renders the fallback; the node itself stays so ops can still target it.
          this.path.push("fallback");
          const fb = this.encodeNode(n.fallback);
          this.path.pop();
          if (fb) {
            this.unchecked++;
            try {
              const out = this.body(n, undefined, true);
              out.fallback = fb;
              return out;
            } finally {
              this.unchecked--;
            }
          }
        }
        this.reject(since === undefined ? `unknown component ${n.type}` : `component ${n.type} needs ${this.catalogAt(since)}`, "and has no valid fallback");
        return null;
      }
    }
    return this.body(n, t);
  }

  /** Encodes one action; null if it was stripped (production). */
  action(a: Action): Action | null {
    this.path.length = 0;
    try {
      return this.encodeAction(a);
    } finally {
      this.flush();
    }
  }

  private encodeAction(a: Action): Action | null {
    const d = a.do;
    let out: Action;
    switch (d) {
      case "server": {
        const s = a as ServerAction;
        const o: ServerAction = { do: "server", event: s.event };
        const sealed = (s as { seal?: boolean }).seal ? this.seal(s) : undefined;
        if (sealed !== undefined) o.sealed = sealed;
        // Already sealed elsewhere (a remote section's platform, sections §8.2): passed through unopened.
        else if (s.sealed !== undefined) o.sealed = s.sealed;
        else if (s.args !== undefined) o.args = s.args;
        this.env(s.args);
        if (s.send !== undefined && s.send !== "none") o.send = s.send;
        if (s.pending !== undefined) o.pending = s.pending;
        if (s.concurrency !== undefined && s.concurrency !== "queue") o.concurrency = s.concurrency;
        if (s.concurrencyKey !== undefined && s.concurrencyKey !== s.event) o.concurrencyKey = s.concurrencyKey;
        if (s.debounce !== undefined) o.debounce = s.debounce;
        if (s.sectionId !== undefined) o.sectionId = s.sectionId;
        if (s.optimistic) {
          const enc: OptimisticOp[] = [];
          for (let i = 0; i < s.optimistic.length; i++) {
            const p = s.optimistic[i] as SourceOp;
            this.path.push(`optimistic[${i}]`);
            if (!OPTIMISTIC.has(p.op)) throw this.fail("invalid_output", `${JSON.stringify(p.op)} is not allowed in optimistic (protocol §7.3.2)`);
            const e = this.op(p);
            this.path.pop();
            if (e) enc.push(e as OptimisticOp);
          }
          if (enc.length) o.optimistic = enc;
        }
        if (s.onError) {
          this.path.push("onError");
          const e = this.encodeAction(s.onError);
          this.path.pop();
          if (e) o.onError = e;
        }
        out = o;
        break;
      }
      case "navigate": {
        const s = a as Extract<Action, { do: "navigate" }>;
        this.env(s.to);
        this.env(s.replace);
        out = { do: "navigate", to: s.to };
        if (s.replace !== undefined && s.replace !== false) out.replace = s.replace;
        if (s.presentation !== undefined && s.presentation !== "push") out.presentation = s.presentation;
        break;
      }
      case "back":
        out = { do: "back" };
        break;
      case "openUrl":
        out = { do: "openUrl", url: (a as Extract<Action, { do: "openUrl" }>).url };
        this.env(out.url);
        break;
      case "setState":
        out = { do: "setState", values: (a as Extract<Action, { do: "setState" }>).values };
        this.env(out.values);
        break;
      case "toggleState":
        out = { do: "toggleState", key: (a as Extract<Action, { do: "toggleState" }>).key };
        break;
      case "refresh": {
        const { keep, within } = a as Extract<Action, { do: "refresh" }>;
        out = { do: "refresh" };
        if (keep?.length) out.keep = keep;
        if (within !== undefined) out.within = within;
        break;
      }
      case "apply": {
        const list = (a as Extract<Action, { do: "apply" }>).ops;
        const enc: Op[] = [];
        for (let i = 0; i < list.length; i++) {
          this.path.push(`ops[${i}]`);
          const o = this.op(list[i] as SourceOp);
          this.path.pop();
          if (o) enc.push(o);
        }
        out = { do: "apply", ops: enc };
        break;
      }
      case "sequence": {
        const list = (a as Extract<Action, { do: "sequence" }>).actions;
        const enc: Action[] = [];
        for (let i = 0; i < list.length; i++) {
          this.path.push(`actions[${i}]`);
          const s = this.encodeAction(list[i]!);
          this.path.pop();
          if (s) enc.push(s); // a stripped step is skipped; the rest still run
        }
        out = { do: "sequence", actions: enc };
        break;
      }
      default: {
        const r = this.appAction(a);
        if (!r) return null;
        out = r;
      }
    }
    if (a.once) out.once = true;
    return out;
  }

  /** The `sealed` of a `server` action that asked for one, or undefined when it keeps its plain `args` (a preview). */
  private seal(s: ServerAction): string | undefined {
    const sealing = this.sealing;
    if (sealing.mode === "preview") return undefined;
    if (sealing.mode === "off") throw this.fail("internal", `\`seal: true\` on "${s.event}" needs the app's sealKeys`);
    if (this.docPath !== undefined) [this.sealPath, this.docPath] = [routedPath(this.docPath), undefined];
    const path = this.sealPath;
    if (path === null) {
      throw this.fail(
        "internal",
        `can't seal "${s.event}": there is no view path to bind (a published batch has none, and a path must start with "/" and percent-decode as UTF-8)`,
      );
    }
    try {
      return sealing.sealer.seal(s.event, s.args, path);
    } catch (e) {
      if (e instanceof Unsealable) throw this.fail("internal", `can't seal "${s.event}": ${e.message}`);
      throw e;
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /** The catalog's facts about a component type, looked up once per catalog (shared by every encoder). */
  private table(type: string): TypeTable {
    const types = this.types!;
    let t = types.get(type);
    if (!t)
      types.set(type, (t = { since: this.info!.componentSince(type), children: this.info!.hasSlot(type, "children"), props: new Map(), events: new Map() }));
    return t;
  }

  private checking(): boolean {
    return this.info !== undefined && this.unchecked === 0;
  }

  /** `t`: the type's table when the node is checked (`checking()`), else undefined. */
  private body(n: SourceNode, t: TypeTable | undefined, skipFallback = false): Node {
    const info = this.info;
    const checking = t !== undefined;
    const V = this.version;
    const out: Node = { type: n.type };
    if (n.id !== undefined) {
      out.id = n.id;
      if (this.ids) {
        if (this.ids.has(n.id)) throw this.fail("invalid_output", `duplicate id "${n.id}"`);
        this.ids.add(n.id);
      }
    }
    const src = n.props;
    if (src) {
      // The source object is reused (its values already are) unless a key is dropped: then the kept keys are copied.
      let copy: Record<string, Value> | null = null;
      let kept = false;
      for (const k in src) {
        const v = src[k];
        let keep = v !== undefined;
        if (keep && t) {
          let p = t.props.get(k);
          if (p === undefined)
            t.props.set(k, (p = { since: info!.propSince(n.type, k), token: info!.propTokenGroup(n.type, k), map: info!.propBreakpoints(n.type, k) }));
          const since = p.since;
          if (since === undefined || since > V) {
            this.reject(since === undefined ? `unknown prop ${n.type}.${k}` : `prop ${n.type}.${k} needs ${this.catalogAt(since)}`);
            keep = false;
          } else if (p.map && isBreakpointMap(v)) {
            const m = this.breakpointMap(v as Record<string, Value>, p.token, `${n.type}.${k}`);
            if (m === null) keep = false;
            else if (m !== v) {
              // The map lost a too-new breakpoint: the props are copied, with the new map.
              if (!copy) {
                copy = {};
                for (const j in src) {
                  if (j === k) break;
                  copy[j] = src[j]!;
                }
              }
              this.env(m);
              kept = true;
              copy[k] = m;
              continue;
            }
          } else if (p.token !== undefined && !this.tokenOk(p.token, v!, `${n.type}.${k}`)) keep = false;
        }
        if (keep) {
          this.env(v);
          kept = true;
          if (copy) copy[k] = v!;
        } else if (!copy) {
          copy = {};
          for (const j in src) {
            if (j === k) break;
            copy[j] = src[j]!;
          }
        }
      }
      if (copy) {
        if (hasKeys(copy)) out.props = copy;
      } else if (kept) out.props = src as Record<string, Value>;
    }
    if (checking && this.validate) this.validateProps(n.type, out.props);
    if (n.children?.length) {
      if (t && !t.children) this.reject(`${n.type} does not accept children`);
      else {
        const list = this.list(n.children, "children", checking ? this.allowedTypes(n.type, "children") : undefined);
        if (list.length) out.children = list;
      }
    }
    if (n.slots) {
      for (const s in n.slots) {
        const arr = n.slots[s];
        if (!arr?.length) continue;
        if (checking) {
          const since = info!.slotSince(n.type, s);
          if (since === undefined || since > V) {
            this.reject(since === undefined ? `unknown slot ${n.type}.${s}` : `slot ${n.type}.${s} needs ${this.catalogAt(since)}`);
            continue;
          }
        }
        this.path.push("slots");
        const list = this.list(arr, s, checking ? this.allowedTypes(n.type, s) : undefined);
        this.path.pop();
        if (list.length) (out.slots ??= {})[s] = list;
      }
    }
    if (n.on) {
      for (const e in n.on) {
        const a = n.on[e];
        if (!a) continue;
        if (checking) {
          let since = t!.events.get(e);
          if (since === undefined && !t!.events.has(e)) t!.events.set(e, (since = info!.eventSince(n.type, e)));
          if (since === undefined || since > V) {
            this.reject(since === undefined ? `unknown event ${n.type}.${e}` : `event ${n.type}.${e} needs ${this.catalogAt(since)}`);
            continue;
          }
        }
        this.path.push("on", e);
        const act = this.encodeAction(a);
        this.path.length -= 2;
        if (act) (out.on ??= {})[e] = act;
      }
    }
    if (n.visible !== undefined && n.visible !== true) {
      this.env(n.visible);
      out.visible = n.visible;
    }
    if (n.fallback && !skipFallback) {
      // This client knows the type, so it never renders the fallback: encode it unchecked.
      this.unchecked++;
      this.path.push("fallback");
      try {
        const fb = this.encodeNode(n.fallback);
        if (fb) out.fallback = fb;
      } finally {
        this.path.pop();
        this.unchecked--;
      }
    }
    if (n.$src !== undefined && this.src) out.$src = n.$src;
    return out;
  }

  private list(src: readonly Source[], at: string, types: ReadonlySet<string> | undefined): Node[] {
    const out: Node[] = [];
    // The path holds the list name and the index as two entries (formatted only for messages), updated in place.
    const path = this.path;
    path.push(at, 0);
    const slot = path.length - 1;
    for (let i = 0; i < src.length; i++) {
      path[slot] = i;
      const c = this.encodeNode(src[i]!);
      if (c && types && !types.has(c.type)) this.invalid(`${c.type} is not allowed here (allowed: ${[...types].join(", ")})`);
      if (c) out.push(c);
    }
    path.length -= 2;
    return out;
  }

  private op(o: SourceOp): Op | null {
    switch (o.op) {
      case "replace": {
        this.path.push("node");
        const node = this.encodeNode(o.node);
        this.path.pop();
        if (!node) return null;
        const out: ReplaceOp = { op: "replace", id: o.id, node };
        this.target(out, o);
        return out;
      }
      case "root": {
        if (o.node === null) {
          const out: RootOp = { op: "root", node: null };
          this.target(out, { animate: o.animate }); // a root op has no ifExists
          return out;
        }
        this.path.push("node");
        const node = this.encodeNode(o.node);
        this.path.pop();
        if (!node) return null;
        const out: RootOp = { op: "root", node };
        this.target(out, { animate: o.animate });
        return out;
      }
      case "insert": {
        const nodes = this.list(o.nodes, "nodes", undefined);
        if (!nodes.length) return null;
        const out: InsertOp = { op: "insert", parent: o.parent, nodes };
        if (o.slot !== undefined && o.slot !== "children") out.slot = o.slot;
        if (o.at !== undefined && o.at !== "end") out.at = o.at;
        this.target(out, o);
        return out;
      }
      case "update": {
        const out: UpdateOp = { op: "update", id: o.id };
        if (o.props && hasKeys(o.props)) {
          this.env(o.props);
          out.props = o.props as Record<string, Value>;
        }
        if (o.on) {
          for (const e in o.on) {
            const a = o.on[e];
            if (a === undefined) continue;
            if (a === null) {
              (out.on ??= {})[e] = null;
              continue;
            }
            this.path.push("on", e);
            const act = this.encodeAction(a);
            this.path.length -= 2;
            if (act) (out.on ??= {})[e] = act;
          }
        }
        if (o.visible !== undefined) {
          this.env(o.visible);
          out.visible = o.visible;
        }
        if (o.ifExists) out.ifExists = true;
        return out;
      }
      case "remove": {
        const out: RemoveOp = { op: "remove", id: o.id };
        this.target(out, o);
        return out;
      }
      case "move": {
        const out: MoveOp = { op: "move", id: o.id, parent: o.parent };
        if (o.slot !== undefined && o.slot !== "children") out.slot = o.slot;
        if (o.at !== undefined && o.at !== "end") out.at = o.at;
        this.target(out, o);
        return out;
      }
      case "setState":
        this.env(o.values);
        return { op: "setState", values: o.values };
      case "meta":
        return { op: "meta", values: o.values };
      case "run": {
        if (sendsEvent(o.action)) throw this.fail("invalid_output", `run can't dispatch a server action (protocol §6.9)`);
        this.path.push("action");
        const action = this.encodeAction(o.action);
        this.path.pop();
        return action ? { op: "run", action } : null;
      }
      case "subscribe":
      case "unsubscribe":
        return { op: o.op, channel: o.channel };
      case "theme":
        // `null` is kept: it means the client's default theme, which an absent `theme` doesn't (protocol §6.12).
        return { op: "theme", theme: o.theme === null ? null : this.themeId(o.theme) };
      default:
        throw this.fail("invalid_output", `unknown op ${JSON.stringify((o as { op?: unknown }).op)}`);
    }
  }

  /** Copies `animate` and `ifExists`, omitting defaults. */
  private target(out: { animate?: Animate; ifExists?: boolean }, o: { animate?: Animate; ifExists?: boolean }) {
    const a = o.animate;
    if (a !== undefined && a !== false) {
      if (typeof a === "string" && this.hasTransitions && this.checking()) {
        const since = this.info!.tokenSince("transition", a);
        if (since === undefined || since > this.version) {
          this.reject(since === undefined ? `unknown transition "${a}"` : `transition "${a}" needs ${this.catalogAt(since)}`, "(using the default animation)");
          out.animate = true;
        } else out.animate = a;
      } else out.animate = a;
    }
    if (o.ifExists) out.ifExists = true;
  }

  private appAction(a: Action): Action | null {
    const d = a.do;
    const checking = this.checking();
    if (checking) {
      if (!d.includes(".")) {
        this.reject(`unknown built-in action "${d}"`);
        return null;
      }
      const since = this.info!.actionSince(d);
      if (since === undefined || since > this.version) {
        this.reject(since === undefined ? `unknown app action ${d}` : `app action ${d} needs ${this.catalogAt(since)}`);
        return null;
      }
    } else if (BUILTINS.has(d)) return { ...a }; // a built-in the switch didn't list (future minor version)
    const out: Record<string, unknown> = { do: d };
    for (const k in a) {
      if (k === "do" || k === "once") continue;
      const v = (a as Record<string, unknown>)[k];
      if (v === undefined) continue;
      if (checking) {
        const since = this.info!.paramSince(d, k);
        if (since === undefined || since > this.version) {
          this.reject(since === undefined ? `unknown param ${d}.${k}` : `param ${d}.${k} needs ${this.catalogAt(since)}`);
          continue;
        }
        const group = this.info!.paramTokenGroup(d, k);
        if (group !== undefined && !this.tokenOk(group, v as Value, `${d}.${k}`)) continue;
      }
      this.env(v);
      out[k] = v;
    }
    if (checking && this.validate) this.validateParams(d, out);
    return out as Action;
  }

  /**
   * A breakpoint map prop (catalog-format §3): a key naming a breakpoint newer than the client is removed from
   * the map; a too-new token value in it removes the prop (null). Returns the map itself when nothing changes.
   */
  private breakpointMap(v: Record<string, Value>, group: string | undefined, subject: string): Record<string, Value> | null {
    let out: Record<string, Value> | null = null;
    for (const key in v) {
      if (key !== "base") {
        const since = this.info!.tokenSince("breakpoint", key);
        if (since === undefined || since > this.version) {
          this.reject(since === undefined ? `${subject}: "${key}" is not a breakpoint` : `${subject}: breakpoint ${key} needs ${this.catalogAt(since)}`);
          if (!out) {
            out = {};
            for (const j in v) {
              if (j === key) break;
              out[j] = v[j]!;
            }
          }
          continue;
        }
      }
      if (group !== undefined && !this.tokenOk(group, v[key]!, subject)) return null;
      if (out) out[key] = v[key]!;
    }
    return out ?? v;
  }

  /** Token values (or arrays of them) must exist at the client's version. References are checked by the client. */
  private tokenOk(group: string, v: Value, subject: string): boolean {
    if (typeof v === "string") return this.tokenValueOk(group, v, subject);
    if (Array.isArray(v)) {
      for (const item of v) if (typeof item === "string" && !this.tokenValueOk(group, item, subject)) return false;
    }
    return true;
  }

  private tokenValueOk(group: string, value: string, subject: string): boolean {
    const since = this.info!.tokenSince(group, value);
    if (since !== undefined && since <= this.version) return true;
    this.reject(since === undefined ? `${subject}: "${value}" is not a ${group} token` : `${subject}: token ${group}.${value} needs ${this.catalogAt(since)}`);
    return false;
  }

  private allowedTypes(type: string, slot: string): ReadonlySet<string> | undefined {
    if (!this.validate) return undefined;
    const json = this.info!.json.components[type];
    const spec = slot === "children" ? json?.children : json?.slots?.[slot];
    const types = typeof spec === "object" && spec ? spec.types : undefined;
    if (!types) return undefined;
    let cache = typeSets.get(types);
    if (!cache) typeSets.set(types, (cache = new Set(types)));
    return cache;
  }

  private validateProps(type: string, props: Record<string, Value> | undefined) {
    const def = (this.catalog!.components as Record<string, ComponentDef>)[type];
    if (!def) return;
    validateShape(def.props, props ?? {}, type, (m) => this.invalid(m));
  }

  private validateParams(name: string, params: Record<string, unknown>) {
    const def = (this.catalog!.actions as Record<string, ActionDef>)[name];
    if (!def) return;
    const { do: _, ...rest } = params;
    validateShape(def.params, rest as Record<string, Value>, name, (m) => this.invalid(m));
  }

  private themeId(id: unknown): string {
    if (typeof id !== "string" || !isThemeId(id))
      throw this.fail("invalid_output", `${JSON.stringify(id)} is not a theme id (1 to 128 characters from A-Za-z0-9._@-)`);
    return id;
  }

  /** Development only (protocol §4.4): checks the `$env` references in a value; production does no work here. */
  private env(v: unknown): void {
    if (!this.dev || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v) this.env(x);
      return;
    }
    const o = v as Record<string, unknown>;
    if ("$env" in o) {
      this.envRef(o);
      return;
    }
    if ("$state" in o || "$literal" in o) return;
    for (const k in o) this.env(o[k]);
  }

  private envRef(o: Record<string, unknown>): void {
    const key = o.$env;
    for (const k in o)
      if (k !== "$env" && k !== "eq" && k !== "min" && !(k === "not" && o.not === true))
        throw this.fail("invalid_output", `an $env reference can't have "${k}"`);
    const eq = o.eq;
    const bad = (what: string) => this.fail("invalid_output", `$env ${JSON.stringify(key)}: ${what}`);
    if ("min" in o && key !== "breakpoint") throw bad("min is only for breakpoint");
    if ("min" in o && "eq" in o) throw bad("min and eq can't be combined");
    switch (key) {
      case "breakpoint": {
        if (!this.info) return; // no catalog to check against
        const group = this.info.json.tokens?.breakpoint;
        if (!group) throw bad(`the catalog ${this.clientName()} declares no \`breakpoint\` token group`);
        for (const [what, name] of [
          ["eq", eq],
          ["min", o.min],
        ] as const) {
          if (name === undefined) continue;
          if (typeof name !== "string" || !Object.hasOwn(group, name))
            throw bad(`${what} ${JSON.stringify(name)} is not a value of the breakpoint group (${Object.keys(group).join(", ")})`);
          // A breakpoint the client's catalog doesn't have yet resolves to null there (catalog-format §3).
          const since = group[name]!;
          if (since > this.version) this.reject(`$env breakpoint ${what} "${name}" needs ${this.catalogAt(since)}`);
        }
        return;
      }
      case "orientation":
        if (eq !== undefined && eq !== "portrait" && eq !== "landscape") throw bad(`eq must be "portrait" or "landscape"`);
        return;
      case "colorScheme":
        if (eq !== undefined && eq !== "light" && eq !== "dark") throw bad(`eq must be "light" or "dark"`);
        return;
      case "reducedMotion":
        if (eq !== undefined && typeof eq !== "boolean") throw bad(`eq must be a boolean`);
        return;
      default:
        throw this.fail("invalid_output", `unknown $env key ${JSON.stringify(key)}`);
    }
  }

  /** Something too new or unknown: throws in development, records for the log in production. */
  private reject(what: string, suffix = "") {
    if (this.dev)
      throw new ViewdatError("catalog_incompatible", {
        status: 500,
        message: `${what}${suffix ? ` ${suffix}` : ""} (client has ${this.clientName()}) at ${this.where()}`,
      });
    const key = suffix ? `${what} ${suffix}` : what;
    const seen = this.stripped.get(key);
    if (seen) seen.count++;
    else this.stripped.set(key, { count: 1, at: this.where() });
  }

  /** A shape error found by validation: throws in development, logs in production (sampled validation). */
  private invalid(what: string) {
    const msg = `${what} at ${this.where()}`;
    if (this.dev) throw new ViewdatError("invalid_output", { status: 500, message: msg });
    this.logger.error(`invalid output: ${msg}`);
  }

  private fail(code: string, what: string): ViewdatError {
    return new ViewdatError(code, { status: 500, message: `${what} at ${this.where()}` });
  }

  private flush() {
    if (this.stripped.size) {
      let total = 0;
      const lines: string[] = [];
      for (const [what, { count, at }] of this.stripped) {
        total += count;
        lines.push(count === 1 ? `${what} at ${at}` : `${what} (${count} times; first at ${at})`);
      }
      this.logger.warn(`stripped ${total} item(s) too new for the client (client has ${this.clientName()}):\n  ${lines.join("\n  ")}`);
      this.stripped.clear();
    }
  }

  private where(): string {
    let out = "";
    for (const p of this.path) out += typeof p === "number" ? `[${p}]` : out ? `.${p}` : p;
    return out || "(top)";
  }
  private clientName(): string {
    return `${this.info?.name ?? "catalog"}@${this.version}`;
  }
  private catalogAt(since: number): string {
    return `${this.info?.name ?? "catalog"}@${since}`;
  }
}

const typeSets = new WeakMap<readonly string[], Set<string>>();

/** Per component type: its `since`, whether it takes children, and each prop's `since` and token group (filled as met). */
interface TypeTable {
  since: number | undefined;
  children: boolean;
  props: Map<string, { since: number | undefined; token: string | undefined; map: boolean }>;
  events: Map<string, number | undefined>;
}
const tables = new WeakMap<CatalogInfo, Map<string, TypeTable>>();

// ── Zod validation (development, tests, sampled production) ─────────────────

const optionalCache = new WeakMap<z.ZodType, boolean>();
const isOptional = (s: z.ZodType) => {
  let v = optionalCache.get(s);
  if (v === undefined) optionalCache.set(s, (v = s.safeParse(undefined).success));
  return v;
};

const SKIP = Symbol("skip");
/** The value as the client would see it after resolution, or SKIP if it holds a state reference. */
function plain(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (isStateRef(v) || isEnvRef(v)) return SKIP;
  if (isLiteral(v)) return v.$literal;
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const x of v) {
      const p = plain(x);
      if (p === SKIP) return SKIP;
      out.push(p);
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const k in v) {
    const p = plain((v as Record<string, unknown>)[k]);
    if (p === SKIP) return SKIP;
    out[k] = p;
  }
  return out;
}

function validateShape(schema: z.ZodObject, values: Record<string, Value>, subject: string, report: (m: string) => void) {
  const shape = schema.shape as Record<string, z.ZodType>;
  for (const key in shape) {
    const s = shape[key]!;
    const v = values[key];
    if (v === undefined) {
      if (!isOptional(s)) report(`${subject}.${key} is required`);
      continue;
    }
    const p = plain(v);
    if (p === SKIP) continue; // references are resolved (and validated) by the client
    const r = s.safeParse(p);
    if (!r.success) report(`${subject}.${key}: ${r.error.issues.map((i) => i.message).join("; ")}`);
  }
}

function hasKeys(o: object): boolean {
  for (const _ in o) return true;
  return false;
}

function describe(s: Source): string {
  return isSectionRef(s) ? `section ${s.section}` : isDeferRef(s) ? `defer ${s.defer}` : s.type;
}

/**
 * Canonical wire form of a source value, with no catalog checks: defaults
 * and empties omitted (protocol §1). `as` says what `value` is.
 */
export function canonicalize(value: SourceDocument, as: "Document"): Document;
export function canonicalize(value: Source, as?: "Node"): Node;
export function canonicalize(value: SourceOp | Action, as: "Op"): Op;
export function canonicalize(value: { ops: OpList }, as: "Batch"): { ops: Op[] };
export function canonicalize(value: Action, as: "Action"): Action;
export function canonicalize(value: unknown, as: "Node" | "Document" | "Op" | "Batch" | "Action" = "Node"): unknown {
  const e = new Encoder({ mode: "development" });
  switch (as) {
    case "Document":
      return e.document(value as SourceDocument);
    case "Op":
      return e.ops([value as SourceOp])[0];
    case "Batch":
      return { ops: e.ops((value as { ops: OpList }).ops) };
    case "Action":
      return e.action(value as Action);
    default:
      return e.node(value as Source);
  }
}
