// A pool of load-generator worker threads that share the clients of one scenario.
import { Worker } from "node:worker_threads";

export class Pool {
  constructor(threads) {
    this.workers = Array.from({ length: threads }, (_, id) => new Worker(new URL("./worker.mjs", import.meta.url), { workerData: { id } }));
  }

  #ask(w, msg, until) {
    return new Promise((resolve, reject) => {
      const on = (m) => {
        if (m.type === until) {
          w.off("message", on);
          resolve(m);
        }
      };
      w.on("message", on);
      w.once("error", reject);
      w.postMessage(msg);
    });
  }

  all(msg, until) {
    return Promise.all(this.workers.map((w) => this.#ask(w, msg, until)));
  }

  /** Splits client configs round-robin across the workers and creates them. */
  async init(configs) {
    const shares = this.workers.map(() => []);
    configs.forEach((c, i) => shares[i % shares.length].push(c));
    await Promise.all(this.workers.map((w, i) => this.#ask(w, { type: "init", clients: shares[i] }, "ready")));
  }

  /** Connects every client with `window` connects in flight in total. macOS caps the listen backlog at kern.ipc.somaxconn (128), and SYNs beyond it are reset, so the window stays well under that. */
  async connect(window = 48) {
    const rs = await this.all({ type: "connect", window: Math.max(1, Math.ceil(window / this.workers.length)) }, "connected");
    return {
      ok: rs.reduce((a, r) => a + r.ok, 0),
      failed: rs.reduce((a, r) => a + r.failed, 0),
      retries: rs.reduce((a, r) => a + r.retries, 0),
      helloMs: rs.flatMap((r) => r.helloMs),
      t0: Math.min(...rs.map((r) => r.t0)),
      t1: Math.max(...rs.map((r) => r.t1)),
    };
  }

  async collect() {
    const rs = await this.all({ type: "collect" }, "results");
    return { results: rs.flatMap((r) => r.results), open: rs.reduce((a, r) => a + r.open, 0) };
  }

  async open() {
    return (await this.all({ type: "open" }, "open")).reduce((a, r) => a + r.open, 0);
  }

  enableReconnect() {
    return this.all({ type: "enableReconnect" }, "ack");
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.all({ type: "close" }, "closed");
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}
