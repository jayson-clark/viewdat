import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Action, Document, EventRequest, Json, Node, Op } from "@viewdat/protocol";
import { createClient, type EventResult, type Limits } from "@viewdat/client";
import { currentBreakpoint } from "@viewdat/catalog/internal";
import { Dispatcher, ViewStore, deepEqual, resolve, type DispatchHost, type Scheduler } from "@viewdat/client/internal";

// ── Fixture loading ────────────────────────────────────────────────────────

export type FixtureKind =
  | "apply"
  | "refresh"
  | "resolve"
  | "breakpoint"
  | "validate"
  | "serialize"
  | "expand"
  | "catalog-compat"
  | "dispatch"
  | "args"
  | "progressive"
  | "stream"
  | "encode"
  | "http"
  | "diff"
  | "remote";

export interface LoadedFixture {
  kind: FixtureKind;
  file: string;
  name: string;
  data: any;
}

/** The repository's spec directory. */
export function specDir(): string {
  return fileURLToPath(new URL("../../../spec", import.meta.url));
}

/** All fixtures of one kind, flattened (array files yield one entry per fixture). */
export function fixtures(kind: FixtureKind, dir = specDir()): LoadedFixture[] {
  const base = join(dir, "conformance/fixtures", kind);
  if (!existsSync(base)) return [];
  const out: LoadedFixture[] = [];
  for (const file of readdirSync(base).sort()) {
    const path = join(base, file);
    if (!statSync(path).isFile() || !file.endsWith(".json")) continue;
    const data = JSON.parse(readFileSync(path, "utf8"));
    const list = Array.isArray(data) ? data : [data];
    list.forEach((f, i) => {
      const label = f.description ?? JSON.stringify(f.value ?? f.input ?? "").slice(0, 60);
      out.push({ kind, file, name: `${file}${list.length > 1 ? `[${i}]` : ""}: ${label}`, data: f });
    });
  }
  return out;
}

/**
 * A shared catalog from `spec/conformance/catalogs/` (named by `encode` and `http` fixtures),
 * or the fixture's inline catalog.json when `ref` is already an object.
 */
export function conformanceCatalog(ref: string | Record<string, unknown>, dir = specDir()): Record<string, unknown> {
  if (typeof ref !== "string") return ref;
  if (!/^[a-z0-9-]+$/.test(ref)) throw new Error(`@viewdat/conformance: invalid catalog name "${ref}"`);
  return JSON.parse(readFileSync(join(dir, "conformance/catalogs", `${ref}.json`), "utf8"));
}

/** Names of the shared catalogs in `spec/conformance/catalogs/`. */
export function conformanceCatalogs(dir = specDir()): string[] {
  const base = join(dir, "conformance/catalogs");
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5))
    .sort();
}

// ── Normalization (README "Comparing results") ─────────────────────────────

const NODE_EMPTY = ["props", "children", "slots", "on"] as const;

export function normalizeNode(n: Node): Node {
  const out: Record<string, unknown> = { type: n.type };
  if (n.id !== undefined) out.id = n.id;
  for (const k of NODE_EMPTY) {
    const v = n[k] as unknown;
    if (v === undefined) continue;
    if (Array.isArray(v) ? v.length === 0 : Object.keys(v as object).length === 0) continue;
    out[k] = v;
  }
  if (out.children) out.children = (out.children as Node[]).map(normalizeNode);
  if (out.slots) {
    const slots: Record<string, Node[]> = {};
    for (const [k, list] of Object.entries(out.slots as Record<string, Node[]>)) if (list.length) slots[k] = list.map(normalizeNode);
    if (Object.keys(slots).length) out.slots = slots;
    else delete out.slots;
  }
  if (n.visible !== undefined && n.visible !== true) out.visible = n.visible;
  if (n.fallback) out.fallback = normalizeNode(n.fallback);
  return out as unknown as Node;
}

