import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import type { ChannelStatus, Diagnostic, View, ViewError, ViewSnapshot } from "@viewdat/client";
import { LOADING, type ViewStore } from "@viewdat/client/internal";
import { ViewContext, useViewdatContext, type ViewContextValue } from "./context.js";
import { actionHref } from "./href.js";

const noopSubscribe = () => () => {};

/** The `View` of the nearest `<ViewdatView>` (null for a view rendered from a `document`). */
function useView(): View | null {
  return useContext(ViewContext)?.view ?? null;
}

/**
 * The function that dispatches an action on the nearest `<ViewdatView>`, the one node events use: for a server
 * view and for a view rendered from a `document` alike. Null outside a view. A server view that hasn't opened yet drops it.
 */
export function useViewDispatch(): ViewContextValue["dispatch"] | null {
  return useContext(ViewContext)?.dispatch ?? null;
}

/** Reports a diagnostic from a component, on the nearest provider, with the path of the view it is in. */
export function useDiagnostic(): (d: Diagnostic) => void {
  const { rt } = useViewdatContext();
  const store = useContext(ViewContext)?.store;
  return useCallback((d) => rt.diagnostic(d, store?.getPath()), [rt, store]);
}

/** `actionHref` for the nearest provider: the URL an action goes to, if it goes to one. */
export function useActionHref(): (action: Parameters<typeof actionHref>[0]) => string | undefined {
  const { rt } = useViewdatContext();
  return useCallback((action) => actionHref(action, rt), [rt]);
}

/** A value derived from the nearest view's store, re-read on every commit. `select` must return a primitive (or a stable object). */
export function useViewSelector<T>(select: (store: ViewStore) => T): T {
  const store = useContext(ViewContext)?.store;
  if (!store) throw new Error("viewdat: useViewSelector must be used inside <ViewdatView>");
  const subscribe = useCallback((cb: () => void) => store.subscribe(cb), [store]);
  const read = () => select(store);
  return useSyncExternalStore(subscribe, read, read);
}

/** What `useViewStatus` returns: the nearest view's load and refresh status. */
export interface ViewStatus {
  status: ViewSnapshot["status"];
  error: ViewError | null;
  refreshing: boolean;
  /** Rendered from a stale copy (missed a recovery while hidden, a failed refresh, or offline persistence). */
  stale: boolean;
  /** Why the last refresh failed (the view stays ready and `stale`); `retry` re-runs it. Null otherwise. */
  refreshError: ViewError | null;
  /** Progressive loads: placeholder ids still to come (or, when `incomplete`, that never came). */
  deferred: readonly string[];
  /** The progressive load ended with placeholders still deferred. */
  incomplete: boolean;
}

const READY: ViewStatus = Object.freeze({
  status: "ready",
  error: null,
  refreshing: false,
  stale: false,
  refreshError: null,
  deferred: LOADING.deferred,
  incomplete: false,
});

/**
 * Status of the nearest view, for banners and pull-to-refresh indicators.
 * For a view rendered from a `document` it is always "ready".
 */
export function useViewStatus(): ViewStatus {
  const view = useView();
  const snap = useSyncExternalStore(view ? view.subscribe : noopSubscribe, view ? view.getSnapshot : () => null, view ? view.getSnapshot : () => null);
  return useMemo(
    () =>
      snap
        ? {
            status: snap.status,
            error: snap.error,
            refreshing: snap.refreshing,
            stale: snap.stale,
            refreshError: snap.refreshError,
            deferred: snap.deferred,
            incomplete: snap.incomplete,
          }
        : READY,
    [snap],
  );
}

/** What `useDeferred` returns for one node. */
export interface DeferredStatus {
  /** This node is a placeholder of a progressive load whose content hasn't arrived (streaming §1.2). */
  deferred: boolean;
  /** The load ended without it: show an inline error and offer `retry`. */
  failed: boolean;
  /** Refreshes the view (keeping bound input). A no-op outside a `<ViewdatView>`. */
  retry: () => void;
}

const noop = () => {};
const NOT_DEFERRED: DeferredStatus = Object.freeze({ deferred: false, failed: false, retry: noop });

/**
 * For placeholder components (`Skeleton`, `Spinner`): whether the node is still
 * deferred in a progressive load, or failed to arrive. Pass the component's
 * `node` prop (or its id). Re-renders only when this node's status changes.
 *
 * ```tsx
 * Skeleton: ({ node }) => {
 *   const { failed, retry } = useDeferred(node);
 *   return failed ? <InlineError onRetry={retry} /> : <Shimmer />;
 * }
 * ```
 */
export function useDeferred(node: { id?: string | undefined } | string | undefined): DeferredStatus {
  const view = useView();
  const id = typeof node === "string" ? node : node?.id;
  // 0: not deferred, 1: deferred, 2: failed. A number, so other ids' changes don't re-render.
  const read = () => {
    if (!view || id === undefined) return 0;
    const s = view.getSnapshot();
    return s.deferred.includes(id) ? (s.incomplete ? 2 : 1) : 0;
  };
  const code = useSyncExternalStore(view ? view.subscribe : noopSubscribe, read, read);
  return useMemo(() => (code === 0 && !view ? NOT_DEFERRED : { deferred: code !== 0, failed: code === 2, retry: view ? view.retry : noop }), [code, view]);
}

const CHANNELS_OFF: ChannelStatus = Object.freeze({ state: "off", channels: Object.freeze([]) });

/** The client's live-channel connection status (streaming §2), for connection banners and devtools. */
export function useChannelStatus(): ChannelStatus {
  const channels = useViewdatContext().client?.channels ?? null;
  return useSyncExternalStore(
    channels ? channels.subscribe : noopSubscribe,
    channels ? channels.getSnapshot : () => CHANNELS_OFF,
    channels ? channels.getSnapshot : () => CHANNELS_OFF,
  );
}
