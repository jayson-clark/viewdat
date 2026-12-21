# Benchmarks

How Viewdat measures up to its [performance budgets](performance.md#budgets). Every budget passed, for all three server SDKs.

Measured on 3 December 2026 on an Apple M5 Pro (18 cores, 48 GB). The servers ran as real processes over TCP, with the load generator on the same machine. To run it yourself:

```sh
pnpm install && pnpm build
node packages/bench/src/run.mjs      # needs Redis; see packages/bench
pnpm bench:budgets                   # the client numbers
```

## Stream tier

| | TypeScript | Python | Rust |
|---|---:|---:|---:|
| Concurrent SSE connections held | 10,000 | 10,000 | 10,000 |
| Server memory per idle connection | 38.8 KB | 29.8 KB | 36.2 KB |
| The same, with gzip | 43.0 KB | 30.6 KB | 37.6 KB |
| Publish to 5,000 subscribers, p50 | 37 ms | 38 ms | 19 ms |
| Publish to 5,000 subscribers, p99 | 64 ms | 119 ms | 34 ms |

Memory is the growth of the whole process, including the runtime's sockets. Each publish rendered once, and every delivery arrived.

## Restarting an instance

Three TypeScript stream instances shared one Redis behind a round-robin proxy, with 3,000 clients and 10 publishes per second. One instance was killed under load.

- All 1,000 of its clients reconnected within 1.02 s (p50 497 ms), spread out by the jittered backoff.
- Every channel resumed from the replay buffer. No batch was lost or applied twice, and no client had to refresh.
- With the replay buffer cut to 8 batches to force gaps, 263 clients refreshed, spread over the 3 s recovery window. Nothing was lost.

## Request tier

The example servers at 64 connections, in production mode:

| Requests per second | TypeScript | Python | Rust |
|---|---:|---:|---:|
| Load a 3 KB view | 12,638 | 6,396 | 84,200 |
| Load a 10 KB view | 8,643 | 3,936 | 67,304 |
| Small event (like a post) | 26,132 | 17,660 | 138,496 |

TypeScript and Python run one process; Rust uses every core.

## Client

The client core in Node. A phone is slower, and the budgets are set for a mid-range phone.

| | Result | Budget |
|---|---:|---:|
| Parse and load a 2,000-node document | 0.78 ms | 30 ms |
| Apply a 100-op batch | 0.05 ms | 2 ms |
| Apply a 1,000-op batch | 0.38 ms | 16 ms |

## The encoding study

Would a binary encoding beat compressed JSON? CBOR and MessagePack were measured on the example app's documents, events, and channel messages:

- **Size:** about 18% smaller raw, but between 9% larger and 14% smaller than JSON once compressed.
- **Decoding:** about the same as `JSON.parse` in Node, up to 1.7× slower in Chrome, and 6 to 10× slower without a JIT.
- **Encoding:** 2.5 to 4.4× slower.

A custom format did better on size. Built around the app's catalog, with its own compression, it made pages about half the size of today's compressed JSON, and events under a third. It still wasn't worth it:

- **Users wouldn't notice:** typical pages already arrive in the first network round trip.
- **Decoding costs more:** about 1 ms for a page in Node, and over 20 ms without a JIT.
- **Upkeep:** every SDK and client would have to implement the format exactly.

So the protocol uses [JSON](design.md#json-on-the-wire-with-negotiable-encodings).
