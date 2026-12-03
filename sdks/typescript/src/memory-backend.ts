/**
 * The channel backend (streaming §2.1.1, §2.3): the only state the
 * stream tier shares. Everything that crosses it is a string or plain JSON, so
 * a Redis or Postgres implementation can carry it unchanged:
 *
 * | Method        | Redis sketch                                               |
 * |---------------|------------------------------------------------------------|
 * | `publish`     | `INCR seq:{ch}`, `XADD replay:{ch}`, `PUBLISH ch:{ch}`      |
 * | `seq`         | `GET seq:{ch}`                                              |
 * | `replay`      | `XRANGE replay:{ch} (after +`                               |
 * | `listen`      | `SUBSCRIBE ch:{ch}` (one per channel per instance)          |
 * | `expansion`   | `GET exp:{key}`, else `SET lock NX PX`, compute, `SET`      |
 */

import { consoleLogger, type Logger } from "./errors.js";

/** A published source batch as the backend stores and delivers it. */
export interface PublishedBatch {
  channel: string;
  /** Assigned by the backend: strictly increasing per channel (1 for a new channel's first batch, then +1); it may jump, and a jump is a gap. */
  seq: number;
  /** The source ops, as a JSON array (they may contain section references). */
  ops: string;
}

export interface ChannelBackend {
  /**
   * Assigns the channel's next seq, appends the batch to the channel's replay
   * buffer, and delivers it to every instance listening to the channel, in seq
   * order. Resolves with the seq.
   */
  publish(channel: string, ops: string): Promise<number>;
  /** The channel's current seq: 0 if it was never published to (a channel whose seq was forgotten may restart higher). */
  seq(channel: string): Promise<number>;
  /**
   * The ms since the channel's last publish, or null when that is unknown or past the replay buffer's 2 minutes.
   * A subscriber compares it with the age of its document, to know whether it missed a batch (streaming §2.2.1).
   */
  age(channel: string): Promise<number | null>;
  /**
   * The batches after `after`, oldest first, when the replay buffer still
   * holds every one of them (an empty list when `after` is current). Null when
   * some were dropped, or `after` is ahead of the channel. Backends may also
   * return null when more than `limit` batches were missed (the caller checks too).
   */
  replay(channel: string, after: number, limit?: number): Promise<PublishedBatch[] | null>;
  /**
   * Starts delivering the channel's batches to this instance. The app calls it
   * once per channel while at least one local connection is subscribed, and
   * calls the returned function when the last one leaves. Batches published
   * after it resolves must be delivered.
   */
  listen(channel: string, deliver: (batch: PublishedBatch) => void): Promise<() => void>;
  /**
   * The shared expansion cache, keyed by `(channel, seq, variant)`: the cached
   * value, or `compute()` run once tier-wide while concurrent callers wait for
   * it (single-flight). Values are encoded channel messages. The key is the compact
   * JCS text of `[channel, seq, variant]` (streaming A.5). `personal` marks a variant
   * that includes `user`: a shared backend renders it locally and doesn't store it.
   */
  expansion(key: string, compute: () => Promise<string>, opts?: { personal?: boolean }): Promise<string>;
  /**
   * Optional, shared across instances (streaming A.6): the dimensions earlier publishes of these sections were
   * found to vary on beyond their declarations. `sectionsKey` is the compact JCS array of the section names.
   */
  widenings?(sectionsKey: string): Promise<string[]>;
  /** Optional: records that publishes of these sections vary on `dims` (streaming A.6). */
  widen?(sectionsKey: string, dims: readonly string[]): Promise<void>;
  /**
   * Optional: the app passes its logger here when the backend is given to `createApp`, so the backend logs where the
   * app does. A backend that was given a logger of its own keeps it.
   */
  useLogger?(logger: Logger): void;
  /** Optional: releases timers and connections. */
  close?(): void | Promise<void>;
}

export interface MemoryBackendOptions {
  /**
   * Replay buffer per channel. A batch is kept while it is among the last
   * `batches` or younger than `ms`, whichever keeps more (streaming §2.3), and
   * never beyond `max`. The sweep frees every batch older than `ms` from
   * channels nobody listens to. Defaults: 1,000 batches, 2 minutes, 100,000.
   */
  replay?: { batches?: number; ms?: number; max?: number };
  /** Expansion cache: entries live `ttl` ms, at most `max` of them. Defaults: 30 s, 10,000. */
  cache?: { ttl?: number; max?: number };
  /**
   * Retention of channels nobody listens to: every `sweepInterval`
   * ms their expired batches are freed, and a channel left with no batches
   * keeps only its seq, in an LRU of at most `maxIdleChannels`. Defaults: 30 s, 1,000,000.
   */
  retention?: { sweepInterval?: number; maxIdleChannels?: number };
  /** Where listener failures are logged. Default: the console. */
  logger?: Logger;
  /** Clock, for tests. */
  now?: () => number;
}