export function normalizeDocument(d: Document): Document {
  const out: Record<string, unknown> = { viewdat: d.viewdat, path: d.path, root: d.root === null ? null : normalizeNode(d.root) };
  if (d.state && Object.keys(d.state).length) out.state = d.state;
  if (d.channels?.length) out.channels = d.channels;
  if (d.meta && Object.keys(d.meta).length) out.meta = d.meta;
  if (d.options && Object.keys(d.options).length) out.options = d.options;
  if (d.theme !== undefined) out.theme = d.theme;
  return out as unknown as Document;
}

// ── Result type ────────────────────────────────────────────────────────────

export interface Mismatch {
  ok: false;
  message: string;
  expected?: unknown;
  actual?: unknown;
}
export type RunResult = { ok: true } | Mismatch;

const pass: RunResult = { ok: true };
function compare(label: string, expected: unknown, actual: unknown): RunResult {
  return deepEqual(expected, actual) ? pass : { ok: false, message: `${label} differs`, expected, actual };
}

function miniCatalog(c: any) {
  const slots: Record<string, string[]> | undefined = c?.slots;
  const bindable: Record<string, string[]> = c?.bindable ?? {};
  return {
    hasSlot: slots ? (type: string, slot: string) => (slots[type] ? slots[type]!.includes(slot) : true) : undefined,
    bindable: (type: string) => bindable[type] ?? [],
    actions: new Set<string>(c?.actions ?? []),
  };
}

// ── apply / refresh / resolve ──────────────────────────────────────────────

export function runApply(f: any): RunResult {
  const cat = miniCatalog(f.catalog);
  const store = new ViewStore(f.before, { limits: f.limits as Partial<Limits>, env: () => f.env ?? {}, ...(cat.hasSlot ? { hasSlot: cat.hasSlot } : {}) });
  const beforeDoc = normalizeDocument(store.toDocument());
  const result = store.apply(f.ops, { tolerant: f.mode === "channel" });
  if (f.expect.error) {
    if (result.ok) return { ok: false, message: `expected error ${f.expect.error}, batch applied`, actual: normalizeDocument(store.toDocument()) };
    if (result.error.code !== f.expect.error) return { ok: false, message: "wrong error code", expected: f.expect.error, actual: result.error };
    if (f.expect.limit !== undefined && result.error.limit !== f.expect.limit)
      return { ok: false, message: "wrong limit", expected: f.expect.limit, actual: result.error.limit };
    return compare("document after a rejected batch", beforeDoc, normalizeDocument(store.toDocument()));
  }
  if (!result.ok) return { ok: false, message: `batch rejected: ${result.error.code}: ${result.error.message}` };
  const doc = compare("document", normalizeDocument(f.expect.document), normalizeDocument(store.toDocument()));
  if (!doc.ok || !f.expect.effects) return doc;
  return compare("effects", f.expect.effects, result.effects);
}

/**
 * Runs a refresh fixture through the production path: a client `View` refreshing over a fake
 * transport (the carried keys are read from the store and merged by `store.reload`).
 */
export async function runRefresh(f: any): Promise<RunResult> {
  const bindable: Record<string, string[]> = f.catalog?.bindable ?? {};
  const catalog = {
    name: "conformance",
    version: 1,
    minProtocol: "1.0",
    components: Object.fromEntries(Object.entries(bindable).map(([type, props]) => [type, { since: 1, props: { type: "object" }, bindable: props }])),
  };
  const client = createClient({
    baseUrl: "https://conformance.invalid",
    catalog,
    platform: "conformance",
    validate: "never",
    onDiagnostic: () => {},
    transport: {
      loadDocument: async () => ({ kind: "document", document: structuredClone(f.after) }),
      sendEvent: () => new Promise(() => {}), // `outstanding` actions are never answered
    },
  });
  const noop = () => {};
  const view = client.openView(f.before.path, { navigate: noop, back: noop, openUrl: noop, hasAppAction: () => false, runAppAction: noop });
  try {
    view.setDocument(structuredClone(f.before));
    const store = view.getSnapshot().store;
    if (!store) return { ok: false, message: "the before document didn't load", actual: view.getSnapshot().error };
    const current: Record<string, Json> = f.currentState;
    const reset: Record<string, Json> = {};
    for (const k of Object.keys(store.getStateObject())) if (!Object.hasOwn(current, k)) reset[k] = null;
    store.writeStateValues({ ...reset, ...current });
    for (const action of f.outstanding ?? []) void view.dispatch(action);
    view.refresh(f.trigger === "explicit" ? { kind: "explicit", ...(f.keep ? { keep: f.keep } : {}) } : { kind: "recovery", cause: "conformance" });
    for (let i = 0; i < 20 && view.getSnapshot().refreshing; i++) await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    return compare("state (View refresh via store.reload)", f.expect.state, store.getStateObject());
  } finally {
    view.dispose();
  }
}

