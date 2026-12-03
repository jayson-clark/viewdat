// A minimal stream client that speaks the real protocol (streaming.md §2): SSE over HTTP, gap detection, Last-Event-ID resume, jittered reconnects, and staggered recovery refreshes.
// It is a load generator, not the browser client: it applies nothing, it counts and timestamps.
import { Agent, request } from "node:http";
import { constants as Z, createGunzip } from "node:zlib";
import { now } from "./lib.mjs";

const HEADERS = { "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@3", "Viewdat-Platform": "web" };
const enc = encodeURIComponent;

export class StreamClient {
  /**
   * @param {object} o
   * @param {number} o.id
   * @param {number} o.port
   * @param {string[]} o.channels
   * @param {boolean} [o.reconnect] Reconnect with full-jitter backoff after a drop (§2.5).
   * @param {string} [o.locale]
   * @param {boolean} [o.record] Keep every message's arrival time (for latency runs).
   * @param {Agent} [o.refreshAgent] Keep-alive agent for recovery refresh GETs.
   * @param {boolean} [o.gzip] Ask for a gzip stream (`Accept-Encoding: gzip`, as browsers and React Native do) and decode it.
   */
  constructor(o) {
    Object.assign(this, { host: "127.0.0.1", reconnect: false, locale: "en", record: false }, o);
    this.initial = new Map(); // channel -> baseline when first subscribed
    this.baseline = new Map(); // channel -> highest seq applied (or current at subscribe)
    this.applied = new Map(); // channel -> seqs applied, in order
    this.gaps = []; // {channel, from, to}: seqs covered by a recovery refresh instead of ops
    this.arrivals = []; // [channel index, seq, time] when `record`
    this.drops = []; // {dropAt, helloAt, outcomes}
    this.refreshes = []; // {at, delay, ms, status}
    this.attempts = 0;
    this.dupDelivered = 0;
    this.failures = [];
    this.connected = false;
    this.closed = false;
    this.recoveryWindow = 3000;
    this.retry = 1000;
    this.req = null;
    this.res = null;
    this.timers = new Set();
    this.wireBytes = 0; // bytes received on the wire (compressed, when gzip)
    this.pendingOutcome = null;
    this.streak = null;
  }

  /** Opens the stream and resolves with the hello time (ms since the request started), or rejects on the first failure. */
  connect() {
    return new Promise((resolve, reject) => {
      this.#open(resolve, reject);
    });
  }

