# Architecture

## Packages

```
spec/                         The protocol: prose, JSON Schemas, conformance fixtures

── TypeScript (npm) ───────────────────────────────────────────────────────────
@viewdat/protocol              Wire types, checked against spec/schema in tests. Zero dependencies.
@viewdat/catalog               defineCatalog / component / action / token; JSON export
@viewdat/client                Framework-agnostic runtime: view store, op applier,
                              state, action dispatcher, transport, channels,
                              prefetch cache, offline persistence, observe()
@viewdat/react                 React bindings shared by web and native
@viewdat/react-dom             Web entry: React Router and Next.js adapters, dialog/sheet presenter,
                              SSR (`/server`), view-transition animation (`/animate`)
@viewdat/react-native          RN entry: Expo Router and React Navigation adapters, modal/sheet
                              presentation, LayoutAnimation (`/animate`), AsyncStorage persistence
@viewdat/server                TypeScript server SDK (JSX builders, router, Fetch and Node adapters,
                              Redis backend, sealed args, CORS, sections endpoints, test helpers)
@viewdat/cli                   `viewdat` CLI: catalog export, check and compat, codegen (`viewdat gen`),
                              `sections export`, `devtools`
@viewdat/devtools              Dev-only bridge for the client (`/bridge`) and the local web UI server (`/server`)
@viewdat/conformance           Fixture runner for @viewdat/client (not published)

── Other languages ─────────────────────────────────────────────────────────────
viewdat (PyPI)                 Python server SDK (ASGI app; mounts in FastAPI/Starlette)
viewdat (crates.io)            Rust server SDK (axum adapter)
```

Dependency direction:

```
protocol ◀── catalog ◀── client ◀── react ◀── react-dom
    ▲            ▲                       ◀── react-native
    └────────────┴──── server
```

`@viewdat/client` doesn't depend on React, so a Vue, Solid, or native Swift/Kotlin client is a new binding layer, not a rewrite. Native clients would reimplement `client` against the same conformance fixtures.

## The contract flow

```
           ┌────────────── catalog.ts (TypeScript, owned by app/design-system team) ──────────────┐
           │                                                                                       │
     typed registries                                                                    viewdat export
   (web + RN, compile-time                                                                         │
    completeness check)                                                                     catalog.json
           │                                                          ┌────────────────────┼──────────────────┐
           ▼                                                          ▼                    ▼                  ▼
   client bundle  ◀──── Viewdat-Catalog: shop@1 ─────▶     TS server (imports)   viewdat gen --lang python   viewdat gen --lang rust
                                                                                   typed builders          typed builders
```

The catalog is written by the people who implement components, and those components always live in TypeScript clients. That's why the catalog is defined in TypeScript and exported for everyone else.

## View lifecycle

```
mount(path)
  │
  ├─ GET {baseUrl}{path} ──▶ Document ──▶ ViewStore.load(doc)
  │                                         • build id index
  │                                         • init state from doc.state
  │                                         • subscribe to doc.channels
  │
  ├─ render: Renderer walks tree → registry[type] → platform component
  │          (references resolved per node; each node subscribes to its own slice)
  │
  ├─ user event ──▶ dispatcher
  │      ├─ local built-in   → setState / toggleState / apply / navigate / ...
  │      ├─ app action       → app-registered handler
  │      └─ server           → POST {path} {event,args,state,section} ──▶ batch ──▶ ViewStore.apply(batch)
  │                            (concurrency scoped by event + concurrencyKey)
  │
  ├─ channel message ──▶ ViewStore.apply(batch)  (tolerant of missing targets;
  │                      already expanded for this connection's locale/catalog/user)
  │
  ├─ invalid batch / seq gap / 409 ──▶ recovery refresh (new document; bound input kept)
  ├─ refresh op/action ──▶ explicit refresh (new document; only `keep` keys kept)
  │
unmount → unsubscribe channels, drop state
```

## ViewStore: the core data structure

The client core is a small store with three pieces of state per view:

| Piece | Structure | Why |
|---|---|---|
| Tree | Immutable nodes with structural sharing | An op touches only its target and ancestors, and unchanged subtrees keep referential identity, so memoized renders skip them. |
| Index | `Map<id, { node, parentId, slot }>` | O(1) op targeting. Updated incrementally by each op. |
| State | `Map<key, value>` plus per-key subscribers | A state change re-renders only nodes whose references read that key. |

