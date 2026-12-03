# Development setup

## Prerequisites

- **Node.js 22 or newer** and **pnpm**. Run `corepack enable` and the version in the root `package.json`'s `packageManager` field is picked up.
- For the Python SDK: **Python 3.12+** and [uv](https://docs.astral.sh/uv/).
- For the Rust SDK: a stable **Rust** toolchain at or above the `rust-version` in [`sdks/rust/Cargo.toml`](../../sdks/rust/Cargo.toml).
- Optional: **Redis 7+** (or Valkey) for the Redis backend tests, and Docker to run it.

## Build

```sh
git clone https://github.com/jayson-clark/viewdat.git
cd viewdat
pnpm install
pnpm build            # every TypeScript package
```

`pnpm build` runs `tsc -b` over the packages and the TypeScript SDK. Python and Rust need no build step: `uv run` and `cargo` handle them.

## Run the examples

```sh
pnpm --parallel --filter @example/server --filter @example/web dev
```

The TypeScript server runs on <http://localhost:8787> and the web client on <http://localhost:5173>. The same app is served by the Python server (port 8788) and the Rust server (port 8789):

```sh
cd examples/server-python && uv run python -m app
cd examples/server-rust && cargo run
cd examples/web && VITE_VIEWDAT_URL=http://localhost:8788 npx vite --port 5174
```

The native client runs in Expo; see [`examples/native`](../../examples/native/README.md).

## Lint and format

```sh
pnpm lint                                   # Biome (TypeScript, JavaScript)
cd sdks/python && uv run ruff check && uv run ruff format --check && uv run pyright
cd sdks/rust && cargo clippy --all-features --all-targets -- -D warnings && cargo fmt --check
```

## Work on the docs

```sh
pnpm docs:dev         # http://localhost:5173/viewdat/
```

See [Documentation](docs.md) for how the site is organized.
