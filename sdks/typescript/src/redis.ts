/**
 * The Redis channel backend (streaming Appendix A): the state of a stream tier shared by every instance, and
 * interoperable with the Python and Rust SDKs on one Redis. Needs the optional peer dependency `redis` (node-redis).
 *
 *     import { createClient } from "redis";
 *     import { RedisBackend } from "@viewdat/server/redis";
 *
 *     const app = createApp({ catalog, stream: { backend: new RedisBackend({ url: process.env.REDIS_URL }) } });
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createClient } from "redis";
import type { ChannelBackend, PublishedBatch } from "./channel-backend.js";
import { consoleLogger, type Logger } from "./errors.js";
import { AGE_SCRIPT, PUBLISH_SCRIPT, READ_SCRIPT } from "./redis-scripts.js";
import { quoted, within } from "./util.js";

/** The parts of a node-redis client the backend uses (so any client of that shape works, including a test double). */
export interface RedisCommands {
  readonly isOpen: boolean;
  /** Opens the connection. */
  connect(): Promise<unknown>;
  /** Closes the connection gracefully. */
  quit(): Promise<unknown>;
  /** Closes the connection at once, or gives up on opening it. */
  destroy(): void;
  /** Listens for connection events (`"error"`). */
  on(event: string, listener: (...args: any[]) => void): unknown;
  /** A new client with the same options, which the backend uses as its subscriber connection. */
  duplicate(): RedisSubscriber;
  /** `EVAL`: runs a Lua script. */
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  /** `EVALSHA`: runs a loaded Lua script by its SHA-1. */
  evalSha(sha: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  /** `SCRIPT LOAD`: loads a Lua script and returns its SHA-1. */
  scriptLoad(script: string): Promise<string>;
  /** `PUBLISH`: returns the number of subscribers that received the message. */
  publish(channel: string, message: string): Promise<number>;
  /** `GET`. */
  get(key: string): Promise<string | null>;
  /** `SET`, optionally `NX` and with a `PX` expiry; `null` when `NX` didn't set it. */
  set(key: string, value: string, options?: { condition?: "NX"; expiration?: { type: "PX"; value: number } }): Promise<string | null>;
  /** `DEL`: returns the number of keys removed. */
  del(key: string): Promise<number>;
  /** `EXISTS`: returns 1 when the key exists, else 0. */
  exists(key: string): Promise<number>;
  /** `SADD`: returns the number of members added. */
  sAdd(key: string, members: string[]): Promise<number>;
  /** `SMEMBERS`. */
  sMembers(key: string): Promise<string[]>;
  /** `PEXPIRE`: sets a key's time to live, in ms. */
  pExpire(key: string, ms: number): Promise<unknown>;
}

/** The parts of a node-redis client the backend uses as its subscriber connection (what `RedisCommands.duplicate()` returns). */
export interface RedisSubscriber {
  readonly isOpen: boolean;
  /** Opens the connection. */
  connect(): Promise<unknown>;
  /** Closes the connection gracefully. */
  quit(): Promise<unknown>;
  /** Closes the connection at once, or gives up on opening it. */
  destroy(): void;
  /** Listens for connection events (`"error"`, `"reconnecting"`, `"ready"`). */
  on(event: string, listener: (...args: any[]) => void): unknown;
  /** `SUBSCRIBE`: calls `listener` with each message published to `channel`. */
  subscribe(channel: string, listener: (message: string, channel: string) => void): Promise<unknown>;
  /** `UNSUBSCRIBE`: removes `listener` from `channel`. */
  unsubscribe(channel: string, listener: (message: string, channel: string) => void): Promise<unknown>;
  /** `PING`: its reply comes after every earlier command's, so awaiting it waits for pending (re)subscriptions. */
  ping(): Promise<unknown>;
}

/** Options for `new RedisBackend(opts)`: exactly one of `client` and `url`, plus key prefix, replay retention, and logger. */
export interface RedisBackendOptions {
  /** A node-redis client. It is connected when it isn't yet, and left open by `close()`. The backend subscribes on a duplicate of it. */
  client?: RedisCommands;
  /** Or a URL (`redis://…`): the backend creates, connects, and (on `close()`) quits its own clients. */
  url?: string;
  /** Key prefix, `{p}` in the spec. Every instance of one deployment uses the same value. Default `viewdat`. */
  prefix?: string;
  /** Replay retention of channels with listeners (A.3): kept while younger than `ms` or among the last `batches`, whichever keeps more. Defaults: 2 minutes, 1,000. */
  replay?: { ms?: number; batches?: number };
  /** Where Redis connection errors and failures are logged. Default: the console. */
  logger?: Logger;
}

interface Listening {
  key: string;
  ready: Promise<void>;
  delivers: Set<(batch: PublishedBatch) => void>;
  /** The highest seq delivered, or -1 when none yet. */
  last: number;
  /** While the subscriber connection is down or being resynced: messages held back, so a replay can go first (A.4). */
  held: PublishedBatch[] | null;
  onMessage: (message: string) => void;
}

const closedError = () => new Error("RedisBackend: the backend is closed");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What waiting for another instance's render, and the render itself, are allowed to take (A.5). */
const LOCK_MS = 5000;
const CACHE_MS = 30_000;
/** How long a call waits for the backend to start: as long as node-redis gives a command. */
const START_WAIT_MS = 5000;
/** How long a command may take: node-redis has no limit for one it has sent. */
const ANSWER_MS = 5000;
/** How long `close()` waits for Redis to answer before it drops the connections. */
const QUIT_MS = 1000;
/** Channels read at once when resynchronizing after a reconnect. */
const RESYNC_CHUNK = 100;
const POLL_MS = 25;
const MAX_REPLAY = 1000;

/**
 * Shares channels between app instances through Redis 7+ or Valkey (one primary; not Cluster), exactly as
 * streaming Appendix A specifies: seqs and replay through three Lua scripts, one subscriber connection per instance,
 * the shared expansion cache with single-flight, and learned widenings.
 *
 * Set `maxmemory-policy noeviction` on the server (A.1). With the in-process `MemoryBackend` instead, run one stream instance.
 */
export class RedisBackend implements ChannelBackend {
  readonly prefix: string;
  private readonly cmd: RedisCommands;
  private readonly sub: RedisSubscriber;
  private readonly owned: boolean;
  private logger: Logger;
  private readonly ownLogger: boolean;
  private readonly replayMs: number;
  private readonly replayBatches: number;
  /** The start under way. A failed one is forgotten, so the next call tries again. */
  private starting: Promise<void> | undefined;
  /** Starts outside any request: the connections outlive the one whose call starts them. */
  private readonly outsideRequests = AsyncLocalStorage.snapshot();
  private readonly shas = new Map<string, string>();
  private readonly listening = new Map<string, Listening>();
  private readonly flights = new Map<string, Promise<string>>();
  private connected = false;
  private closed = false;

