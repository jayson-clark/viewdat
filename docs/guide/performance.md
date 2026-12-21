# Performance

Viewdat is designed to stay fast on a mid-range phone and to serve many thousands of concurrent clients from modest infrastructure. This page collects the performance model in one place: where the costs are, the rules that bound them, and the budgets that implementations are benchmarked against.

## Where the costs are

| Path | Cost driver | What bounds it |
|---|---|---|
| **View load** | Your data loading and rendering, plus encoding | Concurrent section rendering. `ETag` and version functions answer unchanged views with `304` before rendering ([HTTP §3.1](../../spec/http.md#31-conditional-loads)). Declared `varies` makes shareable views CDN-cacheable ([HTTP §7](../../spec/http.md#7-caching)). Progressive documents show the fast part first. |
| **Event** | Your handler, then re-rendering the affected sections | Ops target only what changed. `send` defaults to nothing, so requests stay small. `debounce`, `latest`, and `drop` cut redundant requests. |
| **Channel publish** | Rendering for each subscriber variant | Precise `varies`, sections rendered purely from params, and a shared single-flight render cache keyed by `(channel, seq, variant)` ([sections §2.1](../../spec/sections.md#21-performance-of-channel-sections)) |
| **Stream connections** | Idle memory per connection, and reconnect bursts | One connection per app (reconnecting when channels are added, with linger for released ones), jittered backoff, a shared replay buffer, and staggered visible-only recovery ([streaming §2.2–2.5](../../spec/streaming.md#22-connection)) |
| **Client batch apply** | Copying the changed nodes and notifying subscribers | Each node is copied at most once per batch, and there is one commit and one render per batch ([architecture](architecture.md#viewstore-the-core-data-structure)) |
| **Client render** | Nodes whose inputs changed | Per-node subscriptions: an op re-renders its target, and a state change re-renders only the nodes that read that key |
| **Long sessions** | Live tree growth | Server-side windowing ([pattern](interactivity.md#long-feeds-windowing)), a soft limit diagnostic, and a hard limit ([protocol §11](../../spec/protocol.md#11-limits-recommended-defaults)) |
| **Wire** | Bytes and parse time | Required brotli/gzip, the engine's native `JSON.parse`, canonical encoding without defaults, and compressed streams ([HTTP §8](../../spec/http.md#8-compression-and-encodings)) |

## Scaling to thousands of clients

A rough estimate for **5,000 concurrent app users**, each on a view with one live channel and sending an event every ~10 s while active:

- **Request tier:** ~500 events/s. With ~5 ms of CPU per event for routing, rendering a couple of sections, and encoding (excluding your database), that's under 3 cores, spread over however many stateless instances you like. View loads add to this, and conditional loads and CDN caching take a large share of it back off.
- **Stream tier:** 5,000 idle SSE connections, at tens of KB each, is a few hundred MB, so one or two async processes, plus a second for redundancy. Connection count is rarely the limit. **Fan-out rendering is.** A publish to a channel with 5,000 subscribers in 4 locales renders 4 times when `varies` is precise, and 5,000 times when it isn't.
- **Channel backend:** one `INCR` and one append per publish. This is well within a single Redis. Every SDK ships a `RedisBackend` for this; the in-process `MemoryBackend` suits a single stream instance. See [deployment](deployment.md).

The design keeps the shape linear: doubling clients means doubling request-tier instances and stream connections, never coordination between instances. The things that don't scale linearly, synchronized reconnects and fan-out rendering, each have a specific rule above.

## Budgets

The reference client is a mid-range Android phone running Hermes. Server figures exclude your own data access. The [benchmarks](benchmarks.md) show measured results.

| Area | Measure | Target |
|---|---|---|
| Client | Parse and load a 2,000-node document | < 30 ms |
| Client | Apply a 100-op batch to a 2,000-node tree | < 2 ms |
| Client | Apply a 1,000-op batch (the per-batch limit) | < 16 ms (one frame) |
| Client | Keystroke in a bound `TextField` to its re-render | < 4 ms, re-rendering only nodes that read the key |
| Client | Retained memory for a 10,000-node live tree | < 20 MB |
| Web client | Main chunk of `@viewdat/client` with `catalog.client.json`, gzipped | < 19.5 KiB, no zod |
| Web client | Hydration script of a server-rendered page: `@viewdat/react-dom`, std's components and theme, `catalog.client.json`, gzipped, without React | < 42 KiB, no zod |
| Web client | Late-hydration loader (`hydrateOn`), gzipped | < 450 B, nothing else |
| Server SDK | Encode and version-check a 2,000-node document | < 2 ms (TS, Rust), < 5 ms (Python) |
| Server SDK | Per-event overhead: routing, args validation, encoding | < 0.25 ms |
| Stream tier | Idle connection memory | < 50 KB |
| Stream tier | Connections per process | ≥ 10,000 |
| Stream tier | Publish to delivery for 5,000 subscribers in one variant | p99 < 250 ms |
| Stream tier | Restart of one instance holding 5,000 connections | No more than `recoveryWindow`-spread refreshes, and none for channels still within the replay buffer |
| Wire | Typical event response, compressed | < 512 B |

## Rules of thumb for app developers

- **Give sections stable ids and keep them small.** Then every update is a targeted `replace` or `update`, never a re-render of the view.
- **Use `update` for prop-only changes** and `setState` for values shown in several places.
- **Declare `varies`** on channel sections and shareable views. Leave out `user` unless the output really differs per user.
- **Pass data in section params when publishing**, so stream-tier renders don't query your database.
- **Window long lists** on the server, and virtualize them in the registry.
- **Add `etag` version functions** to views that are loaded often and change rarely.
- **Use `debounce` and `latest`** for anything driven by typing, and `drop` for submits.
- **Don't put large blobs in state.** State changes notify by key, but every `send` (and, with offline persistence, every persisted copy) carries the values.

## Measuring

- The client reports every applied batch to `observe`, and reports `tree_large` diagnostics. [Devtools](devtools.md) show them per view.
- SDKs expose metrics: render time per view, section, and event; `viewdat_channel_renders_per_publish`; `304` rate; stream connections; reconnects per second; replay hits and misses. In TypeScript the stream counters come from `app.streamMetrics()` and `stream.onDelivered` ([server guide](server.md#metrics)).
- `pnpm bench:budgets` enforces the budgets in CI, in-process. [`@viewdat/bench`](../../packages/bench/README.md) is the manual benchmark over real sockets ([results](benchmarks.md)).
