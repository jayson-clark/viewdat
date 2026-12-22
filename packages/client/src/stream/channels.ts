import type { Op } from "@viewdat/protocol";
import type { ChannelStatus, ClientRuntime } from "../client.js";
import type { View } from "../view.js";
import { parseRetryAfter, type StreamingResponse, type StreamingTransport } from "../transport.js";
import { SseParser } from "./sse.js";

/**
 * The live-channel connection (streaming §2): one connection per client,
 * multiplexing the channels of every mounted view. Loaded on demand by
 * `createClient` when `streaming.channels` is on, so apps without
 * channels don't ship it.
 *
 * It is SSE, whose channels are fixed when it opens (§2.2.1): when a wanted
 * channel isn't held, the connection is replaced by one with the full set.
 */

/** Backoff cap (§2.5). */
export const MAX_BACKOFF_MS = 30_000;
/** A connection open this long resets the backoff (§2.5). */
export const STABLE_MS = 60_000;
/** Backoff base when the server sends no `retry:` (§2.5). */
export const DEFAULT_RETRY_MS = 1000;
/** Smallest backoff base a `retry:` field can set (`retry: 0` would reconnect in a hot loop). */
export const MIN_RETRY_MS = 250;
/** Recovery spread when the hello has no `recoveryWindow` (§2.2). */
export const DEFAULT_RECOVERY_WINDOW_MS = 3000;
/** Largest `recoveryWindow` a hello can set (§2.2). */
const MAX_RECOVERY_WINDOW_MS = 60_000;

/** A connection without a byte for this long is dead: servers ping every 15 to 30 s (§2.2). */
const SILENCE_MS = 45_000;

/** A baseline without `age`: the channel hasn't published for at least this long (§2.2.1). */
const UNKNOWN_AGE_MS = 120_000;

export const STREAM_PATH = "/_viewdat/stream";
const enc = encodeURIComponent;

/** `channels=` value: each name percent-encoded on its own, comma-joined (§2.2). */
export function channelsParam(channels: Iterable<string>): string {
  return [...channels].map(enc).join(",");
}

/** `Last-Event-ID`: `channel:seq` pairs with percent-encoded names, comma-joined (§2.3). */
export function lastEventId(baselines: Iterable<readonly [string, number]>): string {
  const out: string[] = [];
  for (const [ch, seq] of baselines) out.push(`${enc(ch)}:${seq}`);
  return out.join(",");
}

interface Conn {
  ctl: AbortController;
  /** The hello has arrived. */
  open: boolean;
  /** Channels requested that the server hasn't rejected (§2.2.1 "held"). */
  held: Set<string>;
  stableTimer: unknown;
  silenceTimer: unknown;
}

/** How long a channel no view wants any more stays wanted, so a re-subscribe costs no traffic (§2.2.1). */
const LINGER_MS = 30_000;

export interface ChannelManagerOptions {
  setStatus(status: ChannelStatus): void;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The first of each list, then the second of each, and so on. */
function turns<T>(lists: readonly (readonly T[])[]): T[] {
  const out: T[] = [];
  const longest = lists.reduce((n, l) => Math.max(n, l.length), 0);
  for (let i = 0; i < longest; i++) for (const l of lists) if (i < l.length) out.push(l[i]!);
  return out;
}

export class ChannelManager {
  private readonly views = new Map<View, { channels: Set<string>; off: () => void }>();
  /** Mounted views per channel. */
  private readonly refs = new Map<string, number>();
  /** Released channels still wanted, with their expiry timers. */
  private readonly lingering = new Map<string, unknown>();
  /** Channels the connection should have, in order of first subscription: referenced or lingering. */
  private readonly wanted = new Set<string>();
  /** Rejected by the server (`forbidden`, ...): not requested again until released for good or the context changes. */
  private readonly denied = new Set<string>();
  /** Highest seq applied per channel (§2.3). */
  private readonly baselines = new Map<string, number>();
  /** When each held channel last published, as far as this client can tell (`Date.now()`). */
  private readonly published = new Map<string, number>();
  private conn: Conn | null = null;
  private reconnectTimer: unknown = null;
  private failures = 0;
  private retryBase = DEFAULT_RETRY_MS;
  private recoveryWindow = DEFAULT_RECOVERY_WINDOW_MS;
  /** Why the connection stays closed until something changes: rejected (401/403) or not served (404, no transport support). */
  private halted: "unauthorized" | "unsupported" | null = null;
  /** The zero-delay timer of a queued change check, or null. */
  private flushTimer: unknown = null;
  private status: ChannelStatus = { state: "idle", channels: [] };
  constructor(
    private readonly client: ClientRuntime,
    private readonly opts: ChannelManagerOptions,
  ) {}

