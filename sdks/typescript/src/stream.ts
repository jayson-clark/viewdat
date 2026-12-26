import { AsyncLocalStorage } from "node:async_hooks";
import type { Op } from "@viewdat/protocol";
import type { ChannelBackend, PublishedBatch } from "./channel-backend.js";
import type { SectionDef } from "./expand.js";
import { validChannel } from "./routes.js";
import { ALL_DIMENSIONS, type Dimension } from "./varies.js";
import { ViewdatError, type Logger } from "./errors.js";
import { baselineAge, DEFAULT_RECOVERY_WINDOW, helloFrame, PING, sseFrame } from "./sse.js";
import { limiter, quoted, timerMs, within } from "./util.js";
import { StreamWriter } from "./writer.js";
import { jcs } from "./jcs.js";
import { isSectionRef, type Source, type SourceOp, type SourceNode } from "./types.js";

// ── Options and metrics ─────────────────────────────────────────────────────

/** Concurrent `authorize` calls per connect request; the rest wait (streaming §2.8). */
const AUTHORIZE_CONCURRENCY = 16;
/** How long one `authorize` call may take (streaming §2.8). */
const AUTHORIZE_MS = 10_000;
/** How long a client has to read the rest of a stream the server ended. */
const CLOSE_GRACE_MS = 10_000;
/** How many batches of a replay render at once for one connection. */
const REPLAY_CONCURRENCY = 8;
/** In development, one publish rendering more variants than this on an instance is warned about (sections §2.1). */
const RENDER_WARNING = 50;

/** The `stream` option of `createApp`: live channels' backend, SSE timing, limits, and metrics hook (streaming §2). */
export interface StreamOptions {
  /** Where seqs, replay buffers, and the expansion cache live. Default: a MemoryBackend. */
  backend?: ChannelBackend;
  /** The SSE `retry:` value in ms: the client's reconnect backoff base (streaming §2.5). Default 1000. */
  retry?: number;
  /** `recoveryWindow` in the hello, in ms (streaming §2.5). Default 3000 (then omitted from the hello). */
  recoveryWindow?: number;
  /** A `: ping` comment is sent on connections idle this long, in ms. Default 20,000. */
  pingInterval?: number;
  /**
   * A connection whose client has this many bytes unread is closed; it reconnects and replays. Several batches queued
   * behind the connection's initial messages (a slow `authorize`, a long replay) count too, as published. Default 1 MiB.
   */
  maxBufferedBytes?: number;
  /** Small-window gzip on connections whose client accepts gzip (streaming §2.6). Default: the app's `compress`. */
  compress?: boolean;
  /** Called after each published batch is delivered on this instance, for metrics (`viewdat_channel_renders_per_publish`). Exceptions are logged. */
  onDelivered?: (info: DeliveryInfo) => void;

  // ── Limits ──
  /**
   * Channels one connection may hold: each channel of the connect list past it is reported, in request order,
   * as `too_many_channels`. Default 100.
   */
  maxChannelsPerConnection?: number;
  /** Open connections per user identity on this instance; a new one gets `429 too_many_connections`. Anonymous connections aren't counted. Default 10. */
  maxConnectionsPerUser?: number;
  /** Open connections on this instance; a new one gets `503 overloaded` with `Retry-After: 5`. Default 10,000. */
  maxConnections?: number;
  /**
   * Published batches rendering at once on this instance; later renders wait their turn, in order, which doesn't count
   * toward the 10 s a section may take. Default 100.
   */
  maxConcurrentRenders?: number;
  /** Most batches replayed per channel on a reconnect; a client that missed more gets the baseline and recovers. Default 1,000. */
  maxReplay?: number;
  /**
   * A connection is closed after this many ms, times a random factor in
   * [0.9, 1), so a revoked session stops streaming; the client reconnects with
   * `Last-Event-ID`, which re-runs `auth` and `authorize`. Default 1 h; 0 or
   * Infinity turns it off.
   */
  maxConnectionAge?: number;
}

/** What `onDelivered` gets for each published batch delivered on this instance. */
export interface DeliveryInfo {
  channel: string;
  seq: number;
  /** Variants rendered on this instance for this batch (shared-cache hits aren't renders). */
  renders: number;
  /** Distinct variants among this instance's subscribers. */
  variants: number;
  /** Connections the batch was written to. */
  subscribers: number;
  /** From receiving the batch to the last write, in ms. */
  ms: number;
}

