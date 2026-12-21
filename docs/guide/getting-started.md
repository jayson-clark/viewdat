# Getting started

Viewdat has three parts: a **catalog** shared by everything, a **server** that describes views, and a **client** that renders them. This page runs the example app, then shows what each part looks like in your own project.

## Run the example

You need Node.js 22 or newer and pnpm (`corepack enable`).

```sh
git clone https://github.com/jayson-clark/viewdat.git
cd viewdat
pnpm install
pnpm build
pnpm --parallel --filter @example/server --filter @example/web dev
```

Open <http://localhost:5173>. The TypeScript server runs on `:8787` and the web client on `:5173`. The same app is also served by a [Python server](../../examples/server-python/README.md) and a [Rust server](../../examples/server-rust/README.md), and the [native client](../../examples/native/README.md) runs in Expo.

**Change a view.** The server describes every view, and the client renders it with no change. In [`examples/server/src/app.tsx`](../../examples/server/src/app.tsx), edit the rows of the `/size-guide` view and save (the dev server restarts), then open <http://localhost:5173/size-guide>.

**Add a component.** The catalog ([`examples/catalog/src/catalog.ts`](../../examples/catalog/src/catalog.ts)) is the contract between server and client. Add a component there:

```ts
Chip: component({ props: z.object({ label: z.string(), tone: token("tone").optional() }), events: ["press"] }),
```

Implement it in the web registry ([`examples/web/src/registry.tsx`](../../examples/web/src/registry.tsx)); the types fail until you do. Then export the catalog and use the component in a view as `<Chip label="New" />`:

```sh
pnpm --filter @example/catalog export       # viewdat export: catalog.json for servers, catalog.client.json for clients
```

**Generate builders for Python or Rust** (the TypeScript SDK imports the catalog directly):

```sh
cd examples/catalog
pnpm exec viewdat gen catalog.json --out ../server-python/app/components.py   # --lang is inferred from .py / .rs
pnpm exec viewdat gen catalog.json --out ../server-rust/src/components.rs
```

## Install

Pick the packages for your platform and server language. Every package shares one version.

::: code-group

```sh [Catalog and CLI]
npm install @viewdat/catalog zod
npm install -D @viewdat/cli
```

```sh [Web client]
npm install @viewdat/client @viewdat/react @viewdat/react-dom
```

```sh [React Native client]
npm install @viewdat/client @viewdat/react @viewdat/react-native
```

```sh [TypeScript server]
npm install @viewdat/server
```

```sh [Python server]
pip install viewdat            # or: uv add viewdat; viewdat[redis] for the Redis backend
```

```sh [Rust server]
cargo add viewdat --features axum
```

:::

[Packages](packages.md) lists every package and entry point, and where each one runs. The [API reference](../reference/index.md) lists what each exports.

## The three parts

**Catalog** (TypeScript, shared by every client and exported for every server):

```ts
export const catalog = defineCatalog({
  name: "shop",
  version: 1,
  tokens: { space: ["none", "xs", "sm", "md", "lg", "xl"], tone: ["neutral", "primary", "danger"] },
  components: {
    Stack: component({ props: z.object({ gap: token("space").optional() }), children: true }),
    Text: component({ props: z.object({ text: z.string(), tone: token("tone").optional() }) }),
    Button: component({ props: z.object({ label: z.string(), busy: z.boolean().optional() }), events: ["press"] }),
    TextField: component({ props: z.object({ value: z.string(), placeholder: z.string().optional() }), bindable: ["value"] }),
  },
  actions: {
    "toast.show": action({ params: z.object({ text: z.string() }) }),
  },
});
```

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

## Guard changes in CI

Once your app has shipped, bump `version` when you add to the catalog and give the additions that `since`. `viewdat check catalog.json` validates one catalog, and `viewdat compat old.json new.json` fails on a breaking change, so an app version already in users' hands never receives a view it can't render ([catalogs](catalogs.md#versioning-and-compatibility)).

## Next steps

- [Catalogs](catalogs.md): components, actions, tokens, and versioning.
- [Interactivity](interactivity.md): state, actions, server events, and ops, with worked examples.
- [Server SDKs](server.md) and the [client](client.md).
- [Deployment](deployment.md) when you're ready for production.
