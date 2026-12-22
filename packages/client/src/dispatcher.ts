import type {
  Action,
  ApplyAction,
  EventRequest,
  Json,
  NavigateAction,
  RefreshAction,
  Node as RNode,
  Op,
  Presentation,
  ServerAction,
  SideEffectOp,
  Value,
} from "@viewdat/protocol";
import type { ApplyResult, Diagnostic, Preview, ViewStore } from "./store.js";
import { isExternalUrl, urlAllowed } from "./url.js";
import { resolve, setKey, truthy } from "./values.js";

// ── Host and transport contracts ──────────────────────────────────────────

/** Result of posting a server event. */
export type EventResult =
  | { ok: true; ops: Op[] }
  | { ok: false; status: number; error?: { code: string; message?: string }; ops?: Op[] }
  | { ok: false; status: 0; error: { code: "network" | "offline" | "invalid_response" | "limit_exceeded"; message?: string } };

export interface EventSender {
  /** `idempotencyKey` is the `Viewdat-Idempotency-Key` to send: given when retrying an event whose outcome is unknown (HTTP §5). */
  sendEvent(path: string, body: EventRequest, opts: { signal: AbortSignal; idempotencyKey?: string }): Promise<EventResult>;
}

/** An in-app navigation a `navigate` action asks for: the target path, whether it replaces the current entry, and how it is presented. */
export interface NavigateRequest {
  to: string;
  replace?: boolean;
  presentation?: Presentation;
}

export type RefreshRequest = { kind: "explicit"; keep?: string[]; within?: number } | { kind: "recovery"; cause: string; within?: number };

/** What an app action handler receives besides its params: the view it runs on and what triggered it. */
export interface AppActionContext {
  /** Dispatch another action on the same view. */
  dispatch(action: Action): Promise<Outcome>;
  view: {
    path: string;
    state: {
      /** Reads one state key of the view; `undefined` means unset. */
      get(key: string): Json | undefined;
    };
  };
  /** The failure that caused this action to run, when it runs as an `onError`. */
  error?: { code: string; status?: number };
  /** The node whose event dispatched the action, if any. */
  node?: { id?: string; type: string };
}

/**
 * Everything the dispatcher hands to the outside world. Supplied by the view runtime.
 * The dispatcher checks `openUrl` against the URL allowlist before calling the host, so
 * the host only ever sees allowed URLs; `navigate` is in-app only and never carries an external URL.
 */
export interface DispatchHost {
  navigate(req: NavigateRequest): unknown;
  back(): void | Promise<void>;
  openUrl(url: string): unknown;
  refresh(req: RefreshRequest): void;
  /** True if the app implements this app action. */
  hasAppAction(name: string): boolean;
  /** Runs an app action; params are resolved; `do` and `once` are stripped. */
  runAppAction(name: string, params: Record<string, Json>, ctx: AppActionContext): unknown;
  subscriptionsChanged?(): void;
  isOnline(): boolean;
  diagnostic(d: Diagnostic): void;
  /** Development only: schema-checks an incoming batch (advisory). */
  schemaCheckBatch?(ops: readonly Op[]): void;
  onUnauthorized?(): void;
  onUpgradeRequired?(): void;
}

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type BatchSource = "event" | "channel" | "local" | "stream" | "optimistic";

/** How a dispatched action ended. Only "ok" lets a sequence continue. */
export type Outcome = "ok" | "failed" | "cancelled" | "dropped" | "unknown";

/** Where a dispatched action came from: the node and the event name, when it came from one. */
export interface Origin {
  /** Node whose event dispatched the action (for `once` and app action context). */
  node?: RNode;
  event?: string;
}

// ── Server event scheduling ───────────────────────────────────────────────

interface Job {
  action: ServerAction;
  body: EventRequest;
  pending?: string;
  /** The optimistic preview shown until the request settles (§7.3.2). */
  preview?: Preview;
  controller: AbortController;
  done: (o: Outcome) => void;
  settled: boolean;
  cancelled: boolean;
  origin?: Origin;
}

interface Scope {
  key: string;
  running: Set<Job>;
  queue: Job[];
  debounce?: { job: Job; timer: unknown };
}