/** Counters of this instance's stream tier (docs/guide/performance.md, Measuring). Monotonic except `connections` and `channels`. */
export interface StreamMetrics {
  /** Open stream connections. */
  connections: number;
  /** Channels with at least one local subscriber. */
  channels: number;
  /** Stream connections opened. */
  connects: number;
  /** Connections opened with a `Last-Event-ID` (reconnects). */
  reconnects: number;
  /** Channels in a `Last-Event-ID` answered from the replay buffer. */
  replayHits: number;
  /** Channels in a `Last-Event-ID` answered with a baseline (the buffer no longer had every batch). */
  replayMisses: number;
  /** Published batches delivered to local subscribers. */
  deliveries: number;
  /** Channel expansions rendered here (each `(channel, seq, variant)` at most once per cache lifetime). */
  renders: number;
  /** Renders per delivered batch: count, sum, and max (`viewdat_channel_renders_per_publish`). */
  rendersPerPublish: { count: number; sum: number; max: number };
  /** Connections closed at `maxBufferedBytes`: their client stopped reading, or too much was queued behind their initial messages. */
  slowClosed: number;
  /** Connections closed at `maxConnectionAge`. */
  ageClosed: number;
  /** Connections refused by a limit or shutdown (`429`/`503`). */
  refused: number;
  /** Gzip connections currently holding compression history (idle ones forget it; streaming §2.6). */
  histories: number;
}

// ── Connections ─────────────────────────────────────────────────────────────

/** Per-channel subscription state on a connection. */
interface Sub {
  /** Highest seq sent (or announced) for this channel on this connection. */
  baseline: number;
  /** Batches that arrived before the channel's initial message was written; null once live. */
  queue: { batch: PublishedBatch; bytes: number }[] | null;
}

/** How long a read of shared widenings is trusted. */
const WIDEN_REFRESH_MS = 5000;

let connectionSeq = 0;
const utf8 = new TextEncoder();

/**
 * What a rendered batch may be keyed by: the dimensions, and `guest`, which tells connections without a user apart. It is
 * for renders a remote section's platform forbids sharing (sections §8.1), stays in this process, and is never declared.
 */
export type VariantKey = Dimension | "guest";
const VARIANT_KEYS: readonly VariantKey[] = [...ALL_DIMENSIONS, "guest"];

/** One open stream. `context` is whatever the host needs to expand batches for it. */
export class Connection<C = unknown> {
  /** For logs only: the protocol has no connection ids. */
  readonly id = ++connectionSeq;
  readonly subs = new Map<string, Sub>();
  /** What the queues of `subs` hold together. */
  readonly queued = { batches: 0, bytes: 0 };
  closed = false;
  lastWrite = Date.now();
  /** Variant key per dimension set. */
  private readonly keys = new Map<string, string>();
  onClose: () => void = () => {};
  ageTimer: ReturnType<typeof setTimeout> | undefined;
  /** Runs app code in the async context the connection opened in, whoever's publish or backend callback it is for. */
  readonly run = AsyncLocalStorage.snapshot();

  constructor(
    /** The user's identity key (per-user connection cap). */
    readonly user: string,
    readonly context: C,
    /** The connection's value per variant dimension. */
    private readonly parts: Record<Dimension, string>,
    readonly writer: StreamWriter,
  ) {}

  /** Bytes that wait for the client. A single queued batch isn't counted: one large message alone isn't a slow client. */
  get waiting(): number {
    return this.writer.backlog + (this.queued.batches > 1 ? this.queued.bytes : 0);
  }

  private part(d: VariantKey): string {
    if (d !== "guest") return this.parts[d];
    return this.user ? "" : String(this.id);
  }

  /** This connection's value for each dimension of `dims`. */
  variant(dims: readonly VariantKey[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const d of dims) out[d] = this.part(d);
    return out;
  }

  /** This connection's variant for a log line. */
  variantLabel(dims: readonly VariantKey[]): string {
    return dims.map((d) => `${d}=${quoted(this.part(d))}`).join("&");
  }

  /** The key of this connection's variant for a batch varying on `dims`. */
  variantKey(dims: string, list: readonly VariantKey[]): string {
    let k = this.keys.get(dims);
    if (k === undefined) {
      // Values are quoted: header values may contain `&` or `=`.
      k = list.map((d) => `${d}=${JSON.stringify(this.part(d))}`).join("&");
      this.keys.set(dims, k);
    }
    return k;
  }
}

/** What the stream hub needs from the app. */
export interface HubHost<C> {
  backend: ChannelBackend;
  logger: Logger;
  dev: boolean;
  sections: ReadonlyMap<string, SectionDef>;
  /**
   * Expands and encodes a source batch for a connection's context (production rules, streaming §2.2.2). Also returns the
   * `varies` of every section it expanded, nested ones included (failed ones: everything).
   */
  render(conn: Connection<C>, ops: SourceOp[], label: string): Promise<{ ops: Op[]; varies: ReadonlySet<VariantKey> }>;
  /** Whether the connection's user may subscribe to the channel. */
  authorize(conn: Connection<C>, channel: string): Promise<boolean>;
}

