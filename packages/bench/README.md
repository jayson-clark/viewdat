# @viewdat/bench

The benchmark suite: the budget table in [docs/guide/performance.md](../../docs/guide/performance.md) measured against **server processes over real TCP sockets**, plus the wire encoding study. Private (not published), and run by hand; CI only compiles the Rust server, and enforces the in-process budgets (`pnpm bench:budgets`). Latest results: [docs/guide/benchmarks.md](../../docs/guide/benchmarks.md).

```sh
pnpm install && pnpm build                      # at the repo root
node packages/bench/src/run.mjs                 # everything: stream, gzip, storm, request, encoding
node packages/bench/src/run.mjs --suite stream --sdk ts,py,rs
node packages/bench/src/run.mjs --suite gzip --sdk ts,py,rs
node packages/bench/src/run.mjs --suite storm --storm-clients 3000
node packages/bench/src/run.mjs --suite request
node packages/bench/src/run.mjs --suite encoding       # or: node packages/bench/src/encoding/run.mjs --out data.json
node packages/bench/src/run.mjs --out results.json --markdown tables.md
```

| Suite | What it measures |
|---|---|
| `stream` | Per SDK (TypeScript, Python, Rust): 10,000 concurrent SSE connections (RSS per idle connection, connect rate, health) and one publish to 5,000 subscribers, 20 times (p50, p99, and max delivery). |
| `gzip` | The stream tier with gzip, as browsers ask for it: 10,000 idle gzip connections (RSS per connection), then 5,000 subscribers on a broadcast (uncompressed and gzip) and with a per-user channel each (one distinct message per subscriber per round, then a broadcast). Server CPU and wire bytes per delivery, and latency. |
| `storm` | Three TypeScript stream instances with `RedisBackend` behind a round-robin TCP proxy, N clients, a steady publisher, one instance killed under load. Reconnect time, replay hits against recovery refreshes, refresh spread, and loss and duplication. |
| `request` | View load and event round trips against the three example servers (`examples/server*`), at 64 connections (autocannon), plus server CPU per request and response size. |
| `encoding` | JSON + gzip/brotli against CBOR and MessagePack: size, decode time in Node, Node `--jitless`, and headless Chrome, and encode cost. |

## How it works

- `servers/` holds the stream-tier bench servers, one per SDK, all the same shape (an open `bench/:id` channel, a section that varies on locale and time zone, and `POST /__bench/publish` and `GET /__bench/stats`): `ts.mjs`, `py_server.py`, and a small Rust crate in `servers/rust` (built on first use). The request tier runs the real example servers.
- `src/client.mjs` is the load generator's client. It speaks the real protocol (SSE, `Last-Event-ID`, jittered reconnects, staggered recovery refreshes) but applies nothing. Clients run in worker threads (`src/worker.mjs`, `src/pool.mjs`) so one event loop doesn't bound a measurement.
- `src/proxy.mjs` is the round-robin TCP proxy used by the storm.
- Every process the harness starts is stopped when it ends (also on a crash or Ctrl-C), and the storm deletes its random-prefix Redis keys (`rbench-<random>:*`; it never flushes).

## Requirements and limits

- Node 22+, `pnpm install`, a built workspace. Python runs need `uv` and `uv sync` in `examples/server-python`; Rust runs need `cargo`. Without them, `--sdk` can leave that SDK out.
- **File descriptors.** 10,000 connections need about 20,000 descriptors across the client and server processes. `run.mjs` re-runs itself under `ulimit -n 65536` when the soft limit is lower (the children inherit it), and stops with a message when the limit is too low for the scale you asked for. On macOS check `launchctl limit maxfiles` if the hard limit is low.
- **Ephemeral ports (macOS).** Loopback has about 16,000 outgoing ports, shared by every socket the machine opens, and a closed connection holds its port in `TIME_WAIT` for 30 s. The harness closes load-generator sockets with a reset, waits for `TIME_WAIT` to drain between scenarios, and retries a local `EADDRNOTAVAIL`. Through the storm proxy every client costs two ports (client to proxy, proxy to instance), so the storm tops out near 6,000 clients on macOS.
- **Listen backlog.** macOS caps it at `kern.ipc.somaxconn` (128) whatever the server asks for. The harness keeps at most 48 connects in flight, so the servers aren't measured against a SYN queue.
- Redis for the storm: `VIEWDAT_BENCH_REDIS` (default `redis://127.0.0.1:6390`).
- Chrome for the encoding study: `CHROME_PATH` (default macOS Google Chrome); skipped when missing. Hermes isn't run: only its compiler (`hermesc`) ships in `node_modules`.
