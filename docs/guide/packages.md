# Packages

Every package and entry point, what it's for, and where it runs. Each one has an [API reference](../reference/index.md) page listing everything it exports.

**The rule that matters most for bundle size:** client code imports the catalog as `catalog.client.json` (`viewdat export --client`), through `catalogFromJson` from `@viewdat/catalog/runtime`, and never the TypeScript catalog or the `@viewdat/catalog` root, which bring zod with them ([bundle size](client.md#bundle-size)).

## Shared

| Import | Runs in | For |
|---|---|---|
| `@viewdat/protocol` | anywhere | The protocol's types and constants: documents, nodes, ops, actions, and the wire version. |
| `@viewdat/catalog` | build tools, servers, tests | Defining a catalog with zod (`defineCatalog`, `component`, `action`, `token`) and exporting `catalog.json`. Brings zod. |
| `@viewdat/catalog/runtime` | clients, servers | Everything a client needs from a catalog, without zod: `catalogFromJson`, `defineTheme`, compatibility checks, breakpoint helpers. |
| `@viewdat/std` | build tools, servers | The standard catalog, to include in yours, and its value schemas. Brings zod. |
| `@viewdat/std/client` | clients | std's default theme, breakpoints, and media helpers, without zod. |

## Clients

| Import | Runs in | For |
|---|---|---|
| `@viewdat/client` | browser, React Native | The client core: views, the store, op application, actions, refreshes, prefetching, channels. Used through the React packages. |
| `@viewdat/client/persistence` | browser, React Native | Offline storage adapters: `webStoragePersistence`, `memoryPersistence`. |
| `@viewdat/react` | browser, React Native | React bindings: provider, `ViewdatView`, registries, app actions. Re-exported by both platform packages. |
| `@viewdat/react/editor` | browser | Rendering and editing documents in a visual editor ([editors](editors.md)). |
| `@viewdat/react-dom` | browser | The web platform: `createClient` (web), `ViewdatProvider`, `readDocumentScript`, head tags, dialogs. |
| `@viewdat/react-dom/server` | Node (server rendering) | `renderDocumentToString`, `renderDocumentToStream`, `documentScript`, `headTags` ([server rendering](client.md#server-rendering)), and the render worker for servers in other languages (`createRenderWorker`, `serveRenderWorker`). |
| `@viewdat/react-dom/react-router` | browser | The React Router adapter and `ViewdatRouteScreen`. |
| `@viewdat/react-dom/next` | browser, Next.js server | The Next.js App Router adapter and `ViewdatRouteScreen`. |
| `@viewdat/react-dom/animate` | browser | View Transitions for `animate` hints. |
| `@viewdat/react-dom/loader` | browser | `hydrateOn`: load the client on the first interaction, when idle, or when the page scrolls into view ([pages that need no client](client.md#pages-that-need-no-client)). |
| `@viewdat/react-dom/testing` | tests | `renderMatrix`: a document's server HTML at every width, environment, and theme, for snapshot tests. |
| `@viewdat/react-native` | React Native | The native platform: `createClient` (native), provider, `asyncStoragePersistence`. |
| `@viewdat/react-native/expo-router` | React Native | The Expo Router adapter. |
| `@viewdat/react-native/react-navigation` | React Native | The React Navigation adapter. |
| `@viewdat/react-native/animate` | React Native | Layout animations for `animate` hints. |
| `@viewdat/react-native/testing` | tests | `renderMatrixNative`: a document rendered at every width, environment, and theme, with the test renderer you pass. |
| `@viewdat/std/web` | browser, Node (server rendering) | std's web components (`stdComponents`, `createStdRegistry`). |
| `@viewdat/std/native` | React Native | std's React Native components. |

## Servers

| Import | Runs in | For |
|---|---|---|
| `@viewdat/server` | Node 22+, Bun, Deno | The TypeScript server SDK: `createApp`, builders, `ops`, sections, themes ([server guide](server.md)). |
| `@viewdat/server/node` | Node | Serving an app with `node:http`. |
| `@viewdat/server/channels` | servers | For writing a channel backend (Postgres, NATS, ...): the `ChannelBackend` contract and the in-memory backend. |
| `@viewdat/server/redis` | servers | The Redis channel backend ([deployment](deployment.md#redis)). |
| `@viewdat/server/testing` | tests | Loading views, sending events, and opening streams in-process. |
| `viewdat` (PyPI) | Python | The Python server SDK, with `viewdat.ops`, `viewdat.channels`, `viewdat.remote`, `viewdat.testing`, `viewdat.redis`, `viewdat.render_worker` (HTML pages from the render worker), and `viewdat.codegen` (what generated builders import). |
| `viewdat` (crates.io) | Rust | The Rust server SDK ([docs.rs](https://docs.rs/viewdat)). Feature `render-worker` adds `viewdat::render_worker`. |

## Tools

| Import | Runs in | For |
|---|---|---|
| `@viewdat/cli` | your machine, CI | The `viewdat` command (and `main`, `loadCatalog` to run it from code): `export`, `check`, `compat`, `gen` for Python and Rust, `sections export`, `devtools`, `snapshot` (documents to bundle with an app), `render-worker init`. |
| `@viewdat/devtools/bridge` | browser, React Native (development) | `connectDevtools(client)`, a no-op in production builds ([devtools](devtools.md)). |
| `@viewdat/devtools/server` | your machine | `startDevtoolsServer`, which `viewdat devtools` runs. |