/** A parsed batch and the context dimensions its expansion depends on. */
interface Plan {
  batch: PublishedBatch;
  ops: SourceOp[];
  dims: readonly VariantKey[];
  sig: string;
  renders: number;
  /** The section names referenced directly in the batch, sorted, and as a key. */
  sections: string[];
  namesKey: string;
}

interface Member<C> {
  conn: Connection<C>;
  sub: Sub;
}

interface ChannelState<C> {
  subs: Set<Connection<C>>;
  ready: Promise<void>;
  unlisten?: () => void;
  closed: boolean;
  /** Writes of successive batches, in seq order. */
  chain: Promise<void>;
  /**
   * The last initial message written (`ops: []` at the current seq): one object for every
   * connection that subscribes at that seq, so its compressed segment is shared too (streaming §2.6).
   */
  initial?: { seq: number; age: number | undefined; msg: Uint8Array };
}

/**
 * The stream tier of one app instance: open connections, their channel
 * subscriptions, and fan-out of published batches, rendered once per
 * `(channel, seq, variant)` and written as the same bytes to every
 * subscriber of that variant.
 */
export class StreamHub<C> {
  private readonly conns = new Set<Connection<C>>();
  private readonly channels = new Map<string, ChannelState<C>>();
  private readonly plans = new WeakMap<PublishedBatch, Plan>();
  private readonly inflight = new Map<string, Promise<{ msg: Uint8Array } | { widen: readonly VariantKey[] }>>();
  /** Dimensions learned per set of directly referenced section names (see `learn`). */
  private readonly learned = new Map<string, Set<VariantKey>>();
  private readonly warnedWidening = new Set<string>();
  /** When each sections key's shared widenings are next read from the backend. */
  private readonly widenAt = new Map<string, number>();
  private pinger: ReturnType<typeof setInterval> | undefined;
  /** Open connections per user identity (anonymous ones aren't counted). */
  private readonly perUser = new Map<string, number>();
  /** Set by `closeAll`: new connections get `503 shutting_down`. */
  private closing = false;
  /** What every connection starts with (streaming §2.2). One bytes object, so its compressed segment is shared too (§2.6). */
  private readonly hello: Uint8Array;
  private readonly pingInterval: number;
  private readonly maxBuffered: number;
  private readonly maxChannels: number;
  private readonly maxPerUser: number;
  private readonly maxConnections: number;
  private readonly maxReplay: number;
  private readonly maxAge: number;
  /** Runs a render when there is room. Only the render: waiting on the cache in there would have renders wait for each other. */
  private readonly renderSlot: ReturnType<typeof limiter>;
  private readonly counters: Omit<StreamMetrics, "connections" | "channels" | "histories"> = {
    connects: 0,
    reconnects: 0,
    replayHits: 0,
    replayMisses: 0,
    deliveries: 0,
    renders: 0,
    rendersPerPublish: { count: 0, sum: 0, max: 0 },
    slowClosed: 0,
    ageClosed: 0,
    refused: 0,
  };

  constructor(
    private readonly host: HubHost<C>,
    private readonly opts: StreamOptions,
  ) {
    this.hello = helloFrame(opts.retry ?? 1000, opts.recoveryWindow ?? DEFAULT_RECOVERY_WINDOW);
    this.pingInterval = opts.pingInterval ?? 20_000;
    this.maxBuffered = opts.maxBufferedBytes ?? 1024 * 1024;
    this.maxChannels = opts.maxChannelsPerConnection ?? 100;
    this.maxPerUser = opts.maxConnectionsPerUser ?? 10;
    this.maxConnections = opts.maxConnections ?? 10_000;
    this.maxReplay = opts.maxReplay ?? 1000;
    this.maxAge = opts.maxConnectionAge ?? 60 * 60 * 1000;
    this.renderSlot = limiter(Math.max(1, opts.maxConcurrentRenders ?? 100));
  }

  /**
   * Throws the response for a connection a limit refuses:
   * `503 shutting_down`, `503 overloaded`, or `429 too_many_connections`.
   */
  admit(user: string): void {
    const refuse = (code: string, status: number, message: string, retryAfter?: number) => {
      this.counters.refused++;
      return new ViewdatError(code, { status, message, ...(retryAfter !== undefined ? { headers: { "Retry-After": String(retryAfter) } } : {}) });
    };
    if (this.closing) throw refuse("shutting_down", 503, "the server is shutting down", 1);
    if (this.conns.size >= this.maxConnections) throw refuse("overloaded", 503, "too many stream connections on this server", 5);
    if (user !== "" && (this.perUser.get(user) ?? 0) >= this.maxPerUser) {
      throw refuse("too_many_connections", 429, `at most ${this.maxPerUser} stream connections per user`);
    }
  }

