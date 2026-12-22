import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Document, EventRequest, Op } from "@viewdat/protocol";
import type { EventResult } from "@viewdat/client";
import { Dispatcher, ViewStore, type DispatchHost, type StoreOptions } from "@viewdat/client/internal";
import type { ThemeResource } from "@viewdat/catalog/runtime";
import { ThemeContext, useViewdatContext, type ViewContextValue } from "./context.js";
import { useLatest } from "./latest.js";
import type { Runtime } from "./runtime.js";
import { useViewTheme, type LocalThemeProps } from "./theme.js";
import { ViewBody } from "./view-body.js";

/** Handles the `server` events of an embedded document; returned ops are applied like a server's batch. */
// biome-ignore lint/suspicious/noConfusingVoidType: handlers may return nothing (`void`/`Promise<void>`); `undefined` would reject them.
export type ViewEventHandler = (request: EventRequest) => void | readonly Op[] | Promise<void | readonly Op[]>;

/**
 * A store for a document the app holds (no server). Created once from the first document, like
 * `useState`; `apply` ops to change it. `sourceMode` (protocol §9) keeps section references as
 * opaque leaves; both are for `@viewdat/react/editor`.
 */
export function useDocumentStore(doc: Document, options: { sourceMode?: boolean } = {}): ViewStore {
  const { rt, registry } = useViewdatContext();
  const [store] = useState(() => {
    let created: ViewStore | null = null;
    const opts: StoreOptions = {
      hasSlot: registry.info.hasSlot,
      limits: rt.client?.options.limits,
      env: () => rt.env.get(),
      breakpoints: registry.info.breakpoints,
      // The current path (a reload may change it), not the first document's.
      onDiagnostic: (d) => rt.diagnostic(d, created ? created.getPath() : doc.path),
    };
    created = new ViewStore(doc, options.sourceMode ? { ...opts, sourceMode: true } : opts);
    return created;
  });
  return store;
}

/** Renders a store the caller holds and applies ops to (`@viewdat/react/editor`). */
export function StoreView({
  store,
  onEvent,
  theme,
  onThemeIgnored,
}: {
  store: ViewStore;
  onEvent?: ViewEventHandler | undefined;
  theme?: ThemeResource | undefined;
  onThemeIgnored?: LocalThemeProps["onThemeIgnored"] | undefined;
}): ReactNode {
  const { rt } = useViewdatContext();
  const merged = useViewTheme(null, theme, onThemeIgnored);
  const onEventRef = useLatest(onEvent);

  // Created lazily on first dispatch and disposed on unmount (StrictMode-safe: a
  // disposed dispatcher is replaced on the next dispatch).
  const current = useRef<{ store: ViewStore; dispatcher: Dispatcher; disposed: boolean } | null>(null);
  useEffect(
    () => () => {
      const c = current.current;
      if (c && c.store === store) {
        c.dispatcher.dispose();
        c.disposed = true;
      }
    },
    [store],
  );

  const ctx = useMemo<ViewContextValue>(() => {
    const get = () => {
      let c = current.current;
      if (!c || c.store !== store || c.disposed) {
        c = { store, dispatcher: createViewDispatcher(store, rt, () => onEventRef.current), disposed: false };
        current.current = c;
      }
      return c.dispatcher;
    };
    return { store, view: null, dispatch: (action, origin) => get().dispatch(action, origin) };
  }, [store, rt]);
  return (
    <ThemeContext value={merged}>
      <ViewBody ctx={ctx} />
    </ThemeContext>
  );
}

function createViewDispatcher(store: ViewStore, rt: Runtime, onEvent: () => ViewEventHandler | undefined): Dispatcher {
  const host: DispatchHost = {
    navigate: (r) => rt.host.navigate(r),
    back: () => rt.host.back(),
    openUrl: (u) => rt.host.openUrl(u),
    refresh: () => rt.diagnostic({ code: "refresh_unsupported", message: "refresh: an embedded document has no server to reload from" }, store.getPath()),
    hasAppAction: (n) => rt.host.hasAppAction(n),
    runAppAction: (n, p, ctx) => rt.host.runAppAction(n, p, ctx),
    isOnline: () => true,
    diagnostic: (d) => rt.diagnostic(d, store.getPath()),
  };
  return new Dispatcher(store, {
    host,
    scheduler: rt.client?.scheduler,
    allowsUrl: (u) => rt.allowsUrl(u),
    transport: {
      async sendEvent(_path, body): Promise<EventResult> {
        const handler = onEvent();
        if (!handler) {
          rt.diagnostic({ code: "no_event_handler", message: `server event "${body.event}" in an embedded document without onEvent` }, store.getPath());
          return { ok: false, status: 0, error: { code: "network", message: "no onEvent handler" } };
        }
        const ops = await handler(body);
        return { ok: true, ops: ops ? [...ops] : [] };
      },
    },
  });
}
