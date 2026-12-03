// Pure state for the devtools UI: server messages in, a view model out.
import type { AppInfo, ChannelStatus, ClientEvent, ViewSnapshot, UiMessage } from "../../src/protocol.ts";

/** Entries kept per log. */
export const CAP = 1000;

export interface Entry<E> {
  seq: number;
  t: number;
  e: E;
  /** Set when the bridge dropped the payload for being over its size cap: the serialized size in characters. */
  truncated?: number;
}
type Of<T extends ClientEvent["type"]> = Extract<ClientEvent, { type: T }>;
export type OpsEntry = Entry<Of<"ops">>;
export type DiagnosticEntry = Entry<Of<"diagnostic">>;
export type ChannelEntry = Entry<Of<"channel">>;
export type RequestEntry = Entry<Of<"request">>;

export interface AppState {
  info: AppInfo;
  online: boolean;
  seq: number;
  views: ViewSnapshot[];
  ops: OpsEntry[];
  diagnostics: DiagnosticEntry[];
  requests: RequestEntry[];
  channelLog: ChannelEntry[];
  /** Per channel: the last seq seen and the message count. */
  channels: Record<string, { seq?: number; count: number }>;
  channelStatus: ChannelStatus | null;
}

export interface Store {
  apps: Record<number, AppState>;
}

export const emptyStore: Store = { apps: {} };

const blank = (info: AppInfo): AppState => ({
  info,
  online: true,
  seq: 0,
  views: [],
  ops: [],
  diagnostics: [],
  requests: [],
  channelLog: [],
  channels: {},
  channelStatus: null,
});

/** Lists created during the current batch: safe to change in place (everything older is shared with React). */
type Owned = Set<unknown[]>;

/** The list with `item` added and the oldest dropped past `CAP`. Copies the list once per batch, not once per event. */
const push = <T>(list: T[], item: T, owned: Owned): T[] => {
  let out = list;
  if (!owned.has(list)) {
    out = list.slice();
    owned.add(out);
  }
  out.push(item);
  if (out.length > CAP) out.splice(0, out.length - CAP);
  return out;
};

function applyEvent(a: AppState, t: number, event: ClientEvent, owned: Owned, truncated?: number): AppState {
  const entry = <E>(e: E): Entry<E> => ({ seq: a.seq, t, e, ...(truncated === undefined ? {} : { truncated }) });
  const next = { ...a, seq: a.seq + 1 };
  switch (event.type) {
    case "view": {
      const rest = a.views.filter((s) => s.viewId !== event.viewId);
      if (event.phase === "close") return { ...next, views: rest };
      const prev = a.views.find((s) => s.viewId === event.viewId);
      const view: ViewSnapshot = {
        viewId: event.viewId,
        path: event.path,
        // the document and state come from snapshots
        document: prev?.document ?? null,
        state: prev?.state ?? {},
        status: event.phase === "open" ? "loading" : "ready",
      };
      return { ...next, views: [...rest, view].sort((x, y) => x.viewId - y.viewId) };
    }
    case "ops":
      return { ...next, ops: push(a.ops, entry({ ...event, ops: event.ops ?? [] }), owned) };
    case "diagnostic":
      return { ...next, diagnostics: push(a.diagnostics, entry(event), owned) };
    case "request": {
      // `start` adds a row; `end` fills it in. A request whose start fell out of the log is added by its end.
      let i = a.requests.length - 1;
      while (i >= 0 && a.requests[i]!.e.id !== event.id) i--;
      if (i < 0) return { ...next, requests: push(a.requests, entry(event), owned) };
      const requests = owned.has(a.requests) ? a.requests : a.requests.slice();
      owned.add(requests);
      requests[i] = { ...requests[i]!, e: { ...requests[i]!.e, ...event } };
      return { ...next, requests };
    }
    case "channel": {
      const c = a.channels[event.channel];
      const channels = { ...a.channels, [event.channel]: { seq: event.seq ?? c?.seq, count: (c?.count ?? 0) + 1 } };
      return { ...next, channels, channelLog: push(a.channelLog, entry(event), owned) };
    }
    case "channelStatus":
      return { ...next, channelStatus: event.status };
    default:
      return a; // "state": the values arrive in the next snapshot
  }
}

/** Applies a batch of messages, copying each log once however many events the batch holds. */
export const reduceAll = (store: Store, ms: readonly UiMessage[]): Store => {
  const owned: Owned = new Set();
  return ms.reduce((s, m) => step(s, m, owned), store);
};

/** One message. */
export const reduce = (store: Store, m: UiMessage): Store => step(store, m, new Set());

function step(store: Store, m: UiMessage, owned: Owned): Store {
  if (m.type === "apps") {
    const apps: Record<number, AppState> = {};
    const live = new Set(m.apps.map((a) => a.id));
    for (const info of m.apps) apps[info.id] = store.apps[info.id] ?? blank(info);
    for (const [id, a] of Object.entries(store.apps)) {
      if (live.has(Number(id))) continue;
      // An app that reconnected under the same name replaces its offline entry.
      if (!m.apps.some((i) => i.app === a.info.app && i.platform === a.info.platform)) apps[Number(id)] = { ...a, online: false };
    }
    return { apps };
  }
  const a = store.apps[m.app];
  if (!a) return store;
  const msg = m.msg;
  let next: AppState;
  if (msg.type === "snapshot") next = { ...a, views: msg.inspect.views };
  else if (msg.type === "event") next = applyEvent(a, msg.t, msg.event, owned);
  else next = applyEvent(a, msg.t, msg.event as unknown as ClientEvent, owned, msg.bytes);
  return next === a ? store : { apps: { ...store.apps, [m.app]: next } };
}