  metrics(): StreamMetrics {
    const c = this.counters;
    let histories = 0;
    for (const conn of this.conns) if (conn.writer.compressing) histories++;
    return { connections: this.conns.size, channels: this.channels.size, ...c, rendersPerPublish: { ...c.rendersPerPublish }, histories };
  }

  // ── Connecting ────────────────────────────────────────────────────────────

  /**
   * Opens an SSE connection: writes `retry:` and the hello, then each requested
   * channel's initial message in request order (streaming §2.2, §2.3).
   */
  open(o: {
    user: string;
    context: C;
    parts: Record<Dimension, string>;
    channels: string[];
    lastEventId: Map<string, number>;
    gzip: boolean;
    signal?: AbortSignal | undefined;
  }): { body: ReadableStream<Uint8Array>; compressed: boolean } {
    this.admit(o.user);
    let conn!: Connection<C>;
    const writer = new StreamWriter(o.gzip ? "sse-gzip" : undefined, () => this.close(conn));
    conn = new Connection(o.user, o.context, o.parts, writer);
    this.register(conn, () => {
      if (o.signal) {
        const onAbort = () => this.close(conn);
        if (o.signal.aborted) queueMicrotask(onAbort);
        else {
          o.signal.addEventListener("abort", onAbort, { once: true });
          conn.onClose = () => o.signal!.removeEventListener("abort", onAbort);
        }
      }
      writer.write(this.hello);
      if (o.lastEventId.size) this.counters.reconnects++;
      void this.initial(conn, o.channels, o.lastEventId).catch((e) => {
        this.host.logger.error(`stream ${conn.id}: the initial messages failed; closing`, e);
        this.close(conn);
      });
    });
    return { body: writer.stream, compressed: writer.compressed };
  }

  private register(conn: Connection<C>, start: () => void) {
    this.conns.add(conn);
    try {
      if (conn.user !== "") this.perUser.set(conn.user, (this.perUser.get(conn.user) ?? 0) + 1);
      if (this.maxAge > 0 && Number.isFinite(this.maxAge)) {
        conn.ageTimer = setTimeout(
          () => {
            this.counters.ageClosed++;
            this.close(conn);
          },
          timerMs(this.maxAge * (0.9 + 0.1 * Math.random())),
        );
        (conn.ageTimer as { unref?: () => void }).unref?.();
      }
      this.counters.connects++;
      this.startPinger();
      start();
    } catch (e) {
      this.close(conn); // release the slot, the timers, and the per-user count
      throw e;
    }
  }

  private async initial(conn: Connection<C>, channels: string[], last: Map<string, number>) {
    type Init = { ch: string; error: string } | { ch: string; sub: Sub; seq: number; age?: number; replay?: PublishedBatch[] };
    const run = limiter(AUTHORIZE_CONCURRENCY);
    const inits = await Promise.all(
      channels.map(async (ch, i): Promise<Init> => {
        if (i >= this.maxChannels) return { ch, error: "too_many_channels" };
        const ok = await run(() => this.allowed(conn, ch));
        if (!ok || conn.closed) return { ch, error: "forbidden" };
        const sub = this.attach(conn, ch);
        await this.channels.get(ch)?.ready;
        const after = last.get(ch);
        if (after !== undefined) {
          const batches = await this.host.backend.replay(ch, after, this.maxReplay);
          if (batches && batches.length <= this.maxReplay) {
            this.counters.replayHits++;
            return { ch, sub, seq: after, replay: batches };
          }
          this.counters.replayMisses++;
        }
        // The age is read after the seq: a batch published in between makes the channel look fresher, never older.
        const seq = await this.host.backend.seq(ch);
        const age = after === undefined ? baselineAge(await this.host.backend.age(ch)) : undefined;
        return { ch, sub, seq, ...(age !== undefined ? { age } : {}) };
      }),
    );
    const replayed = { bytes: 0 };
    for (const init of inits) {
      if (conn.closed) return;
      if ("error" in init) {
        this.write(conn, sseFrame(JSON.stringify({ channel: init.ch, error: { code: init.error } })));
        continue;
      }
      if (init.replay) {
        const through = init.replay.at(-1)?.seq ?? init.seq;
        const msgs = await this.replayMessages(conn, init.replay, replayed);
        if (conn.closed) return;
        if (msgs) for (const msg of msgs) this.write(conn, msg);
        else this.write(conn, sseFrame(JSON.stringify({ channel: init.ch, seq: through, ops: [] })));
        init.sub.baseline = through;
      } else {
        const state = this.channels.get(init.ch);
        let initial = state?.initial;
        if (!initial || initial.seq !== init.seq || initial.age !== init.age) {
          initial = { seq: init.seq, age: init.age, msg: sseFrame(JSON.stringify({ channel: init.ch, seq: init.seq, ops: [], age: init.age })) };
          if (state) state.initial = initial;
        }
        this.write(conn, initial.msg);
        init.sub.baseline = init.seq;
      }
    }
    // Live batches that arrived meanwhile, after every initial message.
    for (const init of inits) if (!("error" in init)) await this.drain(conn, init.ch, init.sub);
  }