export function runResolve(f: any): RunResult {
  return compare(
    "resolved value",
    f.expect,
    resolve(f.value, (k) => f.state[k], f.env ?? {}, f.breakpoints ?? []),
  );
}

export function runBreakpoint(f: any): RunResult {
  for (const c of f.cases as { width: number; expect: string }[]) {
    const r = compare(`breakpoint at width ${c.width}`, c.expect, currentBreakpoint(f.widths, c.width));
    if (!r.ok) return r;
  }
  return pass;
}

// ── validate ───────────────────────────────────────────────────────────────

let ajvPromise: Promise<(schema: string, def: string | undefined, input: unknown) => boolean> | null = null;
function schemaValidator(dir: string) {
  ajvPromise ??= (async () => {
    const mod = (await import("ajv/dist/2020.js")) as unknown as { default: new (o: object) => any };
    const ajv = new mod.default({ strict: false });
    const protocol = JSON.parse(readFileSync(join(dir, "schema/protocol.schema.json"), "utf8"));
    const catalog = JSON.parse(readFileSync(join(dir, "schema/catalog.schema.json"), "utf8"));
    ajv.addSchema(protocol);
    ajv.addSchema(catalog);
    return (schema, def, input) => {
      const base = schema === "protocol" ? protocol.$id : catalog.$id;
      return ajv.getSchema(def ? `${base}#/$defs/${def}` : base)!(input) as boolean;
    };
  })();
  return ajvPromise;
}

export async function runValidate(f: any, dir = specDir()): Promise<RunResult> {
  const v = await schemaValidator(dir);
  return compare("validity", f.valid, v(f.schema, f.def, f.input));
}

// ── dispatch ───────────────────────────────────────────────────────────────

/** A virtual clock for debounce and timing tests. */
export class FakeScheduler implements Scheduler {
  private now = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void; seq: number }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + ms, fn, seq: id });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  /** Advances time, running due timers in order (and settling between them). */
  async advance(ms: number, settle: () => Promise<void>): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[1].seq - b[1].seq)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
      await settle();
    }
    this.now = end;
  }
}

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
};

interface Pending {
  body: EventRequest;
  signal: AbortSignal;
  resolve: (r: EventResult) => void;
  reject: (e: unknown) => void;
}