export interface DispatcherOptions {
  transport: EventSender;
  host: DispatchHost;
  scheduler?: Scheduler;
  /** The URL allowlist. Default: `DEFAULT_ALLOWED_URLS` (plus localhost `http:` in development builds). */
  allowsUrl?: (url: string) => boolean;
  /** Reports every batch the dispatcher applied, for `client.observe`. */
  onApply?: (ops: readonly Op[], source: BatchSource, result: ApplyResult) => void;
}

/**
 * Executes actions for one view (protocol §7): built-ins, app actions, and
 * server events with concurrency scopes, debounce, pending keys, and `once`.
 */
export class Dispatcher {
  private readonly scopes = new Map<string, Scope>();
  private readonly pendingCounts = new Map<string, number>();
  private readonly onceFired = new WeakMap<object, Set<string>>();
  private readonly scheduler: Scheduler;
  private disposed = false;

  constructor(
    private readonly store: ViewStore,
    private readonly opts: DispatcherOptions,
  ) {
    this.scheduler = opts.scheduler ?? realScheduler;
  }

  get path(): string {
    return this.store.getPath();
  }

  /** Dispatches an action. Resolves when it finishes (§7.4). */
  dispatch(action: Action, origin?: Origin, error?: AppActionContext["error"]): Promise<Outcome> {
    return this.disposed ? Promise.resolve("cancelled") : this.execute(action, origin, error);
  }

  /** Also runs the rest of a batch or sequence whose `navigate` closed the view; only server events need it open. */
  private async execute(action: Action, origin?: Origin, error?: AppActionContext["error"]): Promise<Outcome> {
    if (typeof action !== "object" || action === null || typeof action.do !== "string") {
      this.diag("unknown_action", "action has no `do`", action);
      return "unknown";
    }
    if (action.once === true && origin && !this.claimOnce(action, origin)) return "ok";
    const read = this.store.readState;
    const env = this.store.getEnv();
    const order = this.store.getBreakpoints();
    switch (action.do) {
      case "navigate": {
        const a = action as NavigateAction;
        const to = resolve(a.to as Value, read, env, order);
        if (typeof to !== "string") return this.invalidParams(action, "`to` must resolve to a string");
        if (isExternalUrl(to)) return this.invalidParams(action, "navigate is in-app only: use openUrl for external URLs");
        const req: NavigateRequest = { to };
        const replace = a.replace === undefined ? undefined : resolve(a.replace as Value, read, env, order);
        if (replace === true) req.replace = true;
        if (a.presentation && a.presentation !== "push") req.presentation = a.presentation;
        return this.navigate(req);
      }
      case "back":
        return this.host(() => this.opts.host.back());
      case "openUrl": {
        const url = resolve((action as { url: Value }).url, read, env, order);
        if (typeof url !== "string") return this.invalidParams(action, "`url` must resolve to a string");
        if (!this.allow(url)) return "failed";
        return this.host(() => this.opts.host.openUrl(url));
      }
      case "setState": {
        const values = (action as { values?: Record<string, Value> }).values;
        if (typeof values !== "object" || values === null) return this.invalidParams(action, "`values` must be an object");
        const out: Record<string, Json> = {};
        for (const k of Object.keys(values)) setKey(out, k, resolve(values[k] as Value, read, env, order));
        this.store.writeStateValues(out);
        return "ok";
      }
      case "toggleState": {
        const key = (action as { key?: unknown }).key;
        if (typeof key !== "string") return this.invalidParams(action, "`key` must be a string");
        this.store.writeState(key, !truthy(read(key)));
        return "ok";
      }
      case "apply": {
        const ops = (action as ApplyAction).ops;
        return (await this.applyBatch(ops, "local")) ? "ok" : "failed";
      }
      case "sequence": {
        const actions = (action as { actions?: Action[] }).actions;
        if (!Array.isArray(actions)) return this.invalidParams(action, "`actions` must be an array");
        for (const step of actions) {
          const o = await this.execute(step, origin);
          if (o !== "ok") return o;
        }
        return "ok";
      }
      case "refresh": {
        const { keep, within } = action as RefreshAction;
        this.opts.host.refresh({ kind: "explicit", ...(keep ? { keep: [...keep] } : {}), ...(within ? { within } : {}) });
        return "ok";
      }
      case "server":
        return this.dispatchServer(action as ServerAction, origin);
      default:
        return this.dispatchApp(action, origin, error);
    }
  }

