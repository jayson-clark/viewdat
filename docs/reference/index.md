# API reference

Everything each package exports, generated from the code's doc comments. The [guides](../guide/overview.md) explain how the parts fit together, the [spec](../../spec/protocol.md) says exactly what the protocol does, and [Packages](../guide/packages.md) says which package and entry point to import where.

- **[TypeScript](typescript/index.md):** an index per entry point, named the way you import it (`@viewdat/catalog/runtime`), listing each export with its summary, functions first; each function, class, and interface has its own page. Clients, React bindings, std, the server SDK, the CLI, and devtools, grouped by package in the sidebar.
- **[Python](python/index.md):** a page per module (the `viewdat` package and its public submodules), with an index at the top.
- **[Rust](https://docs.rs/viewdat):** on docs.rs, with every feature.

The TypeScript and Python pages are generated when the site is built (`pnpm docs:build`, or `pnpm --filter @viewdat/docs reference` alone), so they always match the code on `main`. Every exported name has a doc comment: the docs build fails on one that doesn't, and so does the Rust build (`missing_docs`).