  /**
   * The messages of a replay, rendered a few at a time, so that one reconnect doesn't start a render for every batch it
   * missed, and none once it has closed. Null when the replay would pass the buffer limit, and be cut off again after
   * every reconnect: the client gets a gap instead. `sent` counts across the connection's channels.
   */
  private async replayMessages(conn: Connection<C>, batches: readonly PublishedBatch[], sent: { bytes: number }): Promise<Uint8Array[] | null> {
    const out: Uint8Array[] = [];
    for (let i = 0; i < batches.length && !conn.closed; i += REPLAY_CONCURRENCY) {
      if (batches.length > 1 && sent.bytes > this.maxBuffered / 2) return null;
      for (const msg of await Promise.all(batches.slice(i, i + REPLAY_CONCURRENCY).map((b) => this.messageFor(conn, b)))) {
        sent.bytes += msg.length;
        out.push(msg);
      }
    }
    return batches.length > 1 && sent.bytes > this.maxBuffered / 2 ? null : out;
  }

  private async allowed(conn: Connection<C>, ch: string): Promise<boolean> {
    if (conn.closed || !validChannel(ch)) return false;
    try {
      return await within(this.host.authorize(conn, ch), AUTHORIZE_MS, () => new Error(`took longer than ${AUTHORIZE_MS / 1000} s`));
    } catch (e) {
      this.host.logger.error(`channel ${quoted(ch)}: authorization failed; treated as forbidden`, e);
      return false;
    }
  }

  private attach(conn: Connection<C>, ch: string): Sub {
    const sub: Sub = { baseline: 0, queue: [] };
    conn.subs.set(ch, sub);
    let st = this.channels.get(ch);
    if (!st) {
      const s: ChannelState<C> = { subs: new Set(), ready: Promise.resolve(), closed: false, chain: Promise.resolve() };
      s.ready = this.listen(s, ch);
      this.channels.set(ch, (st = s));
    }
    st.subs.add(conn);
    return sub;
  }