  /**
   * Applies a batch to the store and executes its side effects (§6.1).
   * An invalid batch is reported and triggers a recovery refresh.
   */
  async applyBatch(ops: readonly Op[], source: BatchSource, recoverWithin?: number): Promise<boolean> {
    const effects = this.applyOps(ops, source, undefined, recoverWithin);
    if (!effects) return false;
    await this.runEffects(effects);
    return true;
  }

  /** Applies a batch to the store, and returns its side effects, or null when it was rejected. */
  private applyOps(ops: readonly Op[], source: BatchSource, settle?: Preview, recoverWithin?: number): readonly SideEffectOp[] | null {
    this.opts.host.schemaCheckBatch?.(ops);
    // Channel and progressive batches skip ops whose targets are missing (streaming §1.2, §2.4).
    const result = this.store.apply(ops, { tolerant: source === "channel" || source === "stream", ...(settle ? { settle } : {}) });
    this.opts.onApply?.(ops, source, result);
    if (!result.ok) {
      this.diag("invalid_batch", `${source} batch rejected: ${result.error.code} (op ${result.error.op}): ${result.error.message}`, result.error);
      this.opts.host.refresh({ kind: "recovery", cause: "invalid_batch", ...(recoverWithin ? { within: recoverWithin } : {}) });
      return null;
    }
    return result.effects;
  }

  private async runEffects(effects: readonly SideEffectOp[]): Promise<void> {
    for (const effect of effects) await this.runEffect(effect);
  }

  /** Cancels everything in flight. The view is going away. */
  dispose(): void {
    this.disposed = true;
    for (const scope of this.scopes.values()) {
      if (scope.debounce) this.scheduler.clearTimeout(scope.debounce.timer);
      for (const job of [...scope.running, ...scope.queue, ...(scope.debounce ? [scope.debounce.job] : [])]) {
        this.cancel(job);
      }
    }
    this.scopes.clear();
  }

  // ── internals ──

  private async runEffect(op: SideEffectOp): Promise<void> {
    switch (op.op) {
      case "run":
        await this.execute(op.action);
        return;
      case "subscribe":
      case "unsubscribe":
        this.opts.host.subscriptionsChanged?.();
        return;
    }
  }

  /** The allowlist check: false, with a `url_blocked` diagnostic, when `url` may not be opened. */
  private allow(url: string): boolean {
    if (this.opts.allowsUrl ? this.opts.allowsUrl(url) : urlAllowed(url, ".")) return true;
    this.diag("url_blocked", `openUrl to ${JSON.stringify(url.slice(0, 200))} blocked by allowUrls`, { url, action: "openUrl" });
    return false;
  }

  private navigate(req: NavigateRequest): Promise<Outcome> {
    return this.host(() => this.opts.host.navigate(req));
  }

  private async host(fn: () => unknown): Promise<Outcome> {
    try {
      await fn();
      return "ok";
    } catch (e) {
      this.diag("action_failed", (e as Error)?.message ?? String(e), e);
      return "failed";
    }
  }

  private async dispatchApp(action: Action, origin?: Origin, error?: AppActionContext["error"]): Promise<Outcome> {
    const name = action.do;
    if (!name.includes(".") || !this.opts.host.hasAppAction(name)) {
      this.diag("unknown_action", `unknown action "${name}"`, action);
      return "unknown";
    }
    const params: Record<string, Json> = {};
    const read = this.store.readState;
    const env = this.store.getEnv();
    const order = this.store.getBreakpoints();
    for (const k of Object.keys(action)) {
      if (k === "do" || k === "once") continue;
      setKey(params, k, resolve((action as Record<string, Value>)[k] as Value, read, env, order));
    }
    const store = this.store;
    const ctx: AppActionContext = {
      dispatch: (a) => this.dispatch(a, origin),
      view: { path: store.getPath(), state: { get: (k) => store.getState(k) } },
      ...(error ? { error } : {}),
      ...(origin?.node ? { node: { id: origin.node.id, type: origin.node.type } } : {}),
    };
    try {
      await this.opts.host.runAppAction(name, params, ctx);
      return "ok";
    } catch (e) {
      this.diag("action_failed", `app action "${name}" failed: ${(e as Error)?.message ?? e}`, e);
      return "failed";
    }
  }