  private get transport(): Partial<StreamingTransport> {
    return this.client.transport;
  }

  // ── views ──

  attach(view: View): void {
    if (this.views.has(view)) return;
    const entry = { channels: new Set<string>(), off: () => {} };
    this.views.set(view, entry);
    entry.off = view.onSubscriptionsChanged(() => this.sync(view));
    this.sync(view);
  }

  detach(view: View): void {
    const entry = this.views.get(view);
    if (!entry) return;
    entry.off();
    this.views.delete(view);
    for (const ch of entry.channels) this.release(ch);
  }

  /** Re-reads a view's subscription list and adjusts the ref counts. */
  private sync(view: View): void {
    const entry = this.views.get(view);
    if (!entry) return;
    const next = new Set(view.getSnapshot().store?.getSubscriptions() ?? []);
    const added = [...next].filter((ch) => !entry.channels.has(ch));
    for (const ch of added) this.retain(ch);
    for (const ch of entry.channels) if (!next.has(ch)) this.release(ch);
    entry.channels = next;
    // A channel the connection already holds: batches that arrived while this view was loading didn't reach it.
    for (const ch of added) {
      const at = this.published.get(ch);
      if (at !== undefined) view.missedPublish(ch, at);
    }
  }

  private retain(ch: string): void {
    const n = this.refs.get(ch) ?? 0;
    this.refs.set(ch, n + 1);
    if (n > 0) return;
    const linger = this.lingering.get(ch);
    if (linger !== undefined) {
      // Re-subscribed within the linger time: still wanted, nothing changes on the wire.
      this.client.scheduler.clearTimeout(linger);
      this.lingering.delete(ch);
      return;
    }
    this.wanted.add(ch);
    // An addition: a connection refused as unauthorized may be tried again (§2.2).
    if (this.halted === "unauthorized") this.halted = null;
    this.scheduleFlush();
  }

  private release(ch: string): void {
    const n = (this.refs.get(ch) ?? 1) - 1;
    if (n > 0) {
      this.refs.set(ch, n);
      return;
    }
    this.refs.delete(ch);
    this.lingering.set(
      ch,
      this.client.scheduler.setTimeout(() => {
        this.lingering.delete(ch);
        this.drop(ch);
      }, LINGER_MS),
    );
  }

  /** The channel is no longer wanted. The connection closes when nothing is. */
  private drop(ch: string): void {
    this.wanted.delete(ch);
    this.denied.delete(ch);
    this.forget(ch);
    this.scheduleFlush();
  }