interface ChannelLog {
  seq: number;
  /** Retained batches, oldest first, with their publish times. */
  batches: PublishedBatch[];
  times: number[];
  /** Index of the oldest retained batch in `batches` (dropped entries are compacted lazily). */
  head: number;
  listeners: Set<(batch: PublishedBatch) => void>;
}

/**
 * The in-process channel backend: the default, and enough for one stream
 * instance (or several apps in one process sharing it, as tests do). Use a
 * shared backend (Redis, Postgres) to run more than one stream process.
 *
 * Memory stays bounded: a channel without listeners frees its
 * batches once they pass the time window, and is then remembered only by its
 * seq, in an LRU. A channel whose seq was forgotten (evicted from the LRU)
 * restarts at the current time in ms, so seqs keep increasing and returning
 * clients see a gap and recover; a channel never seen starts at 0.
 */
export class MemoryBackend implements ChannelBackend {
  /** Channels with listeners or retained batches. */
  private readonly logs = new Map<string, ChannelLog>();
  /** `channel → seq` for channels with neither, least recently used first. */
  private readonly idle = new Map<string, number>();
  /** Whether the idle LRU ever dropped a seq: unknown channels may then be returning ones. */
  private forgot = false;
  private readonly cache = new Map<string, { at: number; value: Promise<string> }>();
  private readonly keepBatches: number;
  private readonly keepMs: number;
  private readonly maxBatches: number;
  private readonly ttl: number;
  private readonly maxCache: number;
  private readonly sweepEvery: number;
  private readonly maxIdle: number;
  private logger: Logger;
  private readonly ownLogger: boolean;
  private readonly now: () => number;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(opts: MemoryBackendOptions = {}) {
    this.keepBatches = opts.replay?.batches ?? 1000;
    this.keepMs = opts.replay?.ms ?? 120_000;
    this.maxBatches = Math.max(this.keepBatches, opts.replay?.max ?? 100_000);
    this.ttl = opts.cache?.ttl ?? 30_000;
    this.maxCache = opts.cache?.max ?? 10_000;
    this.sweepEvery = opts.retention?.sweepInterval ?? 30_000;
    this.maxIdle = Math.max(0, opts.retention?.maxIdleChannels ?? 1_000_000);
    this.logger = opts.logger ?? consoleLogger;
    this.ownLogger = opts.logger !== undefined;
    this.now = opts.now ?? Date.now;
  }

  /** The seq of a channel without an active log (touching it in the LRU); `materialize` records a restarted one. */
  private knownSeq(channel: string, materialize: boolean): number {
    const s = this.idle.get(channel);
    if (s !== undefined) {
      this.idle.delete(channel);
      this.idle.set(channel, s);
      return s;
    }
    if (!this.forgot) return 0;
    const restart = Math.floor(this.now());
    if (materialize) this.remember(channel, restart);
    return restart;
  }

  private remember(channel: string, seq: number) {
    this.idle.delete(channel);
    this.idle.set(channel, seq);
    while (this.idle.size > this.maxIdle) {
      this.idle.delete(this.idle.keys().next().value!);
      this.forgot = true;
    }
  }

  private log(channel: string): ChannelLog {
    let l = this.logs.get(channel);
    if (!l) {
      const seq = this.knownSeq(channel, false);
      this.idle.delete(channel);
      this.logs.set(channel, (l = { seq, batches: [], times: [], head: 0, listeners: new Set() }));
      this.startSweeper();
    }
    return l;
  }

  async publish(channel: string, ops: string): Promise<number> {
    const l = this.log(channel);
    const batch: PublishedBatch = { channel, seq: ++l.seq, ops };
    const now = this.now();
    l.batches.push(batch);
    l.times.push(now);
    this.prune(l, now);
    for (const deliver of l.listeners) {
      try {
        deliver(batch);
      } catch (e) {
        this.logger.error(`MemoryBackend: a listener of channel "${channel}" threw on seq ${batch.seq}`, e);
      }
    }
    return batch.seq;
  }