  #open(onHello, onFail) {
    const wanted = this.channels; // every connect, first or reconnect, sends the full list (§2.2.1)
    const headers = { ...HEADERS, Accept: "text/event-stream", "Viewdat-Locale": this.locale, "Viewdat-Timezone": "UTC" };
    if (this.gzip) headers["Accept-Encoding"] = "gzip";
    if (this.baseline.size) {
      headers["Last-Event-ID"] = [...this.baseline]
        .filter(([c]) => wanted.includes(c))
        .map(([c, s]) => `${enc(c)}:${s}`)
        .join(",");
    }
    const t0 = now();
    this.attempts++;
    const req = request({ host: this.host, port: this.port, path: `/_viewdat/stream?channels=${wanted.map(enc).join(",")}`, headers, agent: false });
    this.req = req;
    let buf = "";
    let gotHello = false;
    let settled = false;
    const fail = (why) => {
      if (this.req !== req) return;
      this.req = null;
      this.connected = false;
      if (!settled) {
        settled = true;
        this.failures.push(why);
        onFail?.(new Error(why));
      }
      if (!this.closed) this.#dropped(gotHello ? "closed" : why);
    };
    req.on("response", (res) => {
      this.res = res;
      if (res.statusCode !== 200) {
        res.resume();
        return fail(`HTTP ${res.statusCode}`);
      }
      res.on("data", (chunk) => (this.wireBytes += chunk.length));
      // Decoded as it arrives: the server sync-flushes every message (streaming §2.6).
      const body = res.headers["content-encoding"] === "gzip" ? res.pipe(createGunzip({ flush: Z.Z_SYNC_FLUSH })) : res;
      if (body !== res) body.on("error", () => fail("gzip"));
      body.setEncoding("utf8");
      body.on("data", (chunk) => {
        buf += chunk;
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data:")) {
              const msg = JSON.parse(line.slice(5));
              if (!gotHello) {
                gotHello = true;
                this.#hello(msg);
                settled = true;
                onHello?.(now() - t0);
              } else this.#message(msg);
            } else if (line.startsWith("retry:")) this.retry = Number(line.slice(6));
          }
        }
      });
      res.on("close", () => fail("closed"));
      res.on("error", () => fail("error"));
    });
    req.on("error", (e) => fail(e.code ?? e.message));
    req.end();
  }

  #hello(msg) {
    this.recoveryWindow = msg.recoveryWindow ?? 3000;
    this.connected = true;
    this.attempts = 0; // a hello ends the failed-attempt streak
    if (this.streak) {
      this.streak.helloAt = now();
      this.streak.outcomes = { current: 0, replay: 0, gap: 0 };
      this.drops.push(this.streak);
      this.pendingOutcome = new Set(this.channels);
      this.streak = null;
    }
  }

  #message(m) {
    if (m.error || !m.channel) return;
    const { channel, seq } = m;
    const base = this.baseline.get(channel);
    const isBaseline = m.ops.length === 0;
    if (this.record) this.arrivals.push(this.channels.indexOf(channel), seq, now());
    if (this.pendingOutcome?.has(channel)) {
      this.pendingOutcome.delete(channel);
      const o = this.drops.at(-1).outcomes;
      if (base === undefined || seq === base) o.current++;
      else if (seq === base + 1) o.replay++;
      else if (seq > base + 1) o.gap++;
    }
    if (base === undefined) {
      this.baseline.set(channel, seq);
      this.initial.set(channel, seq);
      if (!isBaseline) this.#apply(channel, seq);
      return;
    }
    if (seq <= base) {
      if (!isBaseline) this.dupDelivered++;
      return;
    }
    if (seq > base + 1) {
      // A gap (§2.3): the batch isn't applied, the refresh covers it, and the baseline moves.
      this.gaps.push({ channel, from: base, to: seq });
      this.baseline.set(channel, seq);
      this.#recover();
      return;
    }
    this.baseline.set(channel, seq);
    if (!isBaseline) this.#apply(channel, seq);
  }

  #apply(channel, seq) {
    let a = this.applied.get(channel);
    if (!a) this.applied.set(channel, (a = []));
    a.push(seq);
  }

  /** A recovery refresh: a view load after a random delay in [0, recoveryWindow] (§2.5). Merged inside the window. */
  #recover() {
    if (this.refreshPending) return;
    this.refreshPending = true;
    const delay = Math.random() * this.recoveryWindow;
    this.#later(delay, () => {
      this.refreshPending = false;
      const at = now();
      const rec = { at, delay, ms: Number.NaN, status: 0 };
      this.refreshes.push(rec);
      const req = request(
        {
          host: this.host,
          port: this.refreshPort ?? this.port,
          path: "/",
          headers: { ...HEADERS, Accept: "application/vnd.viewdat+json", "Viewdat-Locale": this.locale },
          agent: this.refreshAgent,
        },
        (res) => {
          res.resume();
          res.on("end", () => ((rec.ms = now() - at), (rec.status = res.statusCode)));
        },
      );
      req.on("error", () => (rec.status = -1));
      req.end();
    });
  }

  #dropped(why) {
    this.res = null;
    // One record per outage: the first drop, and the attempts (refused or reset) until the next hello.
    if (this.streak) this.streak.failedAttempts++;
    else this.streak = { dropAt: now(), why, failedAttempts: 0 };
    if (!this.reconnect) return;
    // Full jitter: a random wait up to the current backoff, which starts at the server's `retry:` and doubles per failed attempt.
    const backoff = Math.min(30_000, this.retry * 2 ** Math.min(this.attempts, 5));
    this.#later(Math.random() * backoff, () => this.#open());
  }

  #later(ms, fn) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, ms);
    this.timers.add(t);
  }

  close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    // Teardown with RST, not FIN: a closed client would leave a TIME_WAIT socket each, and tens of thousands of them
    // exhaust the ~16k ephemeral ports of the next scenario (EADDRNOTAVAIL on macOS).
    const socket = this.req?.socket;
    if (socket?.resetAndDestroy) socket.resetAndDestroy();
    else this.req?.destroy();
  }

  /** Plain data for the orchestrator (structured-clone friendly). */
  result() {
    return {
      id: this.id,
      applied: [...this.applied],
      gaps: this.gaps,
      drops: this.drops,
      outage: this.streak,
      refreshes: this.refreshes,
      dupDelivered: this.dupDelivered,
      failures: this.failures,
      connected: this.connected,
      initial: [...this.initial],
      baseline: [...this.baseline],
      arrivals: this.record ? this.arrivals : undefined,
      wireBytes: this.wireBytes,
    };
  }
}
