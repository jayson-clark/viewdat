// Observation (`client.observe`, `client.inspect`), loaded on the first `observe()` so apps that never
// attach devtools or analytics don't ship it. The main chunk keeps only the `obs` hook slot.
import type { Document, Json, Op, SideEffectOp } from "@viewdat/protocol";
import type { ApplyResult, Diagnostic, PreviewResult } from "./store.js";
import type { BatchSource } from "./dispatcher.js";
import type { ClientRuntime } from "./client.js";
import type { ChannelStatus } from "./stream/lazy-channels.js";
import type { View } from "./view.js";
import type { Transport } from "./transport.js";

/**
 * What `client.observe` listeners receive (devtools, analytics). Nothing is built while no listener is
 * attached. A view's document and state are read with `client.inspect()`, not carried by events.
 */
export type ClientEvent =
  | { type: "view"; viewId: number; path: string; phase: "open" | "ready" | "refresh" | "close" }
  | {
      type: "ops";
      viewId: number;
      path: string;
      source: BatchSource;
      ops: readonly Op[];
      ok: boolean;
      /** The side effects (navigate, refresh, ...) the batch asked for, when it applied. */
      effects?: readonly SideEffectOp[];
      error?: { code: string; message: string };
    }
  | { type: "state"; viewId: number; path: string; keys: readonly string[] }
  | { type: "diagnostic"; path?: string; code: string; message: string; detail?: unknown }
  | { type: "request"; id: number; method: "GET" | "POST"; url: string; status?: number; ms?: number; bytes?: number; error?: string; phase: "start" | "end" }
  | { type: "channel"; channel: string; seq?: number; ops?: readonly Op[]; error?: { code: string } }
  | { type: "channelStatus"; status: ChannelStatus };

/** One mounted view as `client.inspect()` reports it. `status` is the view's `ViewSnapshot` status. */
export interface ViewInspection {
  viewId: number;
  path: string;
  document: Document | null;
  state: Record<string, Json>;
  status: string;
}

/** The event builders the client calls while observed (`client.obs`). Absent while nobody observes. */
export interface ObserveHooks {
  /** `ready` is a new store: its state observer is attached here. */
  view(view: View, phase: "open" | "ready" | "refresh" | "close"): void;
  ops(view: View, ops: readonly Op[], source: BatchSource, result: ApplyResult | PreviewResult): void;
  diagnostic(d: Diagnostic, path?: string): void;
  channelStatus(status: ChannelStatus): void;
  channel(e: Omit<Extract<ClientEvent, { type: "channel" }>, "type">): void;
  /** Observers went from none to some (`true`) or back (`false`): swap the transport, (de)attach state observers. */
  active(on: boolean): void;
  inspect(): { views: ViewInspection[] };
}

let nextRequestId = 1;

export function install(client: ClientRuntime, observers: ReadonlySet<(e: ClientEvent) => void>, views: ReadonlySet<View>): ObserveHooks {
  const raw = client.transport;
  const wrapped = observeTransport(raw, (e) => emit(e));
  const emit = (e: ClientEvent) => {
    for (const fn of [...observers]) {
      try {
        fn(e);
      } catch {
        // an observer must not break the client
      }
    }
  };
  const watch = (view: View) => {
    const store = view.getSnapshot().store;
    if (store) store.onState = (keys) => emit({ type: "state", viewId: view.id, path: view.currentPath, keys });
  };
  return {
    view(view, phase) {
      if (phase === "ready") watch(view);
      emit({ type: "view", viewId: view.id, path: view.currentPath, phase });
    },
    ops: (view, ops, source, result) =>
      emit({
        type: "ops",
        viewId: view.id,
        path: view.currentPath,
        source,
        ops,
        ok: result.ok,
        effects: result.ok && result.effects.length ? result.effects : undefined,
        error: result.ok ? undefined : { code: result.error.code, message: result.error.message },
      }),
    diagnostic: (d, path) => emit({ type: "diagnostic", path, code: d.code, message: d.message, detail: d.detail }),
    channelStatus: (status) => emit({ type: "channelStatus", status }),
    channel: (e) => emit({ type: "channel", ...e }),
    active(on) {
      client.transport = on ? wrapped : raw;
      for (const view of views) {
        if (on) watch(view);
        else {
          const store = view.getSnapshot().store;
          if (store) store.onState = null;
        }
      }
    },
    inspect: () => ({
      views: [...views].map((view) => {
        const snap = view.getSnapshot();
        return {
          viewId: view.id,
          path: view.currentPath,
          document: snap.store?.toDocument() ?? null,
          state: snap.store?.getStateObject() ?? {},
          status: snap.status,
        };
      }),
    }),
  };
}

/** Wraps a transport so its requests are reported. */
function observeTransport(t: Transport, emit: (e: ClientEvent) => void): Transport {
  const track = <R>(method: "GET" | "POST", url: string, run: () => Promise<R>, outcome: (r: R) => { status?: number; error?: string }): Promise<R> => {
    const id = nextRequestId++;
    const t0 = Date.now();
    emit({ type: "request", id, method, url, phase: "start" });
    const end = (extra: { status?: number; error?: string }) => emit({ type: "request", id, method, url, phase: "end", ms: Date.now() - t0, ...extra });
    return run().then(
      (r) => (end(outcome(r)), r),
      (e: unknown) => {
        end({ error: (e as Error)?.message ?? String(e) });
        throw e;
      },
    );
  };
  const urlOf = (path: string) => (t as { url?: (p: string) => string }).url?.(path) ?? path;
  const w: Transport = {
    sendEvent: (path, req, o) =>
      track(
        "POST",
        urlOf(path),
        () => t.sendEvent(path, req, o),
        (r) => (r.ok ? { status: 200 } : { status: r.status, error: r.error?.code }),
      ),
    loadDocument: (path, o) =>
      track(
        "GET",
        urlOf(path),
        () => t.loadDocument(path, o),
        (r) =>
          r.kind === "document"
            ? { status: 200 }
            : r.kind === "not_modified"
              ? { status: 304 }
              : r.kind === "empty"
                ? { status: 204 }
                : r.kind === "error"
                  ? { status: r.status }
                  : { error: r.message },
      ),
  };
  if (t.loadTheme) w.loadTheme = (id, o) => t.loadTheme!(id, o);
  if (t.openStream)
    w.openStream = (path, o) =>
      track(
        "GET",
        urlOf(path),
        () => t.openStream!(path, o),
        (r) => ({ status: r.status }),
      );
  return w;
}