  /**
   * Drops batches both outside the last `batches` and older than `ms` (and
   * anything past `max`). The sweep (`idle`) drops every batch older than `ms`
   * from channels nobody listens to.
   */
  private prune(l: ChannelLog, now: number, idle = false) {
    const live = () => l.batches.length - l.head;
    const keep = idle && l.listeners.size === 0 ? 0 : this.keepBatches;
    while (live() > keep && (live() > this.maxBatches || now - l.times[l.head]! >= this.keepMs)) l.head++;
    if (live() === 0) {
      l.batches = [];
      l.times = [];
      l.head = 0;
    } else if (l.head > 1024 && l.head * 2 > l.batches.length) {
      l.batches = l.batches.slice(l.head);
      l.times = l.times.slice(l.head);
      l.head = 0;
    }
  }

  /** Retires a channel with neither listeners nor batches to the seq-only LRU (a never-published one is just forgotten). */
  private retire(channel: string, l: ChannelLog) {
    if (l.listeners.size || l.batches.length - l.head) return;
    this.logs.delete(channel);
    if (l.seq !== 0 || this.forgot) this.remember(channel, l.seq);
    if (this.logs.size === 0) this.stopSweeper();
  }

  /** Frees what channels without listeners no longer need (runs every `retention.sweepInterval`). */
  sweep(): void {
    const now = this.now();
    for (const [channel, l] of this.logs) {
      this.prune(l, now, true);
      this.retire(channel, l);
    }
  }

  private startSweeper() {
    if (this.sweeper || !(this.sweepEvery > 0) || !Number.isFinite(this.sweepEvery)) return;
    this.sweeper = setInterval(() => this.sweep(), this.sweepEvery);
    (this.sweeper as { unref?: () => void }).unref?.();
  }

  private stopSweeper() {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  useLogger(logger: Logger): void {
    if (!this.ownLogger) this.logger = logger;
  }

  /** Stops the sweep timer (it never keeps the process alive anyway). */
  close(): void {
    this.stopSweeper();
  }

  async seq(channel: string): Promise<number> {
    return this.logs.get(channel)?.seq ?? this.knownSeq(channel, true);
  }

  async age(channel: string): Promise<number | null> {
    const last = this.logs.get(channel)?.times.at(-1);
    return last === undefined ? null : Math.max(0, this.now() - last);
  }

  async replay(channel: string, after: number, limit?: number): Promise<PublishedBatch[] | null> {
    const l = this.logs.get(channel);
    const current = l ? l.seq : this.knownSeq(channel, true);
    if (after > current || after < 0) return null;
    if (after === current) return [];
    if (!l) return null;
    this.prune(l, this.now());
    const oldest = l.batches[l.head]?.seq;
    if (oldest === undefined || after < oldest - 1) return null;
    if (limit !== undefined && current - after > limit) return null;
    return l.batches.slice(l.head + (after - oldest + 1));
  }

  async listen(channel: string, deliver: (batch: PublishedBatch) => void): Promise<() => void> {
    const l = this.log(channel);
    l.listeners.add(deliver);
    return () => {
      l.listeners.delete(deliver);
      // A channel nobody listens to and that holds no batches is retired at once.
      if (this.logs.get(channel) === l) this.retire(channel, l);
    };
  }

  /** Every variant is rendered once per process anyway, so `personal` needs no special case here. */
  expansion(key: string, compute: () => Promise<string>, _opts?: { personal?: boolean }): Promise<string> {
    const now = this.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < this.ttl) return hit.value;
    if (hit) this.cache.delete(key);
    const value = compute();
    this.cache.set(key, { at: now, value });
    value.catch(() => this.cache.get(key)?.value === value && this.cache.delete(key));
    if (this.cache.size > this.maxCache) {
      // Map order is insertion order: drop the oldest entries.
      for (const k of this.cache.keys()) {
        if (this.cache.size <= this.maxCache) break;
        this.cache.delete(k);
      }
    }
    return value;
  }

  /**
   * Diagnostics: channels with listeners or batches, channels remembered only
   * by seq, batches retained, channel listeners, cached expansions.
   */
  stats(): { channels: number; idle: number; retained: number; listeners: number; cached: number } {
    let retained = 0;
    let listeners = 0;
    for (const l of this.logs.values()) {
      retained += l.batches.length - l.head;
      listeners += l.listeners.size;
    }
    return { channels: this.logs.size, idle: this.idle.size, retained, listeners, cached: this.cache.size };
  }
}