  constructor(opts: RedisBackendOptions) {
    if (!opts.client === !opts.url) throw new Error("RedisBackend: pass either `client` or `url`");
    this.prefix = opts.prefix ?? "viewdat";
    this.logger = opts.logger ?? consoleLogger;
    this.ownLogger = opts.logger !== undefined;
    this.replayMs = opts.replay?.ms ?? 120_000;
    this.replayBatches = opts.replay?.batches ?? 1000;
    this.owned = opts.client === undefined;
    this.cmd = (opts.client ?? createClient({ url: opts.url })) as unknown as RedisCommands;
    this.cmd.on("error", (e: Error) => this.logger.error(`RedisBackend: ${e?.message ?? e}`));
    this.sub = this.cmd.duplicate();
    this.sub.on("error", (e: Error) => this.logger.error(`RedisBackend (subscriber): ${e?.message ?? e}`));
    // After a reconnect the library resubscribes by itself. Pub/sub isn't durable, so what was missed is read back (A.4).
    this.sub.on("reconnecting", () => this.onDrop());
    this.sub.on("ready", () => {
      if (this.connected && !this.closed) void this.resync().catch((e) => this.logger.error("RedisBackend: resubscribing after a reconnect failed", e));
    });
    this.start().catch(() => {}); // surfaced by the calls that wait for it
  }