  /** Starts the backend listener, retrying while the channel has subscribers: a brief outage must not leave it mute. */
  private async listen(s: ChannelState<C>, ch: string): Promise<void> {
    for (let delay = 50; !s.closed; delay = Math.min(delay * 2, 5000)) {
      try {
        const un = await this.host.backend.listen(ch, (b) => this.deliver(s, b));
        if (s.closed) un();
        else s.unlisten = un;
        return;
      } catch (e) {
        this.host.logger.error(`channel ${quoted(ch)}: the backend failed to listen; retrying`, e);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  private detach(conn: Connection<C>, ch: string) {
    conn.subs.delete(ch);
    const st = this.channels.get(ch);
    if (!st) return;
    st.subs.delete(conn);
    if (st.subs.size === 0) {
      st.closed = true;
      this.channels.delete(ch);
      try {
        st.unlisten?.();
      } catch (e) {
        this.host.logger.error(`channel ${quoted(ch)}: the backend failed to stop listening`, e);
      }
    }
  }

  /** Writes the batches queued while the channel's initial message was pending, then goes live. */
  private async drain(conn: Connection<C>, ch: string, sub: Sub) {
    while (sub.queue?.length) {
      const { batch: b, bytes } = sub.queue.shift()!;
      conn.queued.batches--;
      conn.queued.bytes -= bytes;
      if (b.seq <= sub.baseline) continue;
      const msg = await this.messageFor(conn, b);
      if (conn.closed || conn.subs.get(ch) !== sub) return;
      if (b.seq > sub.baseline) {
        this.write(conn, msg);
        sub.baseline = b.seq;
      }
    }
    sub.queue = null;
  }

  // ── Fan-out ───────────────────────────────────────────────────────────────

  private deliver(st: ChannelState<C>, batch: PublishedBatch) {
    try {
      this.fanOut(st, batch);
    } catch (e) {
      this.host.logger.error(`channel ${quoted(String(batch?.channel))} seq ${batch?.seq}: delivery failed`, e);
    }
  }

  private fanOut(st: ChannelState<C>, batch: PublishedBatch) {
    if (st.closed) return;
    const started = performance.now();
    let plan: Plan | undefined;
    let bytes: number | undefined;
    const groups = new Map<string, Member<C>[]>();
    for (const conn of st.subs) {
      const sub = conn.subs.get(batch.channel);
      if (!sub) continue;
      if (sub.queue) {
        bytes ??= utf8.encode(batch.ops).byteLength;
        sub.queue.push({ batch, bytes });
        conn.queued.batches++;
        conn.queued.bytes += bytes;
        if (conn.waiting > this.maxBuffered) this.closeSlow(conn);
        continue;
      }
      plan ??= this.plan(batch);
      const key = conn.variantKey(plan.sig, plan.dims);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = []));
      g.push({ conn, sub });
    }
    if (!plan) return;
    const p = plan;
    // Render every variant now (splitting groups whose output turns out to vary more); write in seq order per channel.
    const assigned = Promise.all([...groups.values()].map((g) => this.assign(p, g, p.dims))).then((l) => l.flat());
    assigned.catch(() => {}); // handled in the chain link below
    // Each link catches its own failure, so one bad batch never stops later ones on the channel.
    st.chain = st.chain
      .then(async () => {
        let written = 0;
        const parts = await assigned;
        for (const { msg, members } of parts) {
          for (const { conn, sub } of members) {
            if (conn.closed || batch.seq <= sub.baseline || conn.subs.get(batch.channel) !== sub) continue;
            sub.baseline = batch.seq;
            this.write(conn, msg);
            written++;
          }
        }
        this.delivered(p, parts.length, written, performance.now() - started);
      })
      .catch((e) => this.host.logger.error(`channel ${quoted(batch.channel)} seq ${batch.seq}: delivery failed; later batches continue`, e));
  }

  /**
   * The message for each subset of `members` that may share one. The group was
   * keyed by `dims`; if its render expanded sections varying on more, the
   * result isn't shared: the group is split by the wider key and each part
   * gets its own render (the rendering connection's part reuses the result).
   */
  private async assign(plan: Plan, members: Member<C>[], dims: readonly VariantKey[]): Promise<{ msg: Uint8Array; members: Member<C>[] }[]> {
    const r = await this.resolve(plan, members[0]!.conn, dims);
    if (r.dims.length === dims.length) return [{ msg: r.msg, members }];
    const sig = r.dims.join(",");
    const split = new Map<string, Member<C>[]>();
    for (const m of members) {
      const k = m.conn.variantKey(sig, r.dims);
      let g = split.get(k);
      if (!g) split.set(k, (g = []));
      g.push(m);
    }
    return (await Promise.all([...split.values()].map((g) => this.assign(plan, g, r.dims)))).flat();
  }

  private delivered(plan: Plan, variants: number, written: number, ms: number) {
    const c = this.counters;
    c.deliveries++;
    const r = c.rendersPerPublish;
    r.count++;
    r.sum += plan.renders;
    if (plan.renders > r.max) r.max = plan.renders;
    const { channel, seq } = plan.batch;
    if (this.host.dev && plan.renders > RENDER_WARNING) {
      this.host.logger.warn(
        `channel ${quoted(channel)} seq ${seq} rendered ${plan.renders} variants (more than ${RENDER_WARNING}): declare \`varies\` on its sections precisely (sections §2.1)`,
      );
    }
    try {
      this.opts.onDelivered?.({ channel, seq, renders: plan.renders, variants, subscribers: written, ms });
    } catch (e) {
      this.host.logger.error(`onDelivered threw (channel ${quoted(channel)} seq ${seq})`, e);
    }
  }

  private plan(batch: PublishedBatch): Plan {
    let p = this.plans.get(batch);
    if (p) return p;
    let ops: SourceOp[] = [];
    try {
      const parsed: unknown = JSON.parse(batch.ops);
      if (!Array.isArray(parsed)) throw new Error("not an array");
      ops = parsed as SourceOp[];
    } catch (e) {
      // The seq is still sent, so clients' ordering stays intact (streaming §2.2.2).
      this.host.logger.error(`channel ${quoted(batch.channel)} seq ${batch.seq}: the batch isn't a JSON array of ops; sending it empty`, e);
    }
    const dims = new Set<VariantKey>(["catalog"]);
    const names = new Set<string>();
    const visit = (s: Source | undefined) => {
      if (!s || typeof s !== "object") return;
      if (isSectionRef(s)) {
        const def = this.host.sections.get(s.section);
        names.add(s.section);
        // An unregistered section counts as varying on everything, like any failing one.
        for (const v of def?.varies ?? ALL_DIMENSIONS) dims.add(v);
        return;
      }
      const n = s as SourceNode;
      n.children?.forEach(visit);
      for (const k in n.slots) n.slots[k]!.forEach(visit);
      visit(n.fallback);
    };
    for (const o of ops) {
      if (o?.op === "replace" || o?.op === "root") visit(o.node ?? undefined);
      else if (o?.op === "insert") o.nodes?.forEach(visit);
    }
    const sections = [...names].sort();
    const namesKey = JSON.stringify(sections);
    // What earlier publishes of these sections were found to vary on, beyond their declarations.
    for (const v of this.learnedFor(namesKey)) dims.add(v);
    const list = VARIANT_KEYS.filter((v) => dims.has(v));
    p = { batch, ops, dims: list, sig: list.join(","), renders: 0, sections, namesKey };
    this.plans.set(batch, p);
    return p;
  }

  /** The message of a batch for one connection's variant (replay and queued batches). */
  private async messageFor(conn: Connection<C>, batch: PublishedBatch): Promise<Uint8Array> {
    const plan = this.plan(batch);
    return (await this.resolve(plan, conn, plan.dims)).msg;
  }

  /**
   * The message for `conn`'s variant, keyed by `dims` (widened as needed until
   * the render varies on nothing more). Each `(channel, seq, variant)` renders
   * once: shared through the backend's cache, concurrent requests collapsed.
   */
  private async resolve(plan: Plan, conn: Connection<C>, dims: readonly VariantKey[]): Promise<{ msg: Uint8Array; dims: readonly VariantKey[] }> {
    for (;;) {
      const r = await this.lookup(plan, conn, dims);
      if ("msg" in r) return { msg: r.msg, dims };
      dims = r.widen;
    }
  }

  private lookup(plan: Plan, conn: Connection<C>, dims: readonly VariantKey[]): Promise<{ msg: Uint8Array } | { widen: readonly VariantKey[] }> {
    const { channel, seq } = plan.batch;
    const cacheKey = this.cacheKey(plan, conn, dims);
    let p = this.inflight.get(cacheKey);
    if (p) return p;
    p = this.host.backend
      .expansion(cacheKey, () => this.render(plan, conn, dims), { personal: dims.includes("user") })
      .then((v) => {
        if (typeof v !== "string" || !(v.startsWith("M") || v.startsWith("W")))
          throw new TypeError(`the backend's expansion cache returned ${typeof v === "string" ? JSON.stringify(v.slice(0, 40)) : typeof v}`);
        return v;
      })
      .catch((e) => {
        // The seq is still sent, so clients' ordering stays intact.
        this.host.logger.error(`channel ${quoted(channel)} seq ${seq}: the expansion cache failed; sending an empty batch`, e);
        return `M${JSON.stringify({ channel, seq, ops: [] })}`;
      })
      .then((v) => (v.startsWith("W") ? { widen: v.slice(1).split(",") as VariantKey[] } : { msg: sseFrame(v.slice(1)) }));
    this.inflight.set(cacheKey, p);
    void p.finally(() => this.inflight.delete(cacheKey));
    return p;
  }

  /** The shared cache key (streaming A.5): the compact JCS text of `[channel, seq, variant]`, the variant being an object of dimension to value. */
  private cacheKey(plan: Plan, conn: Connection<C>, dims: readonly VariantKey[]): string {
    return jcs([plan.batch.channel, plan.batch.seq, conn.variant(dims)]);
  }

  /**
   * Renders one variant. Cached values are `M<message JSON>`, or `W<dims>` when
   * the render expanded sections varying on more than `dims`: then the message
   * is stored under the wider key instead, and readers of this key follow it.
   */
  private async render(plan: Plan, conn: Connection<C>, dims: readonly VariantKey[]): Promise<string> {
    const { channel, seq } = plan.batch;
    plan.renders++;
    this.counters.renders++;
    const label = `channel ${quoted(channel)} seq ${seq} variant {${conn.variantLabel(dims)}}`;
    let ops: Op[] = [];
    let varies: ReadonlySet<VariantKey> = new Set();
    try {
      // Not in the publisher's context: its AsyncLocalStorage values (a user, a tenant) aren't this subscriber's.
      ({ ops, varies } = await this.renderSlot(() => conn.run(() => this.host.render(conn, plan.ops, label))));
    } catch (e) {
      this.host.logger.error(`${label}: expansion failed; sending an empty batch`, e);
    }
    const msg = `M${JSON.stringify({ channel, seq, ops })}`;
    const wide = VARIANT_KEYS.filter((v) => dims.includes(v) || varies.has(v));
    if (wide.length === dims.length) return msg;
    this.learn(plan, wide, varies);
    // A key without the user is shared, and `guest` isn't: it points at the user's key, whose render finds the guest's.
    if (varies.has("guest") && !dims.includes("user"))
      return `W${wide
        .filter((v) => v !== "guest")
        .sort()
        .join(",")}`;
    await this.host.backend.expansion(this.cacheKey(plan, conn, wide), async () => msg, { personal: wide.includes("user") });
    // Alphabetical, as every SDK writes it (streaming A.5).
    return `W${[...wide].sort().join(",")}`;
  }

  /**
   * What is known about `namesKey`: this instance's own findings, plus the backend's shared ones (streaming A.6),
   * read in the background at most every few seconds, so the first publish after a start may be keyed narrower
   * (the render then finds its way to the wider key, as always).
   */
  private learnedFor(namesKey: string): ReadonlySet<VariantKey> {
    let known = this.learned.get(namesKey);
    if (!known) this.learned.set(namesKey, (known = new Set()));
    const backend = this.host.backend;
    const now = Date.now();
    if (backend.widenings && now >= (this.widenAt.get(namesKey) ?? 0)) {
      this.widenAt.set(namesKey, now + WIDEN_REFRESH_MS);
      const into = known;
      backend.widenings(namesKey).then(
        (dims) => {
          for (const d of dims) if (ALL_DIMENSIONS.includes(d as Dimension)) into.add(d as Dimension);
        },
        (e) => this.host.logger.warn(`the backend's learned widenings couldn't be read: ${(e as Error)?.message ?? e}`),
      );
    }
    return known;
  }

  /** Remembers that these sections vary on `wide`, so later publishes are keyed right up front. */
  private learn(plan: Plan, wide: readonly VariantKey[], varies: ReadonlySet<VariantKey>) {
    const known = this.learned.get(plan.namesKey) ?? new Set<VariantKey>();
    for (const v of wide) known.add(v);
    this.learned.set(plan.namesKey, known);
    this.host.backend
      .widen?.(
        plan.namesKey,
        wide.filter((v) => v !== "guest"),
      )
      .catch((e) => this.host.logger.warn(`the backend couldn't record learned widenings: ${(e as Error)?.message ?? e}`));
    if (!this.host.dev) return;
    for (const name of plan.sections) {
      if (this.warnedWidening.has(name)) continue;
      const declared = this.host.sections.get(name)?.varies ?? ALL_DIMENSIONS;
      const extra = [...varies].filter((v) => v !== "guest" && !declared.includes(v));
      if (!extra.length) continue;
      this.warnedWidening.add(name);
      this.host.logger.warn(
        `section "${name}" declares varies ${JSON.stringify(declared)}, but its output on channel ${quoted(plan.batch.channel)} also varies on ${JSON.stringify(extra)} (nested sections): each variant is now rendered separately; declare the full \`varies\` (sections §2)`,
      );
    }
  }

  // ── Writing and lifecycle ─────────────────────────────────────────────────

  /** Writes a message, or a heartbeat when `msg` is null. */
  private write(conn: Connection<C>, msg: Uint8Array | null) {
    if (conn.closed) return;
    // Checked before writing: one large message alone isn't a slow client.
    if (conn.waiting > this.maxBuffered) return this.closeSlow(conn);
    if (msg) conn.writer.write(msg);
    else conn.writer.writeLight(PING);
    conn.lastWrite = Date.now();
  }

  /** Drops what waits for the client and closes at once, freeing the socket; the client reconnects and replays. */
  private closeSlow(conn: Connection<C>) {
    this.counters.slowClosed++;
    const { batches } = conn.queued;
    const why = batches > 1 ? `${batches} batches are queued behind its initial messages` : "the client stopped reading";
    this.host.logger.warn(`stream ${conn.id}: ${why} (${conn.waiting} bytes); closing`);
    this.close(conn, true);
  }

  /** Closes a connection and releases its subscriptions. `abort` drops unsent bytes and fails the body (slow clients). */
  private close(conn: Connection<C>, abort = false) {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.ageTimer !== undefined) clearTimeout(conn.ageTimer);
    for (const ch of [...conn.subs.keys()]) this.detach(conn, ch);
    try {
      conn.onClose();
    } catch (e) {
      this.host.logger.error(`stream ${conn.id}: cleanup failed`, e);
    }
    if (abort) conn.writer.abort();
    else {
      conn.writer.close();
      (setTimeout(() => conn.writer.expire(), CLOSE_GRACE_MS) as { unref?: () => void }).unref?.();
    }
    this.conns.delete(conn);
    if (conn.user !== "") {
      const n = (this.perUser.get(conn.user) ?? 1) - 1;
      if (n > 0) this.perUser.set(conn.user, n);
      else this.perUser.delete(conn.user);
    }
    if (this.conns.size === 0) this.stopPinger();
  }

  /**
   * Closes every connection (graceful shutdown; clients reconnect elsewhere
   * and replay). From then on new connections get `503 shutting_down`.
   */
  closeAll() {
    this.closing = true;
    for (const c of [...this.conns]) this.close(c);
  }

  private startPinger() {
    if (this.pinger || !(this.pingInterval > 0)) return;
    // One timer for all connections. A connection idle for most of an interval is pinged, and its
    // compressor (if any) is released first, so idle connections hold no deflate state.
    this.pinger = setInterval(() => {
      const due = Date.now() - this.pingInterval * 0.75;
      for (const c of this.conns) {
        if (c.lastWrite > due) continue;
        c.writer.release();
        this.write(c, null);
      }
    }, timerMs(this.pingInterval));
    (this.pinger as { unref?: () => void }).unref?.();
  }

  private stopPinger() {
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = undefined;
  }
}
