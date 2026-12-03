// Request tier: view load and event round trips against each SDK's example server, over TCP, at fixed concurrency.
// The servers are the real example apps (examples/server, examples/server-python, examples/server-rust) in production
// mode, the same ones bench/servers/run.mjs measures with oha. Here the load generator is autocannon, so the whole
// suite runs from `pnpm install` alone. It is a single JavaScript process: against the Rust server it is the limit,
// which is why server CPU time per request (from ps) is reported next to throughput.
import autocannon from "autocannon";
import { join } from "node:path";
import { cpuSeconds, fixed, freePort, pidOnPort, rssBytes, root, startProcess, stopProcess, sleep } from "../lib.mjs";

export const BUDGET = { eventBytes: 2048, eventOverheadMs: 0.5 };

const HEADERS = {
  "Viewdat-Protocol": "1.0",
  "Viewdat-Catalog": "shop@3",
  "Viewdat-Platform": "web",
  "Viewdat-Locale": "en-US",
  "Viewdat-Timezone": "UTC",
  Accept: "application/vnd.viewdat+json",
  "Accept-Encoding": "br, gzip",
};
const json = (body) => ({ method: "POST", body: JSON.stringify(body), headers: { ...HEADERS, "Content-Type": "application/json" } });

export const SCENARIOS = [
  { id: "cart", label: "view load: GET /cart (personalized, 3 KB)", path: "/cart", kind: "view" },
  { id: "feed", label: "view load: GET /feed (20 posts, 10 KB)", path: "/feed", kind: "view" },
  {
    id: "like",
    label: "event: post.setLike (one update op)",
    path: "/feed",
    kind: "event",
    ...json({ event: "post.setLike", args: { id: 5 }, state: { "liked-5": true } }),
  },
  {
    id: "promo",
    label: "event: cart.applyPromo (validation error)",
    path: "/cart",
    kind: "event",
    ...json({ event: "cart.applyPromo", state: { promo: "bogus" } }),
  },
  { id: "more", label: "event: feed.more (insert 20 posts)", path: "/feed", kind: "event", ...json({ event: "feed.more", args: { page: 1 } }) },
];

export const SERVERS = {
  ts: {
    name: "TypeScript (Node, node:http)",
    cmd: () => [process.execPath, ["--import", "tsx", "src/main.tsx"], join(root, "examples/server"), { NODE_ENV: "production" }],
  },
  py: {
    name: "Python 3.15 (FastAPI + uvicorn/uvloop/httptools, 1 worker)",
    cmd: (port) => [
      "uv",
      [
        "run",
        "--python",
        "3.15",
        "--with",
        "uvloop",
        "--with",
        "httptools",
        "uvicorn",
        "app.main:api",
        "--port",
        String(port),
        "--loop",
        "uvloop",
        "--http",
        "httptools",
        "--log-level",
        "warning",
        "--no-access-log",
        "--ws-per-message-deflate",
        "false",
      ],
      join(root, "examples/server-python"),
      { VIEWDAT_MODE: "production" },
    ],
  },
  rs: {
    name: "Rust (axum, tokio, all cores)",
    cmd: () => [join(root, "examples/server-rust/target/release/viewdat-example-server"), [], root, { VIEWDAT_MODE: "production" }],
  },
  rs1: {
    name: "Rust (axum, tokio, 1 worker thread)",
    cmd: () => [join(root, "examples/server-rust/target/release/viewdat-example-server"), [], root, { VIEWDAT_MODE: "production", TOKIO_WORKER_THREADS: "1" }],
  },
};
export const REQUEST_SERVERS = Object.keys(SERVERS);

const run = (opts) => autocannon(opts);

export async function requestTier(key, { connections = 64, duration = 8, log = console.log } = {}) {
  const spec = SERVERS[key];
  const port = await freePort();
  const [cmd, args, cwd, env] = spec.cmd(port);
  const child = await startProcess({ name: spec.name, cmd, args, cwd, env: { ...env, PORT: String(port) }, ready: port });
  try {
    const pid = pidOnPort(port);
    const url = (s) => `http://127.0.0.1:${port}${s.path}`;
    const rows = [];
    for (const s of SCENARIOS) {
      const base = { url: url(s), method: s.method ?? "GET", headers: s.headers ?? HEADERS, body: s.body, connections, pipelining: 1 };
      // One response, to see its size on the wire (compressed as the client asked) and its status.
      const probe = await fetch(url(s), { method: base.method, headers: { ...base.headers, "Accept-Encoding": "identity" }, body: s.body });
      const raw = (await probe.arrayBuffer()).byteLength;
      const wire = await wireBytes(port, s);
      await run({ ...base, duration: 2 }); // warm-up
      const cpu0 = cpuSeconds(pid);
      const hi = await run({ ...base, duration });
      const cpu1 = cpuSeconds(pid);
      const lo = await oneAtATime(port, s, base);
      const total = hi.requests.total || 1;
      const row = {
        id: s.id,
        label: s.label,
        kind: s.kind,
        status: probe.status,
        rawBytes: raw,
        wireBytes: wire,
        rps: hi.requests.average,
        p50: hi.latency.p50,
        p99: hi.latency.p99,
        errors: hi.errors + hi.timeouts,
        non2xx: hi.non2xx,
        cpuUsPerReq: ((cpu1 - cpu0) / total) * 1e6,
        c1p50: lo.p50,
        c1p99: lo.p99,
        c1rps: lo.rps,
      };
      rows.push(row);
      log(
        `  ${key.padEnd(4)} ${s.id.padEnd(6)} ${fixed(row.rps, 0).padStart(7)} req/s  p50 ${row.p50} ms  p99 ${row.p99} ms  cpu ${fixed(row.cpuUsPerReq, 0)} us/req  wire ${wire} B  c=1 p50 ${fixed(row.c1p50, 2)} ms`,
      );
    }
    return { server: key, name: spec.name, connections, duration, rssMB: rssBytes(pid) / 2 ** 20, rows };
  } finally {
    await stopProcess(child);
    await sleep(200);
  }
}

/** The bytes of a response body on the wire, with `Accept-Encoding: br, gzip` (what the client really downloads). */
async function wireBytes(port, s) {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: s.path, method: s.method ?? "GET", headers: s.headers ?? HEADERS }, (res) => {
      let n = 0;
      res.on("data", (d) => (n += d.length));
      res.on("end", () => resolve(n));
    });
    req.on("error", reject);
    req.end(s.body);
  });
}

/** Round-trip latency with one connection and one request in flight, timed in microseconds (autocannon reports whole milliseconds). */
async function oneAtATime(port, s, base, n = 3000) {
  const { Agent, request } = await import("node:http");
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const once = () =>
    new Promise((resolve, reject) => {
      const t = performance.now();
      const req = request({ host: "127.0.0.1", port, path: s.path, method: base.method, headers: base.headers, agent }, (res) => {
        res.resume();
        res.on("end", () => resolve(performance.now() - t));
      });
      req.on("error", reject);
      req.end(s.body);
    });
  for (let i = 0; i < 200; i++) await once();
  const times = [];
  const t0 = performance.now();
  for (let i = 0; i < n; i++) times.push(await once());
  const rps = (n / (performance.now() - t0)) * 1000;
  agent.destroy();
  times.sort((a, b) => a - b);
  return { p50: times[Math.floor(n * 0.5)], p99: times[Math.floor(n * 0.99)], rps };
}