  private start(): Promise<void> {
    return (this.starting ??= this.outsideRequests(() => this.connect()).catch((e) => {
      this.starting = undefined;
      throw e;
    }));
  }

  private async connect(): Promise<void> {
    if (!this.cmd.isOpen) await this.cmd.connect();
    if (this.closed) throw closedError();
    if (!this.sub.isOpen) await this.sub.connect();
    for (const src of [PUBLISH_SCRIPT, READ_SCRIPT, AGE_SCRIPT]) this.shas.set(src, await this.cmd.scriptLoad(src));
    this.connected = true;
  }

  /** Resolves once the backend has started. Fails when Redis can't be reached for a while: node-redis itself retries forever. */
  private async ready(): Promise<void> {
    if (this.closed) throw closedError();
    if (!this.connected) await within(this.start(), START_WAIT_MS, () => new Error(`RedisBackend: no connection to Redis after ${START_WAIT_MS / 1000} s`));
  }

  private key(kind: string, name: string): string {
    return `${this.prefix}:${kind}:${name}`;
  }

  /** A command's reply, or a failure when Redis takes the connection but doesn't answer. It may still run the command later. */
  private answer<T>(reply: Promise<T>): Promise<T> {
    return within(reply, ANSWER_MS, () => new Error(`RedisBackend: no answer from Redis after ${ANSWER_MS / 1000} s`));
  }

  /** Runs a registered script: `EVALSHA`, and `EVAL` when Redis doesn't know it (a restart, `SCRIPT FLUSH`). */
  private async script(src: string, keys: string[], args: string[]): Promise<unknown> {
    const opts = { keys, arguments: args };
    try {
      return await this.answer(this.cmd.evalSha(this.shas.get(src)!, opts));
    } catch (e) {
      if (!/NOSCRIPT/.test((e as Error)?.message ?? "")) throw e;
      return this.answer(this.cmd.eval(src, opts));
    }
  }

  // ── Publishing and reading (A.3, A.4) ─────────────────────────────────────

  async publish(channel: string, ops: string): Promise<number> {
    await this.ready();
    const seq = await this.script(
      PUBLISH_SCRIPT,
      [this.key("seq", channel), this.key("log", channel)],
      [ops, this.key("ch", channel), String(this.replayMs), String(this.replayBatches)],
    );
    return Number(seq);
  }

  private async read(channel: string, last: number, max: number): Promise<unknown[]> {
    await this.ready();
    return (await this.script(READ_SCRIPT, [this.key("seq", channel), this.key("log", channel)], [String(last), String(max)])) as unknown[];
  }

  async seq(channel: string): Promise<number> {
    const r = await this.read(channel, -1, 0);
    this.baseline(channel, Number(r[0]));
    return Number(r[0]);
  }

  async age(channel: string): Promise<number | null> {
    await this.ready();
    const age = Number(await this.script(AGE_SCRIPT, [this.key("log", channel)], []));
    return age < 0 ? null : age;
  }

  async replay(channel: string, after: number, limit = MAX_REPLAY): Promise<PublishedBatch[] | null> {
    const r = await this.read(channel, after, limit);
    const out = this.batches(channel, after, r);
    this.baseline(channel, out && out.length > 0 ? out[out.length - 1]!.seq : Number(r[0]));
    return out;
  }

  /**
   * Until something is delivered, a resync reads from the first baseline handed out (A.4). Later ones don't count: the
   * channel's other listeners may be behind them, during an outage.
   */
  private baseline(channel: string, seq: number) {
    const l = this.listening.get(channel);
    if (l && l.last < 0) l.last = seq;
  }

