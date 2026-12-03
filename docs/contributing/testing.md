# Testing

## The whole suite

```sh
pnpm spec:check         # schemas, fixtures, canonical encoding
pnpm build              # TypeScript build
pnpm typecheck:tests    # type-level tests and the examples
pnpm test               # unit tests + conformance (TypeScript)
pnpm bench:budgets      # performance budgets

pnpm test:python        # Python SDK (or: cd sdks/python && uv run pytest -q)
pnpm test:rust          # Rust SDK (or: cd sdks/rust && cargo test --all-features)

cd examples/server-python && uv run pytest -q
cd examples/server-rust && cargo test
```

CI runs all of this, plus the npm package checks (pack, publint, Are the Types Wrong, an install smoke test), the Expo export for iOS and Android, the Rust MSRV and no-default-features builds, and the web end-to-end test against all three servers.

## Conformance

The fixtures in [`spec/conformance/fixtures`](../../spec/conformance/fixtures) are the contract every implementation passes: the TypeScript client core through [`@viewdat/conformance`](../../packages/conformance/README.md), and each server SDK through its own runner (`sdks/python/tests/test_conformance_*.py`, `sdks/rust/tests/*.rs`, and the TypeScript SDK's tests). The fixture formats are in the [conformance suite](../../spec/conformance/README.md).

When two implementations disagree, the spec decides. Fix the implementation, or, if the spec is ambiguous, clarify the spec and add a fixture.

## Redis

The Redis channel backend ([streaming Appendix A](../../spec/streaming.md#appendix-a-redis-channel-backend)) is tested against a real Redis (7 or later, or Valkey). Those tests skip silently when `REDIS_URL` isn't set. Run one and point the suites at it:

```sh
docker run --rm -d -p 6379:6379 redis:8     # or any local redis-server
export REDIS_URL=redis://127.0.0.1:6379
pnpm vitest run redis                       # TypeScript
cd sdks/python && uv run pytest -q tests/test_redis.py
cd sdks/rust && cargo test --all-features --test redis
```

Every test uses its own random key prefix and deletes only its own keys, so a shared Redis is fine.

## Cross-SDK interop

`pnpm test:interop` starts one server per SDK (TypeScript, Python, Rust) on one Redis and a random key prefix, and checks every ordered pair: what one SDK publishes reaches a client of another with the same bytes and seqs, replay works across SDKs, expansions are rendered once per variant for the whole tier, and a sealed action from one SDK opens on another. It needs `pnpm build`, uv, a Rust toolchain, and `REDIS_URL` (default `redis://127.0.0.1:6379`).

The harness is in [`scripts/interop/`](../../scripts/interop): one driver (`run.mjs`) and one small app per SDK (`ts-app.mjs`, `py_app.py`, and [`sdks/rust/examples/interop.rs`](../../sdks/rust/examples/interop.rs)). Change the apps together: they share one contract, described at the top of `run.mjs`.

## End to end

`node examples/web/scripts/e2e.mjs` drives the web example in headless Chrome. It needs a server and the web client running (see [Development setup](development.md#run-the-examples)); the [Rust example README](../../examples/server-rust/README.md) shows the flags for other ports.

## Performance

`pnpm bench:budgets` runs the enforced, in-process budgets (`*.budget.test.ts`, plus each SDK's own budget tests). They scale by machine speed, and each also fails when it gets much slower than its recorded baseline; if a deliberate change moves a result, record the new baseline in the test. [`@viewdat/bench`](../../packages/bench/README.md) is the manual benchmark over real sockets behind the published [results](../guide/benchmarks.md). It never runs in CI.
