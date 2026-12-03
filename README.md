# Viewdat

**Your server owns the views, the mutations, and the live updates. Your app just renders.**

Viewdat is one protocol for everything between your backend and your UI. A view load returns the UI itself, not data for the client to turn into UI. A user action posts an event, and the server answers with the exact changes to make. Live updates arrive as the same kind of changes, pushed on a channel. You don't design a client API, keep a client cache, or write invalidation logic, and web and React Native apps render it all with native components that ship inside the app. Nothing executable is ever downloaded.

**[Documentation](https://jayson-clark.github.io/viewdat/)** · [Getting started](https://jayson-clark.github.io/viewdat/guide/getting-started) · [Spec](https://jayson-clark.github.io/viewdat/spec/protocol) · [Contributing](CONTRIBUTING.md)

```
 ┌───────────── Server (any language) ─────────────┐        ┌──────────── Client (web / React Native) ─────────────┐
 │                                                 │  load  │                                                      │
 │  view("/cart")      ──▶  Document (UI tree)     │ ─────▶ │  Registry: "Button" → <Button/>, "Stack" → <Stack/>  │
 │  event("cart.remove") ──▶  [ops]                │ ◀────▶ │  State map, action dispatcher, op applier            │
 │  publish("order/881") ──▶  [ops], pushed        │ ─────▶ │                                                      │
 │                                                 │        │                                                      │
 └─────────────────────────────────────────────────┘        └──────────────────────────────────────────────────────┘
                          ▲                                                             ▲
                          └────────────── catalog.json (shared contract) ───────────────┘
```

## What it replaces

Most apps build three layers between the server and the view, and keep them in sync by hand:

| You'd usually build | With Viewdat |
|---|---|
| **Read endpoints** that return data, plus client code that turns data into views | A **view** handler returns the UI tree directly |
| **Write endpoints**, plus a client cache (React Query, Redux) and invalidation or refetch logic | An **event** handler does the work and returns the ops that update the view |
| **A realtime layer** (sockets, Pusher) and client code to merge pushed data into state | **Channels** push op batches with ordering, gap recovery, and fan-out across instances |

All three speak the same format: a document once, then ops. The client has no data layer to keep consistent, because it never holds data apart from the UI.

What Viewdat doesn't replace is a **data API**. Partner integrations, webhooks, other clients, and features that need raw data on the device (offline sync, search over large datasets, charts) still want one. Components in your registry are ordinary app code, so one can call it while the rest of the view stays server-driven. Your Viewdat handlers sit at the edge, calling your database and services like any API layer would.

## Why

- **No client API to design.** No endpoints to version for the app, no response shapes to keep in step with the client, no client cache to invalidate. A feature is a view handler and its event handlers, in one place on the server.
- **Ship UI without shipping a binary.** Change layouts, copy, flows, experiments, and personalization from the server.
- **App Store friendly by construction.** The client is a renderer. It never runs downloaded code, and every component and action it can run is compiled in.
- **Any backend language.** The protocol is plain JSON with a JSON Schema and conformance fixtures. Official SDKs cover TypeScript, Python, and Rust.
- **Web and React Native are both first-class.** One catalog, two registries, identical behavior.
- **Efficient by default.** After the first load, every update is a minimal list of ops applied to the existing tree.
- **Instant where it can be.** An action can carry an optimistic preview the server wrote when it rendered it. The client shows it at once, keeps it on top of live updates, and swaps in the server's response when it arrives. No rollback code on either side.
- **Production-shaped.** Streams scale across instances on Redis, args can be sealed against tampering, and the client prefetches, persists offline views, animates ops, and renders on the server.

## A taste

**Server** (Python here; TypeScript and Rust look the same):

```python
cart = app.route("/cart")

@cart.view
async def cart_view(ctx):
    items = await load_cart(ctx.user)
    return Document(
        root=Stack(gap="md", children=[
            cart_items(items),
            TextField(value=state("promo"), placeholder="Promo code"),
            Button(label="Apply", busy=state("applying"),
                   on_press=server("cart.applyPromo", send=["promo"], pending="applying")),
            cart_total(items),
        ]),
        state={"promo": "", "applying": False},
    )

@cart.event("cart.applyPromo", state=PromoState)
async def apply_promo(ctx, args):
    items = await apply_code(ctx.user, ctx.state.promo)
    return [ops.replace(cart_total(items)), {"do": "toast.show", "text": "Promo applied"}]
```

**Client** (web or React Native):

```tsx
<ViewdatProvider client={client} registry={registry} actions={appActions}>
  <ViewdatView path="/cart" />
</ViewdatProvider>
```

## Try it

```sh
pnpm install
pnpm build
pnpm --parallel --filter @example/server --filter @example/web dev
```

Open <http://localhost:5173>. The [getting started guide](docs/guide/getting-started.md) walks through changing a view, adding a component, and installing the packages in your own app.

## Packages

| Package | |
|---|---|
| [`@viewdat/catalog`](packages/catalog) | `defineCatalog`, export to `catalog.json`, compatibility checks |
| [`@viewdat/std`](packages/std) | Ready-made components (layout, text, images, buttons, inputs) for web and React Native |
| [`@viewdat/client`](packages/client) | View store, op applier, dispatcher, HTTP transport, channels, prefetch, offline persistence |
| [`@viewdat/react`](packages/react), [`react-dom`](packages/react-dom), [`react-native`](packages/react-native) | Renderer, registries, navigation adapters, SSR, animation |
| [`@viewdat/server`](sdks/typescript) | TypeScript server SDK |
| [`viewdat` (Python)](sdks/python) | Python server SDK (ASGI; FastAPI or Starlette) |
| [`viewdat` (Rust)](sdks/rust) | Rust server SDK (axum) |
| [`@viewdat/cli`](packages/cli) | `viewdat gen`, `check`, `compat`, `export`, `devtools` |
| [`@viewdat/devtools`](packages/devtools) | Dev-only client bridge and the devtools web app |
| [`@viewdat/protocol`](packages/protocol) | Wire types |

## License

[MIT](LICENSE)
