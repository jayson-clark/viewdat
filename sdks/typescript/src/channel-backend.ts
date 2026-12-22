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
import type { Logger } from "./errors.js";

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