export async function runDispatch(f: any): Promise<RunResult> {
  const cat = miniCatalog(f.catalog);
  const diagnostics: string[] = [];
  const recorded = new Set(["unknown_action", "invalid_action", "invalid_batch", "invalid_optimistic", "optimistic_conflict", "url_blocked"]);
  const record = (d: { code: string }) => {
    if (recorded.has(d.code)) diagnostics.push(d.code);
  };
  const store = new ViewStore(f.document, { onDiagnostic: record, env: () => f.env ?? {} });
  const requests: Pending[] = [];
  const log: Json[] = [];
  let online = true;
  const scheduler = new FakeScheduler();
  const strip = (o: Record<string, Json | undefined>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Json;

  const host: DispatchHost = {
    navigate: (r) => void log.push(strip({ do: "navigate", to: r.to, replace: r.replace, presentation: r.presentation })),
    back: () => void log.push({ do: "back" }),
    openUrl: (url) => void log.push({ do: "openUrl", url }),
    refresh: (r) => void log.push(r.kind === "recovery" ? { do: "refresh", recovery: true } : strip({ do: "refresh", keep: r.keep as Json })),
    hasAppAction: (name) => cat.actions.has(name),
    runAppAction: (name, params) => void log.push({ do: name, ...params }),
    isOnline: () => online,
    diagnostic: record,
  };
  const transport = {
    sendEvent: (_path: string, body: EventRequest, opts: { signal: AbortSignal }) =>
      new Promise<EventResult>((resolve, reject) => {
        requests.push({ body: JSON.parse(JSON.stringify(body)), signal: opts.signal, resolve, reject });
      }),
  };
  const dispatcher = new Dispatcher(store, { transport, host, scheduler });

  const check = (c: any, where: string): RunResult => {
    if (c.requests) {
      const r = compare(
        `${where}: requests`,
        c.requests,
        requests.map((p) => p.body),
      );
      if (!r.ok) return r;
    }
    if (c.cancelled) {
      const actual = requests.flatMap((p, i) => (p.signal.aborted ? [i] : []));
      const r = compare(`${where}: cancelled`, c.cancelled, actual);
      if (!r.ok) return r;
    }
    if (c.state) {
      const r = compare(`${where}: state`, c.state, store.getStateObject());
      if (!r.ok) return r;
    }
    if (c.root !== undefined) {
      const actual = store.getRoot();
      const r = compare(`${where}: root`, c.root === null ? null : normalizeNode(c.root), actual === null ? null : normalizeNode(actual));
      if (!r.ok) return r;
    }
    if (c.log) {
      const r = compare(`${where}: log`, c.log, log);
      if (!r.ok) return r;
    }
    if (c.diagnostics) {
      const r = compare(`${where}: diagnostics`, c.diagnostics, diagnostics);
      if (!r.ok) return r;
    }
    return pass;
  };

  for (const [i, step] of (f.steps as any[]).entries()) {
    if (step.dispatch) {
      const node = step.node ? store.getNode(step.node) : undefined;
      void dispatcher.dispatch(step.dispatch as Action, node ? { node } : undefined);
    } else if (step.respond !== undefined) {
      const p = requests[step.respond];
      if (!p) return { ok: false, message: `step ${i}: no request #${step.respond} to respond to (sent: ${requests.length})` };
      if (step.networkError) p.reject(new TypeError("network error"));
      else if (step.status) p.resolve({ ok: false, status: step.status, error: step.body?.error, ops: step.body?.ops as Op[] | undefined });
      else p.resolve({ ok: true, ops: step.ops });
    } else if (step.advance !== undefined) {
      await scheduler.advance(step.advance, settle);
    } else if (step.online !== undefined) {
      online = step.online;
    } else if (step.channel) {
      await dispatcher.applyBatch(step.channel as Op[], "channel");
    } else if (step.check) {
      await settle();
      const r = check(step.check, `step ${i}`);
      if (!r.ok) return r;
    }
    await settle();
  }
  return f.expect ? check(f.expect, "expect") : pass;
}

/** Runs one fixture of a client-core kind. */
export async function run(f: LoadedFixture): Promise<RunResult> {
  switch (f.kind) {
    case "apply":
      return runApply(f.data);
    case "refresh":
      return runRefresh(f.data);
    case "resolve":
      return runResolve(f.data);
    case "breakpoint":
      return runBreakpoint(f.data);
    case "validate":
      return runValidate(f.data);
    case "dispatch":
      return runDispatch(f.data);
    default:
      throw new Error(`@viewdat/conformance does not run ${f.kind} fixtures (server SDKs do)`);
  }
}

export const CLIENT_KINDS: FixtureKind[] = ["apply", "refresh", "resolve", "breakpoint", "validate", "dispatch"];

/** Kinds each server SDK runs in its own test framework (spec/conformance/README.md). */
export const SERVER_KINDS: FixtureKind[] = ["serialize", "expand", "args", "progressive", "stream", "encode", "http", "diff", "remote"];