  // ── connection ──

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    // Changes made in the same turn (one render, one batch, views loading together) are checked once:
    // a zero-delay timer runs after every pending microtask and promise continuation (§2.2.1).
    this.flushTimer = this.client.scheduler.setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 0);
  }

  /** Compares the wanted set with the held one: only an addition replaces the connection (§2.2.1). */
  private flush(): void {
    if (this.halted) return;
    const c = this.conn;
    if (this.wanted.size === 0) {
      if (c) this.closeConnection();
      return;
    }
    // A pending backoff reconnect will carry the full set.
    if (this.reconnectTimer !== null) return;
    const list = this.requested();
    if (c ? list.every((ch) => c.held.has(ch)) : list.length === 0) return;
    if (c) this.teardown(c);
    this.connect();
  }

  /** The channels to request: wanted and not rejected. */
  private requested(): string[] {
    return [...this.wanted].filter((ch) => !this.denied.has(ch));
  }

  /**
   * The requested channels, most important first: the server takes a limited number, in order. The ones the views'
   * documents list come before those that `subscribe` ops added, which can add up without end. Views take turns, and so
   * do the first parts of the added names (`acme/`), so no one view or platform can use up the places. Names a URL can't
   * hold are dropped (§2.2.1).
   */
  private ordered(): string[] {
    const left = new Set<string>();
    for (const ch of this.requested()) {
      try {
        if (enc(ch)) left.add(ch);
      } catch {
        this.deny(ch, "invalid_name");
      }
    }
    const listed = [...this.views.keys()].map((v) => [...(v.getSnapshot().store?.getListedChannels() ?? [])]);
    const out = turns(listed).filter((ch) => left.delete(ch));
    const added = new Map<string, string[]>();
    for (const ch of left) {
      const group = ch.split("/", 1)[0]!;
      const names = added.get(group);
      if (names) names.push(ch);
      else added.set(group, [ch]);
    }
    return [...out, ...turns([...added.values()])];
  }

  /** Opens a connection with the full wanted set; lingering channels are dropped here (§2.2.1). */
  private connect(): void {
    if (this.conn || this.halted) return;
    for (const [ch, timer] of this.lingering) {
      this.client.scheduler.clearTimeout(timer);
      this.drop(ch);
    }
    this.lingering.clear();
    const list = this.ordered();
    if (!list.length) {
      this.publish();
      return;
    }
    if (!this.transport.openStream) {
      this.halted = "unsupported";
      this.diag("channel_stream_unsupported", "the transport has no openStream; channels are off");
      this.publish();
      return;
    }
    const c: Conn = { ctl: new AbortController(), open: false, held: new Set(list), stableTimer: null, silenceTimer: null };
    this.conn = c;
    this.heard(c);
    for (const ch of this.baselines.keys()) if (!c.held.has(ch)) this.forget(ch);
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    const last = lastEventId(list.filter((ch) => this.baselines.has(ch)).map((ch) => [ch, this.baselines.get(ch)!] as const));
    if (last) headers["Last-Event-ID"] = last;
    this.publish();
    void this.run(c, `${STREAM_PATH}?channels=${channelsParam(list)}`, headers);
  }

  private async run(c: Conn, path: string, headers: Record<string, string>): Promise<void> {
    let res: StreamingResponse;
    try {
      res = await this.transport.openStream!(path, { headers, signal: c.ctl.signal });
    } catch (e) {
      return this.lost(c, `stream connect failed: ${(e as Error)?.message ?? e}`);
    }
    if (this.conn !== c) return;
    if (res.status !== 200) {
      c.ctl.abort();
      const status = res.status;
      if (status === 401 || status === 403) {
        this.teardown(c);
        this.halted = "unauthorized";
        this.diag("channel_stream_unauthorized", `stream connect rejected with ${status}; waiting for a new channel`);
        this.client.options.onUnauthorized?.();
        this.publish();
        return;
      }
      if (status === 404) {
        this.teardown(c);
        this.halted = "unsupported";
        this.diag("channel_stream_unsupported", "the server has no /_viewdat/stream (404); channels are off");
        this.publish();
        return;
      }
      // The URL or `Last-Event-ID` is too long for the server or a proxy: as it is, it always will be. Without the header
      // no channel is lost: each one's age says which views missed a batch.
      if (status === 414 || status === 431) {
        const asked = [...c.held];
        if (headers["Last-Event-ID"]) for (const ch of asked) this.forget(ch);
        else for (const ch of asked.slice(asked.length >> 1)) this.deny(ch, "too_many_channels");
      }
      const retryAfter = status === 429 || status === 503 ? parseRetryAfter(res.headers.get("Retry-After")) : undefined;
      return this.lost(c, `stream connect failed with ${status}`, retryAfter);
    }
    const type = res.headers.get("Content-Type") ?? "";
    if (!type.includes("text/event-stream")) {
      c.ctl.abort();
      return this.lost(c, `stream response is ${type || "untyped"}, not text/event-stream`);
    }
    const parser = new SseParser({
      maxBytes: this.client.limits.payloadBytes,
      onData: (data) => this.message(c, data),
      onRetry: (ms) => {
        if (this.conn === c) this.retryBase = Math.max(MIN_RETRY_MS, ms);
      },
      onError: (message) => {
        this.diag("limit_exceeded", `${message}; reconnecting`, { limit: "payloadBytes" });
        // Without baselines the message isn't replayed, and the channels' ages say which views missed it.
        for (const ch of [...this.baselines.keys()]) this.forget(ch);
        c.ctl.abort();
        this.lost(c, message);
      },
    });
    try {
      for await (const chunk of res.body) {
        if (this.conn !== c) return;
        this.heard(c);
        parser.push(chunk);
      }
    } catch (e) {
      return this.lost(c, `stream broke: ${(e as Error)?.message ?? e}`);
    }
    this.lost(c, "stream ended");
  }

  /** Something arrived (or the connect began): restarts the wait after which the connection counts as dead. */
  private heard(c: Conn): void {
    if (c.silenceTimer !== null) this.client.scheduler.clearTimeout(c.silenceTimer);
    c.silenceTimer = this.client.scheduler.setTimeout(() => this.lost(c, `no data for ${SILENCE_MS / 1000} s`), SILENCE_MS);
  }

  /** The connection dropped or failed: reconnect after a jittered backoff (§2.5). */
  private lost(c: Conn, why: string, retryAfter?: number): void {
    if (this.conn !== c) return;
    this.teardown(c);
    this.diag("channel_stream_disconnected", why);
    this.scheduleReconnect(retryAfter);
  }

  private scheduleReconnect(retryAfter?: number): void {
    if (this.wanted.size === 0) {
      this.publish();
      return;
    }
    const cap = Math.min(MAX_BACKOFF_MS, this.retryBase * 2 ** this.failures);
    this.failures++;
    let delay = this.client.random() * cap;
    // 429/503: at least Retry-After, plus up to 50% jitter (HTTP §6).
    if (retryAfter !== undefined) delay = Math.max(delay, retryAfter * (1 + this.client.random() * 0.5));
    if (this.reconnectTimer !== null) this.client.scheduler.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = this.client.scheduler.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.publish();
  }

  private teardown(c: Conn): void {
    c.ctl.abort();
    if (c.stableTimer !== null) this.client.scheduler.clearTimeout(c.stableTimer);
    if (c.silenceTimer !== null) this.client.scheduler.clearTimeout(c.silenceTimer);
    if (this.conn === c) this.conn = null;
  }

  private closeConnection(): void {
    if (this.conn) this.teardown(this.conn);
    this.publish();
  }

  // ── messages ──

  private message(c: Conn, data: string): void {
    if (this.conn !== c) return;
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch (e) {
      this.diag("channel_stream_error", `stream message is not JSON: ${(e as Error)?.message}`);
      return;
    }
    if (!c.open) {
      if (!isObj(msg) || "channel" in msg) {
        this.lost(c, "the first stream message is not a hello");
        return;
      }
      this.opened(c, msg.recoveryWindow);
      return;
    }
    this.handle(c, msg);
  }

  /** The hello arrived: the connection is open (§2.2). */
  private opened(c: Conn, w: unknown): void {
    c.open = true;
    this.recoveryWindow = typeof w === "number" && w >= 0 && Number.isFinite(w) ? Math.min(w, MAX_RECOVERY_WINDOW_MS) : DEFAULT_RECOVERY_WINDOW_MS;
    c.stableTimer = this.client.scheduler.setTimeout(() => {
      c.stableTimer = null;
      if (this.conn === c) this.failures = 0;
    }, STABLE_MS);
    this.publish();
  }

  /** A channel message (§2.2, §2.3). */
  private handle(c: Conn, msg: unknown): void {
    this.client.schemaCheck("channel", msg);
    if (!isObj(msg) || typeof msg.channel !== "string") {
      this.diag("channel_stream_error", "channel message has no `channel`", msg);
      return;
    }
    const ch = msg.channel;
    if (msg.error !== undefined) {
      const code = isObj(msg.error) && typeof msg.error.code === "string" ? msg.error.code : "error";
      this.reject(c, ch, code);
      return;
    }
    // A lingering channel has no subscribers, but its baseline moves (§2.2.1).
    if (!c.held.has(ch) || !this.wanted.has(ch)) return;
    const seq = msg.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
      this.diag("channel_stream_error", `channel message for ${ch} has no valid seq`, msg);
      return;
    }
    const base = this.baselines.get(ch);
    if (base !== undefined && seq <= base) return; // duplicate (§2.3)
    this.baselines.set(ch, seq);
    if (base === undefined) {
      // The channel's first message: its `age` says whether the views' documents may have missed a batch (§2.2.1).
      const at = Date.now() - (typeof msg.age === "number" && msg.age >= 0 ? msg.age : UNKNOWN_AGE_MS);
      this.published.set(ch, at);
      for (const s of this.subscribers(ch)) s.missedPublish(ch, at);
    } else this.published.set(ch, Date.now());
    if (base !== undefined && seq > base + 1) {
      // A gap: the fresh document is the new baseline, so this batch isn't applied.
      for (const s of this.subscribers(ch)) s.recover(`channel_gap ${ch}`, this.recoveryWindow);
      return;
    }
    const ops = msg.ops;
    if (ops === undefined) return;
    if (!Array.isArray(ops)) {
      this.diag("channel_stream_error", `channel message for ${ch} has invalid ops`, msg);
      return;
    }
    this.client.obs?.channel({ channel: ch, seq, ops: ops as Op[] });
    if (!ops.length) return;
    for (const s of this.subscribers(ch)) void s.applyBatch(ops as Op[], "channel", this.recoveryWindow);
  }

  private forget(ch: string): void {
    this.baselines.delete(ch);
    this.published.delete(ch);
  }

  private subscribers(ch: string): View[] {
    const out: View[] = [];
    for (const [s, e] of this.views) if (e.channels.has(ch)) out.push(s);
    return out;
  }

  private reject(c: Conn, ch: string, code: string): void {
    c.held.delete(ch);
    this.deny(ch, code);
    this.publish();
  }

  private deny(ch: string, code: string): void {
    // A late error for a channel the app no longer wants only drops it from the connection;
    // remembering it as denied would block a later, unrelated subscribe to the same channel.
    this.client.obs?.channel({ channel: ch, error: { code } });
    if (this.wanted.has(ch)) this.denied.add(ch);
    this.forget(ch);
    this.diag(code === "forbidden" ? "channel_forbidden" : "channel_error", `channel ${ch} was rejected (${code}) and dropped`, { channel: ch, code });
  }

  // ── public ──

  /** Reconnects now with the full set (the connection context changed: locale, identity). */
  reconnect(): void {
    this.denied.clear();
    this.halted = null;
    this.failures = 0;
    if (this.conn) this.teardown(this.conn);
    if (this.reconnectTimer !== null) {
      this.client.scheduler.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect();
    this.publish();
  }

  /** Closes the connection and cancels every timer. A later subscription change reopens it. */
  close(): void {
    for (const [ch, timer] of this.lingering) {
      this.client.scheduler.clearTimeout(timer);
      this.lingering.delete(ch);
      this.wanted.delete(ch);
      this.denied.delete(ch);
      this.forget(ch);
    }
    if (this.reconnectTimer !== null) this.client.scheduler.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    // A check queued before close() would otherwise reopen the connection.
    if (this.flushTimer !== null) this.client.scheduler.clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.failures = 0;
    this.closeConnection();
  }

  // ── status ──

  private publish(): void {
    const c = this.conn;
    const state: ChannelStatus["state"] =
      this.halted ?? (c ? (c.open ? "open" : this.failures > 0 ? "reconnecting" : "connecting") : this.reconnectTimer !== null ? "reconnecting" : "idle");
    const channels = c ? [...c.held] : [];
    const prev = this.status;
    if (prev.state === state && prev.channels.length === channels.length && prev.channels.every((ch, i) => ch === channels[i])) return;
    this.status = Object.freeze({ state, channels: Object.freeze(channels) });
    this.opts.setStatus(this.status);
  }

  private diag(code: string, message: string, detail?: unknown): void {
    this.client.diagnostic(detail === undefined ? { code, message } : { code, message, detail });
  }
}