  private claimOnce(action: Action, origin: Origin): boolean {
    const instance = origin.node && this.store.instanceOfNode(origin.node);
    if (!instance) return true;
    const key = `${origin.event ?? ""} ${JSON.stringify(action)}`;
    let fired = this.onceFired.get(instance);
    if (!fired) this.onceFired.set(instance, (fired = new Set()));
    if (fired.has(key)) return false;
    fired.add(key);
    return true;
  }

  private invalidParams(action: Action, message: string): Outcome {
    this.diag("invalid_action", `${action.do}: ${message}`, action);
    return "failed";
  }

  private diag(code: string, message: string, detail?: unknown) {
    this.opts.host.diagnostic({ code, message, detail });
  }

  // ── server events (§7.3) ──

  private dispatchServer(action: ServerAction, origin?: Origin): Promise<Outcome> {
    if (this.disposed) return Promise.resolve("cancelled");
    if (typeof action.event !== "string" || !action.event) return Promise.resolve(this.invalidParams(action, "`event` is required"));
    const scopeKey = `${action.event}\u0000${action.concurrencyKey ?? action.event}`;
    let scope = this.scopes.get(scopeKey);
    if (!scope) this.scopes.set(scopeKey, (scope = { key: scopeKey, running: new Set(), queue: [] }));
    const concurrency = action.concurrency ?? "queue";

    if (!this.opts.host.isOnline()) {
      this.prune(scope);
      return this.fail(action, { code: "offline" }, origin).then(() => "failed");
    }
    if (concurrency === "drop" && (scope.running.size > 0 || scope.queue.length > 0 || scope.debounce)) {
      return Promise.resolve("dropped");
    }

    // The preview goes up first, so the request can send a value it set (§7.3.2).
    let preview: Preview | undefined;
    if (action.optimistic?.length) {
      const result = this.store.preview(action.optimistic);
      this.opts.onApply?.(action.optimistic, "optimistic", result);
      if (result.ok) preview = result.preview;
      else
        this.diag(
          "invalid_optimistic",
          `optimistic ops of "${action.event}" not applied: ${result.error.code} (op ${result.error.op}): ${result.error.message}`,
          result.error,
        );
    }

    // Snapshot at dispatch: args resolved and sent state read now.
    const read = this.store.readState;
    const body: EventRequest = { event: action.event };
    if (action.sealed !== undefined)
      body.sealed = action.sealed; // opaque, sent in place of args (protocol §7.3.1)
    else if (action.args !== undefined)
      body.args = resolve(action.args as Value, read, this.store.getEnv(), this.store.getBreakpoints()) as Record<string, Json>;
    const send = action.send ?? "none";
    if (send === "all") body.state = this.store.getStateObject();
    else if (Array.isArray(send) && send.length) {
      const state: Record<string, Json> = {};
      for (const k of send) {
        const v = read(k);
        setKey(state, k, v === undefined ? null : v);
      }
      body.state = state;
    }
    if (action.sectionId !== undefined) body.sectionId = action.sectionId;

    return new Promise<Outcome>((done) => {
      const job: Job = { action, body, preview, controller: new AbortController(), done, settled: false, cancelled: false, origin };
      if (action.pending) {
        job.pending = action.pending;
        this.pendingCounts.set(action.pending, (this.pendingCounts.get(action.pending) ?? 0) + 1);
        this.store.writeState(action.pending, true);
      }
      const debounce = action.debounce ?? 0;
      if (debounce > 0) {
        if (scope.debounce) {
          this.scheduler.clearTimeout(scope.debounce.timer);
          this.cancel(scope.debounce.job);
        }
        const timer = this.scheduler.setTimeout(() => {
          if (scope.debounce?.job !== job) return;
          scope.debounce = undefined;
          this.start(scope, job, concurrency);
        }, debounce);
        scope.debounce = { job, timer };
        return;
      }
      this.start(scope, job, concurrency);
    });
  }