  /** The replay in a read script's reply: the batches, `[]` when `after` is current, null when there is none to give. */
  private batches(channel: string, after: number, r: unknown[]): PublishedBatch[] | null {
    if (r.length === 1) return after === Number(r[0]) ? [] : null;
    const out: PublishedBatch[] = [];
    for (let i = 1; i < r.length; i += 2) out.push({ channel, seq: Number(r[i]), ops: String(r[i + 1]) });
    return out;
  }

  // ── Listening (A.4) ───────────────────────────────────────────────────────

  async listen(channel: string, deliver: (batch: PublishedBatch) => void): Promise<() => void> {
    await this.ready();
    let l = this.listening.get(channel);
    if (!l) {
      const delivers = new Set<(batch: PublishedBatch) => void>();
      const key = this.key("ch", channel);
      const made: Listening = {
        key,
        delivers,
        last: -1,
        held: null,
        ready: Promise.resolve(),
        onMessage: (message) => {
          // `<seq>\n<ops JSON>`: split at the first line feed.
          const at = message.indexOf("\n");
          if (at <= 0) return;
          const batch = { channel, seq: Number(message.slice(0, at)), ops: message.slice(at + 1) };
          if (made.held) made.held.push(batch);
          else this.deliverLive(made, batch);
        },
      };
      // The subscription is confirmed before listen resolves: nothing published after it is missed.
      const subscribed = this.sub.subscribe(key, made.onMessage);
      made.ready = this.answer(subscribed).then(() => undefined);
      this.listening.set(channel, (l = made));
      made.ready.catch(() => {
        if (this.listening.get(channel) === made) this.listening.delete(channel);
        // Confirmed after all, when nobody waits for it any more. A new subscription to the channel goes first: while it
        // isn't confirmed, node-redis would unsubscribe the channel for both.
        subscribed
          .then(() => this.listening.get(channel)?.ready.catch(() => {}))
          .then(() => this.closed || this.sub.unsubscribe(key, made.onMessage))
          .catch(() => {});
      });
    }
    l.delivers.add(deliver);
    const mine = l;
    await mine.ready;
    return () => {
      mine.delivers.delete(deliver);
      if (mine.delivers.size > 0 || this.listening.get(channel) !== mine) return;
      this.listening.delete(channel);
      if (!this.closed)
        this.sub.unsubscribe(mine.key, mine.onMessage).catch((e) => this.logger.error(`RedisBackend: unsubscribing from ${quoted(channel)} failed`, e));
    };
  }

  private deliverLive(l: Listening, batch: PublishedBatch) {
    if (batch.seq > l.last) l.last = batch.seq;
    this.emit(batch.channel, l.delivers, batch);
  }

  private emit(channel: string, delivers: Set<(batch: PublishedBatch) => void>, batch: PublishedBatch) {
    for (const d of delivers) {
      try {
        d(batch);
      } catch (e) {
        this.logger.error(`RedisBackend: a listener of channel ${quoted(channel)} threw on seq ${batch.seq}`, e);
      }
    }
  }

  /** The subscriber connection dropped: hold every channel's messages from now on, until the resync has read what was missed. */
  private onDrop() {
    for (const l of this.listening.values()) l.held ??= [];
  }

  /**
   * After the subscriber reconnected: read what each channel missed since the last batch it delivered, deliver
   * that and then the messages held meanwhile (those the read covers are dropped), and go live. What can't be
   * replayed becomes a gap, which clients recover from (A.4).
   */
  private async resync(): Promise<void> {
    await this.answer(this.sub.ping()).catch(() => {}); // replies come in order: the library's resubscribe has completed
    // Channels are read concurrently, in chunks; each one's replay, then held messages, then live stay in order.
    const all = [...this.listening];
    for (let i = 0; i < all.length; i += RESYNC_CHUNK) await Promise.all(all.slice(i, i + RESYNC_CHUNK).map(([channel, l]) => this.resyncChannel(channel, l)));
  }

