import { type BridgeMessage, type ClientEvent, type Observable, WIRE_VERSION } from "./protocol.js";

declare const process: { env: { NODE_ENV?: string } };

/** Options for `connectDevtools`. */
export interface DevtoolsOptions {
  /** The `viewdat devtools` server. Default `ws://localhost:7357`. React Native devices use the host's IP; the Android emulator uses `ws://10.0.2.2:7357`. */
  url?: string;
  /** Shown in the app picker. Default: the page's host, or "app". */
  name?: string;
  /** Events kept while disconnected and sent on the next connect (also capped at 1 MiB in all). Default 200; 0 keeps none. */
  ring?: number;
  /** Largest message sent, in characters. Larger events become a `truncated` marker. Default 262144. */
  maxBytes?: number;
}

const noop = () => {};

/**
 * Streams a client's views, ops, state, channels, requests, and diagnostics to `viewdat devtools`.
 * Development only: a production build (`process.env.NODE_ENV === "production"`) makes this a no-op
 * and bundlers drop the implementation. Without a bundler define and without a global `process`
 * (unbundled browser ESM) it is also a no-op. Returns `disconnect`.
 */
export function connectDevtools(client: Observable, options: DevtoolsOptions = {}): () => void {
  try {
    if (process.env.NODE_ENV !== "production") return start(client, options);
  } catch {
    // no `process` and no bundler define
  }
  return noop;
}

/** JSON.stringify that survives errors, bigints, and functions in `diagnostic.detail`. */
function replacer(_key: string, v: unknown): unknown {
  if (v instanceof Error) return { name: v.name, message: v.message };
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "function") return undefined;
  return v;
}

const SNAPSHOT_DELAY = 120;
const MAX_BACKOFF = 30_000;
/** Largest backlog held while disconnected, in characters. */
const MAX_BACKLOG = 1_048_576;

function start(client: Observable, { url = "ws://localhost:7357", name, ring = 200, maxBytes = 262_144 }: DevtoolsOptions): () => void {
  const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!WS) return noop;
  const endpoint = `${url.replace(/\/+$/, "").replace(/\/bridge$/, "")}/bridge`;
  const nav = (globalThis as { navigator?: { product?: string } }).navigator;
  const platform = nav?.product === "ReactNative" ? "react-native" : "web";
  const app = name ?? (globalThis as { location?: { host?: string } }).location?.host ?? "app";

  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let stopped = false;
  let open = false;
  /** Events seen while disconnected, already serialized so no live document is held. */
  let backlog: string[] = [];
  let backlogChars = 0;

  const encode = (m: BridgeMessage): string | null => {
    let text: string | undefined;
    try {
      text = JSON.stringify(m, replacer);
    } catch {
      // cyclic or otherwise unserializable: fall through to the marker
    }
    if (text !== undefined && text.length <= maxBytes) return text;
    if (m.type === "event") {
      const stub: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(m.event)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") stub[k] = v;
      return JSON.stringify({ v: WIRE_VERSION, type: "truncated", t: m.t, bytes: text?.length ?? -1, event: stub } satisfies BridgeMessage);
    }
    return null; // an oversized snapshot is skipped; the next one may fit
  };

  const send = (m: BridgeMessage) => {
    const text = encode(m);
    if (text !== null) socket?.send(text);
  };

  const snapshot = (): BridgeMessage => ({ v: WIRE_VERSION, type: "snapshot", t: Date.now(), inspect: client.inspect() });

  // The tree and state are reported as snapshots: sent on connect and, shortly after the last change, while connected.
  const scheduleSnapshot = () => {
    if (!open || snapshotTimer !== undefined) return;
    snapshotTimer = setTimeout(() => {
      snapshotTimer = undefined;
      if (open) send(snapshot());
    }, SNAPSHOT_DELAY);
  };

  const unobserve = client.observe((event: ClientEvent) => {
    const m: BridgeMessage = { v: WIRE_VERSION, type: "event", t: Date.now(), event };
    if (open) {
      send(m);
      if (event.type === "view" || event.type === "ops" || event.type === "state") scheduleSnapshot();
    } else if (ring > 0) {
      const text = encode(m);
      if (text === null) return;
      backlog.push(text);
      backlogChars += text.length;
      while (backlog.length > ring || backlogChars > MAX_BACKLOG) backlogChars -= backlog.shift()!.length;
    }
  });

  const connect = () => {
    timer = undefined;
    if (stopped) return;
    let ws: WebSocket;
    try {
      ws = new WS(endpoint);
    } catch {
      retry();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      attempt = 0;
      open = true;
      send({ v: WIRE_VERSION, type: "hello", app, platform });
      // The backlog is older than the snapshot: send it first so the snapshot is what the UI ends on.
      for (const text of backlog) socket?.send(text);
      backlog = [];
      backlogChars = 0;
      send(snapshot());
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      open = false;
      retry();
    };
    ws.onerror = () => {}; // `close` follows and drives the retry
  };

  const retry = () => {
    if (stopped || timer !== undefined) return;
    const delay = Math.min(MAX_BACKOFF, 500 * 2 ** attempt++);
    timer = setTimeout(connect, delay / 2 + Math.random() * (delay / 2));
  };

  connect();

  return () => {
    stopped = true;
    open = false;
    unobserve();
    clearTimeout(timer);
    clearTimeout(snapshotTimer);
    backlog = [];
    backlogChars = 0;
    const ws = socket;
    socket = null;
    try {
      ws?.close();
    } catch {}
  };
}