  private start(scope: Scope, job: Job, concurrency: NonNullable<ServerAction["concurrency"]>) {
    if (concurrency === "latest") {
      for (const j of [...scope.running, ...scope.queue]) this.cancel(j);
      scope.queue = [];
    } else if (concurrency === "queue" && (scope.running.size > 0 || scope.queue.length > 0)) {
      scope.queue.push(job);
      return;
    }
    void this.send(scope, job);
  }

  private async send(scope: Scope, job: Job): Promise<void> {
    scope.running.add(job);
    let result: EventResult;
    try {
      result = await this.opts.transport.sendEvent(this.path, job.body, { signal: job.controller.signal });
    } catch (e) {
      result = { ok: false, status: 0, error: { code: "network", message: (e as Error)?.message } };
    }
    scope.running.delete(job);
    // Applies the response before it first waits, so the next request sees it but doesn't wait for side effects or `onError`.
    if (!job.cancelled) void this.complete(job, result);
    const next = scope.queue.shift();
    if (next) void this.send(scope, next);
    else this.prune(scope);
  }

  /** Forgets a scope with nothing running, queued, or debounced (scopes are keyed by event and concurrencyKey). */
  private prune(scope: Scope) {
    if (scope.running.size || scope.queue.length || scope.debounce) return;
    if (this.scopes.get(scope.key) === scope) this.scopes.delete(scope.key);
  }

  private async complete(job: Job, result: EventResult): Promise<void> {
    const preview = job.preview;
    job.preview = undefined;
    if (result.ok) {
      const effects = this.applyOps(result.ops, "event", preview);
      this.release(job, true);
      if (effects) {
        await this.runEffects(effects);
        this.settle(job, "ok");
      } else await this.failJob(job, { code: "invalid_batch" });
      return;
    }
    const { status } = result;
    if (status === 0 && result.error?.code === "limit_exceeded") {
      // The response was too large to read (protocol §11): the view may have missed changes.
      this.diag("limit_exceeded", `response to event "${job.body.event}" exceeds the payload limit: ${result.error.message ?? ""}`, { limit: "payloadBytes" });
      this.opts.host.refresh({ kind: "recovery", cause: "limit_exceeded" });
    }
    const ops = "ops" in result ? result.ops : undefined;
    const effects = ops?.length ? this.applyOps(ops, "event", preview) : null;
    if (!ops?.length && preview) this.store.discard(preview);
    this.release(job, true);
    if (effects) await this.runEffects(effects);
    if (status === 401 || status === 403) this.opts.host.onUnauthorized?.();
    else if (status === 409 && !ops?.length) this.opts.host.refresh({ kind: "recovery", cause: "conflict" });
    else if (status === 426) this.opts.host.onUpgradeRequired?.();
    else if (status === 400) this.diag("event_rejected", `server rejected event "${job.body.event}": ${result.error?.code ?? 400}`, result.error);
    await this.failJob(job, { code: result.error?.code ?? `http_${status}`, ...(status ? { status } : {}) });
  }

  private async failJob(job: Job, error: { code: string; status?: number }) {
    await this.fail(job.action, error, job.origin);
    this.settle(job, "failed");
  }

  private async fail(action: ServerAction, error: { code: string; status?: number }, origin?: Origin): Promise<void> {
    if (action.onError) await this.dispatch(action.onError, origin, error);
  }

  private cancel(job: Job) {
    if (job.settled) return;
    job.cancelled = true;
    job.controller.abort();
    if (job.preview && !this.disposed) this.store.discard(job.preview);
    job.preview = undefined;
    this.release(job, false);
    this.settle(job, "cancelled");
  }

  /** Decrements the pending count; writes false when this was the last outstanding dispatch. */
  private release(job: Job, write: boolean) {
    const key = job.pending;
    if (!key) return;
    job.pending = undefined;
    const n = (this.pendingCounts.get(key) ?? 1) - 1;
    if (n > 0) this.pendingCounts.set(key, n);
    else {
      this.pendingCounts.delete(key);
      if (write && !this.disposed) this.store.writeState(key, false);
    }
  }

  private settle(job: Job, outcome: Outcome) {
    if (job.settled) return;
    job.settled = true;
    job.done(outcome);
  }
}