  private async resyncChannel(channel: string, l: Listening): Promise<void> {
    let replay: PublishedBatch[] | null = null;
    let cur = -1;
    try {
      await l.ready;
      const r = await this.read(channel, l.last, MAX_REPLAY);
      cur = Number(r[0]);
      replay = l.last >= 0 ? this.batches(channel, l.last, r) : null;
    } catch (e) {
      this.logger.error(`RedisBackend: reading channel ${quoted(channel)} after a reconnect failed`, e);
    }
    const held = l.held ?? [];
    l.held = null;
    for (const b of replay ?? []) if (b.seq > l.last) this.deliverLive(l, b);
    if (cur > l.last && !replay) l.last = cur;
    for (const b of held) if (b.seq > l.last) this.deliverLive(l, b);
  }

  // ── Expansion cache and single-flight (A.5) ───────────────────────────────

  expansion(key: string, compute: () => Promise<string>, opts?: { personal?: boolean }): Promise<string> {
    const flight = this.flights.get(key);
    if (flight) return flight;
    // `user` variants skip Redis and aren't retained (A.5): concurrent renders collapse, nothing more.
    const p = opts?.personal ? compute() : this.shared(key, compute);
    this.flights.set(key, p);
    void p.then(
      () => this.flights.delete(key),
      () => this.flights.delete(key),
    );
    return p;
  }

  private async shared(key: string, compute: () => Promise<string>): Promise<string> {
    await this.ready();
    const h = sha256(key);
    const exp = this.key("exp", h);
    const lock = this.key("lock", h);
    const give = Date.now() + LOCK_MS;
    for (;;) {
      const hit = await this.answer(this.cmd.get(exp));
      if (hit !== null) return hit;
      if ((await this.answer(this.cmd.set(lock, "1", { condition: "NX", expiration: { type: "PX", value: LOCK_MS } }))) !== null) {
        try {
          // The winner may have stored its value and released the lock between our GET and our SET NX.
          const done = await this.answer(this.cmd.get(exp));
          if (done !== null) return done;
          const value = await compute();
          if ((await this.answer(this.cmd.set(exp, value, { condition: "NX", expiration: { type: "PX", value: CACHE_MS } }))) !== null) return value;
          return (await this.answer(this.cmd.get(exp))) ?? value; // another writer was first: every instance sends the same bytes
        } finally {
          await this.answer(this.cmd.del(lock)).catch(() => {});
        }
      }
      // Another instance is rendering: poll for its result until the lock is gone (then start again).
      while (Date.now() < give) {
        await sleep(POLL_MS);
        const v = await this.answer(this.cmd.get(exp));
        if (v !== null) return v;
        if ((await this.answer(this.cmd.exists(lock))) === 0) break;
      }
      if (Date.now() >= give) return compute(); // after 5 s of waiting: render locally, without storing
    }
  }

  // ── Learned widenings (A.6) ───────────────────────────────────────────────

  async widenings(sectionsKey: string): Promise<string[]> {
    await this.ready();
    return this.answer(this.cmd.sMembers(this.key("widen", sha256(sectionsKey))));
  }

  async widen(sectionsKey: string, dims: readonly string[]): Promise<void> {
    await this.ready();
    const key = this.key("widen", sha256(sectionsKey));
    await this.answer(this.cmd.sAdd(key, [...dims]));
    await this.answer(this.cmd.pExpire(key, 86_400_000));
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  useLogger(logger: Logger): void {
    if (!this.ownLogger) this.logger = logger;
  }

  /** Stops listening and closes the subscriber connection (and the command connection, when the backend created it). It doesn't wait for a Redis that is down. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all((this.owned ? [this.sub, this.cmd] : [this.sub]).map((c) => this.quit(c)));
  }

  /** Lets a started connection finish what it was sent, for a moment. Without Redis `quit()` may never settle. */
  private async quit(c: RedisSubscriber | RedisCommands): Promise<void> {
    if (this.connected) await within(c.quit(), QUIT_MS, () => new Error("no answer")).catch(() => {});
    c.destroy();
  }
}