`apply(batch)` runs against a draft. If every op succeeds, it commits once and notifies subscribers once. If any op fails, the draft is thrown away. That is the atomicity guarantee from the protocol, implemented with copy-on-write.

**Each node is copied at most once per batch.** The first op that touches a node copies it and its ancestors into the draft, and later ops in the batch change those copies in place. A batch therefore costs O(nodes touched + their ancestors), not O(ops × siblings): 500 inserts into a 5,000-child list copy that list once.

## Rendering model

- Each node renders through a memoized `NodeRenderer` that subscribes to **its own node** (by id, or by parent for id-less nodes) and **the state keys its references read**, via `useSyncExternalStore`.
- An `update` on one node re-renders that node only. A `setState` re-renders only the nodes that read that key.
- Reconciliation keys are `id` when present, otherwise slot position.
- Components receive already-resolved props, so they never see `$state`.
- Children are passed as elements that haven't mounted, so a list component that virtualizes mounts only the visible rows.

## Client bundle

The client's main chunk holds what every app needs: the store, the dispatcher, and the HTTP transport. The rest loads on demand, so apps that don't use it don't download it: live channels, offline persistence, server themes, and `observe()`. The schema validator is in development builds only, and an app built with `catalog.json` ships no zod. Budget tests enforce the size.

## Navigation

Viewdat doesn't own navigation. It provides adapters:

- **Web:** React Router and the Next.js App Router.
- **React Native:** Expo Router and React Navigation.

A Viewdat view is a route whose component is `<ViewdatView path=... />`. `navigate`/`back` call the adapter. Apps can mix Viewdat views with hand-written native views freely, and `navigate` to a path the app handles natively just works, because the adapter decides.

## Deployment

```
                     ┌──────────── Request tier (stateless) ───────────┐
 clients ── HTTP/2 ─▶│ views · events                                │── publish ──┐
                     │ serverless, edge, or containers; scale by count │             ▼
                     └─────────────────────────────────────────────────┘     ┌──────────────────┐
                                                                             │ Channel backend  │
                     ┌──────────── Stream tier (long-lived) ───────────┐     │     (Redis)      │
 clients ── HTTP/2 ─▶│ /_viewdat/stream · reconnect on new channels    │◀────│ seq, replay buf, │
   (1 conn each)     │ per-subscriber expansion, shared render cache   │     │ render cache     │
                     └─────────────────────────────────────────────────┘     └──────────────────┘
```

- The **request tier** is stateless and runs anywhere, including serverless and edge.
- The **stream tier** holds one idle connection per client app. Async runtimes hold tens of thousands of these per process, so its size is set by fan-out rendering, not by connection count ([streaming §2.7](../../spec/streaming.md#27-deployment)).
- The **channel backend** is the only shared state: per-channel `seq`, the replay buffer, and the shared expansion cache. Neither tier holds per-client state that another instance needs.
- Apps without channels deploy only the request tier.

**Several stream instances need Redis.** The default `MemoryBackend` lives in one process: with it, run the stream tier as a single instance (or route each client's stream requests to one instance), and publish from the same process. With the Redis backend, any number of instances sit behind a plain load balancer with no sticky routing, a stream request can land on any instance, and publishers (request-tier handlers, jobs, webhooks) can be separate processes, or written in another SDK's language. The [deployment guide](deployment.md) covers running it.

## Server SDK architecture

Every SDK has the same five parts:

1. **Builders:** typed constructors for nodes and actions, generated from `catalog.json` (TS imports the catalog directly).
2. **Router:** `view(path)` and `event(path, name)` handlers, plus path params.
3. **Context:** the parsed request (user/auth from the host framework, `client` info from headers including locale and time zone, `state`, `args`), with `ctx.client.supports(...)`.
4. **Expander:** replaces [section references](../../spec/sections.md) with the output of registered section functions, stamps `sectionId` on the `server` actions they contain, and expands published channel batches per subscriber variant.
5. **Encoder:** turns handler results into canonical JSON (default-valued fields omitted) as documents, batches, or NDJSON streams, validating against the client's catalog version in development.

Plus framework adapters, which are thin: Fetch API and Node `http` (TypeScript), ASGI (Python, mountable in FastAPI or Starlette), and axum (Rust).
