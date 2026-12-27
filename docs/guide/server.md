# Server SDKs

Any language can serve Viewdat, because the protocol is plain JSON. There are three official SDKs:

| Language | Package | Builders | Runs on |
|---|---|---|---|
| [TypeScript](../../sdks/typescript/README.md) | `@viewdat/server` | JSX (no React) or functions, typed from the catalog | Node 22+, Bun, Deno |
| [Python](../../sdks/python/README.md) | `viewdat` | Generated with `viewdat gen` | FastAPI, Starlette, any ASGI server |
| [Rust](../../sdks/rust/README.md) | `viewdat` | Generated with `viewdat gen` | axum, or any framework that uses `http::Request` |

They have the same features and pass the same [conformance suite](../../spec/conformance/README.md). This page covers what they share. Each README covers installation, a first server, and what is specific to the language.

Names on this page are the TypeScript ones. Python and Rust use snake_case. Durations are milliseconds in TypeScript, seconds in Python, and `Duration` in Rust.

## TypeScript

A cart view, with state, two events, and sections. JSX needs [two lines in `tsconfig.json`](../../sdks/typescript/README.md#jsx).

```tsx
import { createApp, components, event, server, state, ops } from "@viewdat/server";
import { catalog } from "@shop/ui-catalog";
import { z } from "zod";

const { Stack, Text, Button, TextField, List, ListItem, action } = components(catalog);   // typed from your catalog

export const app = createApp({ catalog, auth: (req) => sessions.user(req) });   // types ctx.user

// Sections: each owns one id and can be rendered again on its own.
const CartItems = (cart: Cart) => (
  <List id="cart-items" slots={{ empty: <Text text="Your cart is empty" /> }}>
    {cart.items.map((i) => (
      <ListItem id={`item-${i.sku}`} title={i.name} subtitle={money(i.price)}>
        <Button
          label="Remove"
          onPress={server("cart.remove", {
            args: { sku: i.sku },
            concurrency: "drop",
            concurrencyKey: `remove-${i.sku}`,
            optimistic: [ops.remove(`item-${i.sku}`, { animate: true })],
          })}
        />
      </ListItem>
    ))}
  </List>
);

const CartTotal = (cart: Cart) => <Text id="cart-total" variant="title" text={money(cart.total)} />;

app.view("/cart", {
  render: async (ctx) => {
    const cart = await carts.get(ctx.user.id);
    return {
      root: (
        <Stack gap="md" padding="lg">
          {CartItems(cart)}
          <TextField value={state("promo")} placeholder="Promo code" />
          <Button label="Apply" busy={state("applying")} onPress={server("cart.applyPromo", { send: ["promo"], pending: "applying" })} />
          <Text id="promo-error" text="" />
          {CartTotal(cart)}
        </Stack>
      ),
      state: { promo: "", applying: false },
      meta: { title: "Cart" },
    };
  },
  events: {
    "cart.remove": event({
      args: z.object({ sku: z.string() }),
      handler: async (ctx, { sku }) => {
        const cart = await carts.removeItem(ctx.user.id, sku);       // authorizes by user
        return [
          cart.items.length ? ops.remove(`item-${sku}`, { ifExists: true }) : ops.replace(CartItems(cart)),
          ops.replace(CartTotal(cart)),
          action("toast.show", { text: "Removed" }),
        ];
      },
    }),
    "cart.applyPromo": event({
      state: z.object({ promo: z.string() }),
      handler: async (ctx) => {
        const result = await carts.applyPromo(ctx.user.id, ctx.state.promo);
        if (!result.ok) return [ops.replace(<Text id="promo-error" tone="danger" text={result.message} />)];
        return [ops.replace(<Text id="promo-error" text="" />), ops.replace(CartTotal(result.cart)), ops.setState({ promo: "" })];
      },
    }),
  },
});

await app.serve();     // Bun, Deno: export default app.fetch
```

## Python

The same view, without the promo code:

```python
from pydantic import BaseModel
from viewdat import App, Document, ops, server
from ui.components import CATALOG, Button, List, ListItem, Stack, Text, toast_show   # viewdat gen

app = App(catalog=CATALOG, auth=lambda request: sessions.user(request))

def cart_items(cart):
    return List(id="cart-items", slots={"empty": [Text(text="Your cart is empty")]}, children=[
        ListItem(id=f"item-{i.sku}", title=i.name, subtitle=money(i.price), children=[
            Button(label="Remove",
                   on_press=server("cart.remove", args={"sku": i.sku}, concurrency="drop",
                                   concurrency_key=f"remove-{i.sku}",
                                   optimistic=[ops.remove(f"item-{i.sku}", animate=True)])),
        ]) for i in cart.items
    ])

def cart_total(cart):
    return Text(id="cart-total", variant="title", text=money(cart.total))

cart = app.route("/cart")

@cart.view
async def cart_view(ctx):
    cart = await carts.get(ctx.user.id)
    return Document(
        root=Stack(gap="md", padding="lg", children=[cart_items(cart), cart_total(cart)]),
        meta={"title": "Cart"},
    )

class RemoveArgs(BaseModel):
    sku: str

@cart.event("cart.remove")
async def remove(ctx, args: RemoveArgs):
    cart = await carts.remove_item(ctx.user.id, args.sku)
    return [
        ops.remove(f"item-{args.sku}", if_exists=True) if cart.items else ops.replace(cart_items(cart)),
        ops.replace(cart_total(cart)),
        toast_show(text="Removed"),
    ]

app.serve()     # or mount app.asgi() in FastAPI or Starlette
```

## Rust

```rust
use crate::ui::components::*;     // viewdat gen
use viewdat::{App, Ctx, Document, Error, Node, Op, Route, ops};

struct User { id: String }
viewdat::impl_viewdat_user!(User, id);     // `ctx.identity()?` reads the user's id

fn cart_total(cart: &Cart) -> Node {
    Text::new(money(cart.total)).id("cart-total").variant(TextStyle::Title).into()
}

async fn cart_view(ctx: Ctx) -> viewdat::Result<Document> {
    let cart = carts::get(ctx.identity()?).await?;
    Ok(Document::new(
        Stack::new().gap(Space::Md).padding(Space::Lg)
            .child(cart_items(&cart))
            .child(cart_total(&cart)),
    ).with_meta("title", "Cart"))
}

#[derive(serde::Deserialize)]
struct RemoveArgs { sku: String }

async fn remove(ctx: Ctx, args: RemoveArgs) -> viewdat::Result<Vec<Op>> {
    let cart = carts::remove_item(ctx.identity()?, &args.sku).await?;
    Ok(ops![
        ops::remove(format!("item-{}", args.sku)).if_exists(),
        ops::replace(cart_total(&cart)),
        ToastShow::new("Removed"),
    ])
}

App::new(catalog())
    .auth(|ctx: Ctx| async move { sessions::user(ctx.headers()).await.ok_or_else(Error::unauthorized) })
    .view("/cart", Route::new(cart_view).event("cart.remove", remove))
    .serve()
    .await?;
```

## Views and events

- **A view's events answer only at that view's path.** A global event (`app.event("recs.dismiss", ...)`) answers on every path, and its name must contain a dot. A view's own event wins over a global one of the same name. Where several patterns match a path, only the [most specific](#paths) one's events answer there.
- **A view returns** its `root`, and optionally `state`, `meta`, `channels`, a `theme`, and `options`: `refreshOnFocus` reloads it when the user comes back, and `offline` keeps a copy on the device. `offline: "first"` also opens that copy at once next time, online too, and then reloads it ([client](client.md#offline)): use it for views that are the same for everyone or change slowly. In Python, the options are arguments of `Document` (`offline="first"`); in Rust, `.with_refresh_on_focus()`, `.with_offline()`, and `.with_offline_first()`.
- **An event handler returns a list** of ops, and actions for the client to run after them. Any action works except `server`. `publish` and an error's `ops` take the same list.
- **Input is validated first.** Args and state are checked against their schemas, with no type coercion. A mismatch is `400 invalid_args` or `400 invalid_state`.
- **`ctx`** has the request, path params, `user` (from your `auth` hook), and `client`: protocol, catalog version, platform, app version, `locale`, `timezone`, and `supports(name)`. Event handlers also get `ctx.state`, and `ctx.sectionId` when the event came from inside a section.
- **The server does all localization**, from `ctx.client.locale` and `ctx.client.timezone`.

Three details in the cart example come from the server being stateless:

- **`concurrencyKey`.** Concurrency is scoped per event name. Without the key, `drop` on one row would swallow taps on every other row while a request is in flight.
- **`optimistic`.** The row disappears as soon as the user taps. The client takes the preview back when the response arrives, so the handler still returns the removal ([protocol §7.3.2](../../spec/protocol.md#732-optimistic-ops)).
- **`ifExists`.** The row may already be gone, removed from another device. Without `ifExists`, the missing target fails the batch and forces a refresh.

To fail a request on purpose, throw a `ViewdatError` (`viewdat::Error` in Rust) with a code, a status, and optional recovery ops:

```ts
throw new ViewdatError("cart.not_found", { status: 404, ops: [refresh()] });
```

### Paths

A view path is literal segments and `:name` params: `/orders/:id`. The last segment may be a **rest segment**, `:name*`, which takes every remaining segment, or none: `/docs/:path*` matches `/docs`, `/docs/forms`, and `/docs/guide/forms`, with `path` set to `""`, `"forms"`, and `"guide/forms"`.

A request goes to the most specific view, whatever the order you registered them in: segment by segment, a literal beats a param, and a param beats a rest segment. So `/docs/intro` and `/docs/:slug` are tried before `/docs/:path*`. A view at `/:path*` gets every path no other view matches, which is how a CMS serves pages it looks up by path. It throws `not_found` for paths it doesn't know:

::: code-group

```ts [TypeScript]
app.view("/:path*", async (ctx, { path }) => {
  const page = await cms.page(path);
  if (!page) throw new ViewdatError("not_found", { status: 404 });
  return page.document;
});
```

```python [Python]
@app.route("/:path*").view
async def page(ctx, path: str):
    found = await cms.page(path)
    if found is None:
        raise ViewdatError("not_found", status=404)
    return found.document
```

```rust [Rust]
let app = app.view("/:path*", |ctx: Ctx| async move {
    let page = cms::page(ctx.param("path").unwrap_or("")).await?;
    page.map(|p| p.document).ok_or_else(|| Error::new("not_found").with_status(404))
});
```

:::

Nothing changes on the client: the router's catch-all route ([Navigation](client.md#navigation)) already hands every path to the server.

**Several sites from one server.** Routing ignores the `Host` header. To serve different views per host, run one app per site and choose between them in your framework, before Viewdat sees the request (Hono's `app.route` per host, a Starlette `Host` route, an axum `Router` per host). Each app has its own views, sections, and catalog.

### Retried events

Clients retry an event when the network fails, with the same `Viewdat-Idempotency-Key`. To keep a retry from running the handler twice, pass a `dedupe` store with `get` and `set` methods that remembers responses by key. Scope the keys by user, because they come from clients.

A retry that arrives while the first attempt is running waits for its result, but only on the same instance. With several instances, make `get` claim the key atomically (Redis `SET NX`, a unique row), or make the handler idempotent.

### Caching

Every document gets an `ETag`, so an unchanged view is answered with `304`. A view can declare more:

```ts
app.view("/guide", {
  version: () => guides.updatedAt(),       // a cheap read; a match answers 304 before rendering
  varies: ["locale", "catalog"],           // what the output depends on
  cache: "public, max-age=300",            // Cache-Control, so a CDN can serve it
  render: renderGuide,
});
```

In Python these are arguments of `@route.view(...)`, and in Rust methods of `Route`.

- `varies` takes `locale`, `timezone`, `platform`, `catalog`, and `user`. The default is all of them, with `Cache-Control: private, no-cache`.
- A view that varies on `user` is always `private`, whatever `cache` says.
- In development, a view or section that reads something its `varies` leaves out (`ctx.user`, `ctx.client.locale`) fails with `500 undeclared_varies`. Production doesn't check, and could serve one user's output to another.

### Prefetch hints

A view can name the views it most likely leads to, and the client loads them in the background a second after it shows this one, so opening one of them shows it at once ([client guide](client.md#prefetching)):

```ts
render: (ctx) => ({ root: <ProductList products={top} />, meta: { prefetch: top.slice(0, 3).map((p) => `/product/${p.id}`) } }),
```

Name only a few views, and only ones that are cheap to render and cacheable: every visitor who sees the view requests them. The client takes up to 8.

### Pre-rendered pages

Pages that change only when someone publishes them (articles, landing pages, a CMS) can be rendered once, at publish time, instead of on every request:

1. **Store the document** when the page is published, and return it from the view. A `version` answers `304` before anything runs, and `varies` without `user` makes it public, so a CDN can hold it:

   ```ts
   app.view("/p/:slug", {
     version: (ctx, { slug }) => pages.publishedAt(slug),
     varies: ["catalog"],
     cache: "public, max-age=60",
     render: async (ctx, { slug }) => (await pages.get(slug)).document,
   });
   ```

   The SDK still encodes the stored document for each client's catalog version, so an older app gets a document it can render.

2. **Store the HTML too**, rendered from the same document: with `renderDocumentToString` in TypeScript, or the [render worker](client.md#servers-in-other-languages) from Python and Rust. Your website serves it at the page's URL.

3. **After hydration, revalidate.** HTML served from a cache can be older than the page. Calling `client.refreshAll("cached")` once the page has hydrated sends the snapshot's ETag, so an unchanged page costs a `304`.

Sealed args in stored pages are signed with the key that was current at publish time. Keep old keys in `sealKeys` for as long as pages built with them are served, or render those pages again when you rotate.

### Sitemaps

Crawlers find pages through links and `sitemap.xml`. Viewdat has no list of your paths (a view pattern like `/p/:slug` stands for any number of pages), so the sitemap comes from the same source the views read: your content store, product catalog, or CMS. Serve it from a route of your web framework, next to the Viewdat app:

```ts
// a route of your web framework (Hono here), outside the Viewdat app
site.get("/sitemap.xml", async () => {
  const pages = await cms.published();   // [{ path: "/p/spring-sale", updatedAt: Date }, ...]
  const urls = pages.map((p) => `<url><loc>https://example.com${p.path}</loc><lastmod>${p.updatedAt.toISOString()}</lastmod></url>`);
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>`, {
    headers: { "Content-Type": "application/xml" },
  });
});
```

The same list feeds `viewdat snapshot --paths` ([bundled documents](client.md#documents-bundled-with-the-app)) and any static export you script. Each page's `meta.head` carries its `canonical` and `alternates` ([head metadata](client.md#head-metadata)).

### Draft previews

Editors want to see a draft at its real URL before publishing. A preview is a request with a preview cookie (or a signed `?preview=` link) from someone allowed to preview:

- **The view reads the draft** when the request is a preview, and the published version otherwise.
- **Declare `user` in `varies` for it**, or make the view vary on user whenever previews are possible, so the preview is `private` and no CDN shares it. Better still, send previews to a separate path (`/preview/p/:slug`) whose view declares `varies: ["user"]` and `cache: "no-store"`, and keep the public view's caching as it is.
- **Never store a preview's output** with the published pages ([pre-rendered pages](#pre-rendered-pages)) or in bundled snapshots: a draft would be served to everyone.
- Sections render drafts the same way in the editor's whole-document preview ([editors](editors.md#previewing-the-whole-document)).

## Empty views

A view can have nothing to show, such as a banner behind a feature flag. The handler says so, and the answer is `204 No Content` ([HTTP §3.2](../../spec/http.md#32-empty-views)):

```tsx
app.view("/promo-banner", async (ctx) => {
  const promo = await promos.forUser(ctx.user.id);
  return promo ? { root: <Banner promo={promo} /> } : null;   // null is 204; undefined is 404
});
```

```python
@app.route("/promo-banner").view
def promo_banner(ctx):
    promo = promos.for_user(ctx.user.id)
    return Document(Banner(promo=promo)) if promo else None   # None is 204; raise ViewdatError for a 404
```

```rust
async fn promo_banner(ctx: Ctx) -> viewdat::Result<Option<Document>> {
    let promo = promos::for_user(ctx.identity()?).await?;
    Ok(promo.map(|p| Document::new(Banner::new(p))))   // None is 204; return an Error for a 404
}
```

The client reports the status `"empty"` and renders nothing ([client guide](client.md#regions-and-route-screens)).

### Regions that appear live

An empty view can fill itself later, when something happens: an announcement, an "order ready" strip. Return `root: null` with a channel, and publish a `root` op to it. `ops.root(null)` empties the view again.

```tsx
app.view("/regions/announcement", (ctx) => ({ root: null, channels: [`announcements/${ctx.user.siteId}`] }));

// later, from anywhere
await app.publish(`announcements/${siteId}`, [ops.root({ section: "announcement", params: { id } })]);
```

| | TypeScript | Python | Rust |
|---|---|---|---|
| Empty document | `{ root: null, channels }` | `Document(root=None, channels=[...])` | `Document::empty().with_channel(..)` |
| Fill | `ops.root(node)` | `ops.root(node)` | `ops::root(node)` |
| Empty | `ops.root(null)` | `ops.root(None)` | `ops::empty_root()` |

### The app menu from the server

A shell's tabs or drawer can come from the server, so the menu changes without an app release. It is an ordinary view, usually empty, whose `meta` carries the menu. A `meta` op updates the badges live:

```tsx
app.view("/app", async (ctx) => ({
  root: null,
  channels: [`badges/${ctx.user.id}`],
  meta: {
    menu: {
      kind: "tabs",
      items: [
        { id: "home", path: "/home", label: "Home", icon: "home" },
        { id: "cart", path: "/cart", label: "Cart", icon: "bag" },
      ],
    },
    badges: { cart: (await carts.get(ctx.user.id)).count },
  },
}));

await app.publish(`badges/${userId}`, [ops.meta({ badges: { cart: 3 } })]);
```

`meta` merges only its top-level keys, so send the whole `badges` map. The menu may also name its `initial` item. The app renders the menu itself and drops any item, icon, or kind it doesn't allow ([client guide](client.md#app-menu)).

## The sections pattern

The server doesn't remember what each client shows, so a handler can't work out what changed on screen. It doesn't need to:

1. Build views from **section functions**. Each returns one subtree with a **stable id** and takes only the data it needs.
2. A view handler composes sections.
3. An event handler changes data, then returns a `replace` for each section the change affects.

The view and its events call the same functions, so updated UI can't drift from the initial UI.

- Size sections like React components: a total, a list, a header, a form's error area.
- Use `update` for prop changes (counts, labels, busy flags), and `insert` and `remove` for list rows.
- If a handler would replace most of the view, consider a `navigate` instead.

### Diffing instead of replacing

When a handler can render a section both before and after a change, `diff` works out the ops between the two. Focus, scroll position, and input survive, where a `replace` would reset them.

```ts
const before = CartItems(await carts.get(ctx.user.id));
const after = CartItems(await carts.removeItem(ctx.user.id, sku));
return diff(before, after);     // typically one `remove`
```

```python
return diff(before, after)
```

```rust
Ok(viewdat::diff(&before, &after)?)
```

Both trees need the same root `id`. **`before` must be what the client shows.** If another event or a channel may have changed the section since, send a `replace`, which is always safe. The rules are in the [diff spec](../../spec/diff.md).

## Section references

Sections can also be **registered by name**. Documents stored as data (CMS content, pages built in an [editor](editors.md)) then include them as placeholders:

```ts
app.section("recommendedProducts", {
  params: z.object({ limit: z.number().int().default(8) }),
  meta: { label: "Recommended products", category: "Commerce" },
  render: async (ctx, { limit }) => ProductCarousel(await recs.for(ctx.user, limit)),
});

app.view("/p/:slug", async (ctx, { slug }) => (await pages.get(slug)).document);
// the stored JSON contains { "section": "recommendedProducts", "params": { "limit": 6 }, "id": "recs" }
```

```python
@app.section("recommendedProducts", meta={"label": "Recommended products"})
async def recommended_products(ctx, params: RecParams):
    return product_carousel(await recs.for_user(ctx.user, params.limit))
```

```rust
app.section("recommendedProducts", SectionDef::new(recommended_products))     // async fn(Ctx, RecParams) -> viewdat::Result<Node>
```

In code, `section("recommendedProducts", { limit: 6 }, ...)` builds a reference, and `ctx.section(...)` renders one right away. The SDK expands references before sending, so the client never sees them. Events sent from a section's output are best registered as global events, since the section can appear on any view. See [sections](../../spec/sections.md) for the full rules.

A section's `render` may return `null` (`None` in Python and Rust) to show nothing. That isn't a failure, so the reference's `fallback` isn't used. A view whose root is such a section is [empty](#empty-views), and an op that renders one again removes what it showed.

### Sections from another server

Your app can show views of another Viewdat server, such as a partner's menu or a booking widget, as sections of its own. Your server loads them server to server, so the visitor's app still talks to one server, with one catalog, one stream connection, and your theme and URL rules. Register the other server (the *platform*) under a namespace, and load its views from a section:

```ts
const acme = app.remote("acme", {
  baseUrl: "https://menu.acme.com/ui",
  part: "acme-menu",                                          // the platform's catalog, a part of yours
  headers: (ctx) => ({ Authorization: `Bearer ${tokenFor(ctx.user, "menu.acme.com")}` }),
  publishKeys: [{ kid: "k1", secret: process.env.ACME_PUBLISH_KEY! }],
});

app.section("menu", {
  params: z.object({ store: z.string() }),
  render: (ctx, { store }) => acme.view(ctx, `/menu/${store}`),
});
```

```python
acme = app.remote(
    "acme",
    base_url="https://menu.acme.com/ui",
    part="acme-menu",
    headers=lambda ctx: {"Authorization": f"Bearer {token_for(ctx.user, 'menu.acme.com')}"},
    publish_keys=[RemoteKey("k1", os.environ["ACME_PUBLISH_KEY"])],     # from viewdat.remote
)

@app.section("menu")
async def menu(ctx, params: MenuParams):
    return await acme.view(ctx, f"/menu/{params.store}")
```

```rust
// Cargo feature "remote"
let acme = Remote::new("acme", "https://menu.acme.com/ui", "acme-menu")
    .headers(|ctx: Ctx| async move { Ok(vec![("Authorization", format!("Bearer {}", token_for(&ctx)?))]) })
    .publish_keys([("k1", std::env::var("ACME_PUBLISH_KEY")?)]);
let menu = acme.clone();
let app = App::new(catalog).remote(acme).section(
    "menu",
    SectionDef::new(move |ctx: Ctx, p: MenuParams| {
        let menu = menu.clone();
        async move { menu.view(&ctx, &format!("/menu/{}", p.store)).await }
    }),
);
```

What your server does with it ([sections §8](../../spec/sections.md#8-remote-sections)):

- **Its catalog is a part of yours.** Include the platform's catalog package in your catalog ([composing catalogs](catalogs.md#composing-catalogs)), so your app can draw its components. Your server tells the platform the version of that part the visitor's app has, and shows nothing to an app version without it.
- **Its names go under the namespace.** The platform's node ids, state keys, events, and channels become `acme/...`, so they can't collide with yours. Target them that way from your own code (`ops.update("acme/list", ...)`). The platform's own ops are rewritten for you. Since ids are namespaced per platform, not per placement, the same platform view can't be shown twice in one page: the second one shows its fallback (or, when a view or handler puts what `ctx.section()` returned in its own nodes, goes without the ids that were there already). Register the platform a second time, under another namespace, for it. To replace a remote section later by an id of your own, give that id to a node of yours around it.
- **Its events go back to it.** Events named `acme/...` are forwarded to the platform, after your `auth` runs, with the visitor's idempotency key. Sealed args pass through unopened, because the seal is the platform's. The answer comes back rewritten, errors included.
- **Its state and channels join yours.** The view's initial state and channels are merged into your document, or added as `setState` and `subscribe` ops when the section is rendered by an event.
- **Caching is no more shareable than the platform's.** A platform answer that is `private` makes your response vary on the user, `no-store` makes it `no-store`, and your `max-age` is capped at the platform's. A view with a `version` function must include the platform's content in it. In an app with remotes, the `304` such a view answers carries no `Cache-Control`, so a cache keeps the one it stored.
- **Its `meta`, `theme`, and `root` ops are dropped,** because the view is yours. Give the platform view's root an `id` and target that instead.
- **Its output has limits,** so that it can't make the app refuse your page: 7,500 nodes, 768 KB of JSON, and 50 channels for all the platform views of one response together, and 32 levels of nodes for each. A view past them shows its fallback. The room is shared, so a page that shows views of several platforms depends on none of them being huge.
- **Its links are yours too.** A `navigate` goes to a path of your app, so a platform composed this way links to paths you serve, or uses `openUrl`.

**Who the visitor is.** Viewdat doesn't define how the platform learns who the visitor is. The `headers` hook adds whatever the platform's `auth` reads, typically a token your server mints for the visitor with the platform as its audience and a short expiry. The platform then authorizes forwarded requests like any other, and its `varies` tells your server what it may cache.

**Live updates from the platform.** The platform posts each batch it publishes, signed, to `/_viewdat/remote/acme/publish` on your server, which rewrites it and publishes it on `acme/{channel}`. Your visitors get it over their one stream connection. On the platform:

```ts
const app = createApp({
  catalog,
  forwardPublishes: [{ url: "https://shop.example.com/ui/_viewdat/remote/acme/publish", key: { kid: "k1", secret: process.env.SHOP_PUBLISH_KEY! }, channels: ["menu:*"] }],
});
```

In Python the platform passes `forward_publishes=[ForwardTarget(url=..., key=RemoteKey("k1", ...), channels=["menu:*"])]` to `App`, and in Rust it calls `.forward_publishes(ForwardTarget::new(url, kid, secret).channels(["menu:*"]))`. A key's secret is at least 32 random bytes, as for [seal keys](security.md#sealed-args), or the app doesn't start. A target's `channels` are names, or prefixes ending in `*`. A batch that doesn't reach your server within the target's `timeout` (10 seconds by default) is dropped, and the failure is logged.

The platform expands a forwarded batch once, for no user, so per-user content goes in a `refresh` instead. Your channel rules decide who may subscribe: a remote's channels are refused until you register a pattern for them, such as `app.channel("acme/:channel", (ctx, { channel }) => channel.startsWith("menu:"))` for menus every visitor may see.

## Live updates

Publish ops to a channel, and every view subscribed to it updates:

```ts
app.section("orderStatus", {
  params: z.object({ status: OrderStatusEnum, eta: z.string().datetime() }),
  varies: ["locale", "timezone"],
  render: (ctx, { status, eta }) => OrderStatus({ status, eta }, ctx.client),   // no database access
});

// who may subscribe
app.channel("order/:id", (ctx, { id }) => orders.canView(ctx.user, id));

// the view subscribes
app.view("/orders/:id", async (ctx, { id }) => ({ root: await OrderPage(ctx, id), channels: [`order/${id}`] }));

// from anywhere in your backend: a job, a webhook, another request
await app.publish(`order/${order.id}`, [
  ops.replace({ section: "orderStatus", params: { status: order.status, eta: order.eta }, id: "order-status" }),
]);
```

```python
@app.channel("order/:id")
async def can_view(ctx, id: str) -> bool:
    return await orders.can_view(ctx.user, id)

await app.publish(f"order/{order.id}", [
    ops.replace(section("orderStatus", {"status": order.status, "eta": order.eta}, id="order-status")),
])
```

```rust
let app = App::new(catalog())
    .channel("order/:id", |ctx: Ctx, p: ChannelParams| async move {
        Ok::<_, viewdat::Error>(orders::can_view(ctx.user::<User>()?, &p["id"]).await)
    })
    .build();

app.publish(format!("order/{id}"), ops![     // from a handler: ctx.app().publish(..)
    ops::replace(section("orderStatus", json!({ "status": status, "eta": eta })).with_id("order-status")),
]).await?;
```

**Publish section references, not rendered nodes.** Subscribers differ in language, time zone, app version, and user. A reference is rendered for each of them, once per distinct combination. Inline nodes go to everyone unchanged, so keep them free of text and user data. Development warns about inline text.

**Keep published sections fast.** Pass the data as `params` so rendering needs no database, and declare a precise `varies`: the example renders once per language and time zone, however many people subscribe. A section that takes longer than 10 s has failed, and later batches on its channel wait for it. An instance renders at most 100 batches at once ([`maxConcurrentRenders`](deployment.md#limits)); the wait for a turn isn't part of the 10 s.

**Your own request context.** A published section runs in the context its subscriber's connection was opened in: an `AsyncLocalStorage` (TypeScript) or a `ContextVar` (Python) holds what it held for that request, never the publisher's values. It can be up to `maxConnectionAge` old, so keep nothing in it that ends with a request, such as a transaction. In Rust it runs on a task of its own, with no `tokio` task-local or `tracing` span set: read what it needs from `ctx` (the user, or a request extension).

**Authorization.** A channel is refused as `forbidden` when no pattern matches it, when `authorize` returns false, throws, or takes longer than 10 s, or when its name is longer than 256 characters. The first matching pattern decides. A pattern may end in `*`, which matches the rest of the name (`params["*"]`). `auth` and `authorize` run when the stream opens, not on every message ([what that means for revoked sessions](security.md#stream-limits)).

Registering a channel turns on the `/_viewdat/stream` endpoint. The protocol is in [streaming](../../spec/streaming.md#2-live-channels).

### Stream options

Set with the `stream` option:

| Option | Default | |
|---|---|---|
| `backend` | in-memory | [The channel backend](#the-channel-backend) |
| `retry` | 1 s | Base delay before clients reconnect |
| `recoveryWindow` | 3 s | How widely clients spread refreshes after missing updates |
| `pingInterval` | 20 s | Keeps idle connections open; at most 30 s |
| `compress` | the app's `compress` | Gzip for clients that accept it |
| `onDelivered` | none | Called after each published batch, for metrics |

Connection limits are options too, with safe defaults: see [deployment](deployment.md#limits).

### The channel backend

The default `MemoryBackend` lives in one process, so it serves one stream instance. To run several, give them all the same Redis through `RedisBackend`. [Deployment](deployment.md#redis) has the setup.

`MemoryBackend` takes these options:

| What it keeps | Default | TypeScript | Python | Rust |
|---|---|---|---|---|
| Batches to replay, per channel: the last N, or everything younger than a time, whichever is more | 1,000 or 2 minutes | `replay: { batches, ms }` | `replay_batches`, `replay_seconds` | `.replay_retention(batches, time, max)` |
| The most batches per channel | 100,000 | `replay: { max }` | `replay_max` | same |
| Rendered messages | 30 s, 10,000 entries | `cache: { ttl, max }` | `cache_ttl`, `cache_max` | `.expansion_cache(ttl, max)` |
| Idle channels remembered | 1,000,000 | `retention: { maxIdleChannels }` | `seq_max` | `.max_seqs(n)` |
| Time between cleanups | 30 s | `retention: { sweepInterval }` | `sweep_interval` | fixed |

To use another store, implement `ChannelBackend` (in `@viewdat/server/channels`, `viewdat.channels`, and the Rust crate root). Everything that crosses it is a string or plain JSON:

| Method | Does |
|---|---|
| `publish(channel, ops)` | Assigns the next sequence number, stores the batch for replay, and delivers it to every listening instance in order. Returns the number. |
| `seq(channel)` | The channel's current sequence number. |
| `age(channel)` | Time since the last publish, or null when unknown. |
| `replay(channel, after, limit)` | The batches after `after`, or null if some are gone. |
| `listen(channel, deliver)` | Delivers the channel's batches to this instance. Resolves once the subscription is confirmed. |
| `expansion(key, compute)` | A shared cache of rendered messages that computes each key once. |

[Streaming Appendix A](../../spec/streaming.md#appendix-a-redis-channel-backend) specifies the Redis layout, so instances built with different SDKs can share one Redis.

### Metrics

`app.streamMetrics()` returns this instance's counters. `connections`, `channels`, and `histories` are current values; the rest only grow.

| Field | Meaning |
|---|---|
| `connections`, `channels` | Open connections, and channels with a local subscriber |
| `connects`, `reconnects` | Connections opened, and those that were reconnects |
| `replayHits`, `replayMisses` | Reconnecting channels that could, or couldn't, be caught up from the replay buffer |
| `deliveries`, `renders` | Batches delivered, and sections rendered for them |
| `rendersPerPublish` | `{ count, sum, max }` of renders per batch |
| `slowClosed`, `ageClosed` | Connections closed at `maxBufferedBytes` (usually a client that stopped reading), or at the age limit |
| `refused` | Connections refused by a limit or shutdown |
| `histories` | Gzip connections holding compression history |

Rust adds `pending_deliveries`. [Deployment](deployment.md#health-checks-and-monitoring) says what to alert on.

## Progressive documents

`defer` sends a placeholder now and the real node when its data arrives:

```tsx
app.view("/home", (ctx) => ({
  root: (
    <Stack>
      <Header id="hdr" user={ctx.user} />
      {defer("recs", <Skeleton />, async ({ signal }) => Recommendations(await recs.for(ctx.user, { signal })), {
        fallback: <Text text="Recommendations are unavailable" />,
      })}
    </Stack>
  ),
}));
```

```python
defer("recs", Skeleton(lines=2), lambda: recommendations(ctx.user),     # returns a coroutine
      fallback=Text(text="Recommendations are unavailable"))
```

```rust
defer("recs", Skeleton::new(), async move { Ok(recommendations(recs::for_user(&user).await?)) })
    .with_fallback(Text::new("Recommendations are unavailable"))
```

- Deferred parts render concurrently and arrive in the order they finish. A client that doesn't support streaming gets the complete document in one response.
- A part that throws or takes longer than `deferTimeout` (30 s, or the part's own `timeout`) becomes its fallback. Without one, the placeholder stays. The web and native clients give up on a response that is silent for 60 s, so for slower parts raise their [`timeout`](client.md#progressive-documents) too.
- A part is cancelled when it times out or the client disconnects.
- Each id must be unique in the view.
- In an event response or a published batch, `defer` is awaited.

See [streaming §1](../../spec/streaming.md#1-progressive-documents) for the full rules.

## Environment references

Some facts only the client knows. An `env` reference reads one, anywhere a `state(...)` reference goes:

```tsx
<Sidebar visible={env("breakpoint", { min: "lg" })} />
<Card animated={env("reducedMotion", { not: true })} />
```

```python
Sidebar(visible=env("breakpoint", min="lg"))
Card(animated=env("reducedMotion", not_=True))
```

```rust
Sidebar::new().visible(env("breakpoint").min("lg"))
Card::new().animated(!env("reducedMotion"))
```

The keys are `breakpoint`, `orientation`, `colorScheme`, and `reducedMotion`. `eq` tests for one value. `min` works only with `breakpoint` and is true from that breakpoint up, so `{ min: "lg", not: true }` means "narrower than `lg`". The breakpoint names come from the catalog's `breakpoint` tokens, and their widths from the [client](client.md#environment). Development checks references against the catalog; production doesn't.

A prop can also take a map of breakpoints (`{ base: "column", md: "row" }`) when the catalog declares it with `breakpointMap(schema)`. In Rust it is `Responsive::base(StackDirection::Column).at(Breakpoint::Md, StackDirection::Row)`.

A component that lays itself out by width is usually simpler than switching whole subtrees ([design](design.md#env-references-instead-of-responsive-values)).

## Themes

A view can name a **theme**: token values and fonts that the client loads from the server. A brand, a season, or an experiment can then change the look without an app release. The app decides what a server theme may override ([client guide](client.md#server-themes)).

```tsx
const themes = {
  "brand@7": {
    tokens: { tone: { primary: "#1D4ED8" }, radius: { md: 12 } },
    dark: { tone: { primary: "#93C5FD" } },
    fonts: { display: { family: "Fraunces", files: { "400": "https://cdn.example.com/fraunces-400.woff2" } } },
  },
};

app.themes((ctx, id) => themes[id] ?? null);      // null is 404
app.view("/home", () => ({ theme: "brand@7", root: <Home /> }));
// an event changes it: ops.theme("brand@7"), or ops.theme(null) for the client's default
```

```python
@app.themes
def themes(ctx, id: str):
    return THEMES.get(id)                         # None is 404

Document(root, theme="brand@7")                   # ops.theme("brand@7"), ops.theme(None)
```

```rust
app.themes(|_ctx: Ctx, id: String| async move {
    (id == "brand@7").then(|| json!({ "tokens": { "tone": { "primary": "#1D4ED8" } } }))
});
Document::new(root).with_theme("brand@7");        // ops::theme("brand@7"), ops::reset_theme()
```

**Themes are public and cached for a year.** They are served without authentication, and the answer may depend only on the id. When a theme's content changes, give it a new id (`brand@8`). A theme can't set the `breakpoint` tokens. Development checks themes against the catalog. See [protocol §15](../../spec/protocol.md#15-themes).

## Windowing

`feedWindow` returns the ops that keep an infinite list bounded. It inserts the new page, swaps the oldest real page for a placeholder, and points `endReached` at the next page. A page and its placeholder must share an id.

```ts
feedWindow({ list: "feed", page: n, node: Page(n), maxPages: 5, placeholder: Placeholder, next: more(n + 1) })
```

```python
feed_window(list_id="feed", page=n, node=page(n), max_pages=5, placeholder=placeholder, end_reached=more(n + 1))
```

```rust
feed_window("feed", n, page(n), 5, placeholder).next(Some(more(n + 1))).ops()
```

Leave out the next action after the last page. [Long feeds](interactivity.md#long-feeds-windowing) explains the pattern.

## User identity

`auth` returns the user for a request, or throws a `ViewdatError` to refuse it. Connection limits, cached output, and retried events need a stable string for "the same user". It is, in order:

1. what your `identity(user)` option returns;
2. `user.id`, else `user.sub`;
3. the user itself, when it is a string or an integer.

A user with none of these gets `500 internal` on the first request that needs an identity, and the log names the `identity` option. A request is anonymous without an `auth` hook, or when the hook returns no user: `null` (TypeScript), or `None` (Python, and Rust, where the hook then returns an `Option`). Return that for visitors who aren't signed in. One shared id such as `"guest"` makes them all one user, who see each other's per-user output. The exact rules are in [protocol §14](../../spec/protocol.md#14-user-identity).

In Rust, the user type implements `ViewdatUser`. `viewdat::impl_viewdat_user!(User, id)` writes that for you.

## Development and production mode

Set `VIEWDAT_MODE` to `development` or `production`. **Unset means production**, so a forgotten variable never exposes development behavior. TypeScript also selects development when `NODE_ENV=development`. The app's `mode` option wins over both. Any other value is a startup error. Each SDK logs the mode at startup.

| | Development | Production |
|---|---|---|
| Output the client can't render | The response fails with a message | Removed and logged |
| A section fails without a fallback | The response fails | The section is removed and logged |
| Props checked against their full schemas | Yes (Python needs `viewdat[validate]`) | No, unless `validateOutput` is set |
| Error messages in responses | Always | Only below status 500 |

A production `5xx` carries only its code, even for an error you threw on purpose, because exception text can hold connection strings or personal data. The details go to the app's logger.

## Sealed args

Some actions carry data the user must not be able to change: a price, a refund amount, a target account. Seal the action, and register its handler as sealed. The handler then runs only with the args the server wrote.

```tsx
const app = createApp({ catalog, sealKeys: [{ kid: "k1", secret: process.env.SEAL_KEY! }] });

<Button label="Refund" onPress={server("order.refund", { args: { orderId: order.id, cents: 1999 }, seal: true })} />

// in the view's `events`
"order.refund": event({
  sealed: true,
  args: z.object({ orderId: z.string(), cents: z.number().int() }),
  handler: (_ctx, { orderId, cents }) => refund(orderId, cents),
}),
```

```python
app = App(catalog=CATALOG, seal_keys=[("k1", os.environ["SEAL_KEY"])])

Button(label="Refund", on_press=server("order.refund", args={"orderId": order.id, "cents": 1999}, seal=True))

@order.event("order.refund", sealed=True)
def refund(ctx, args: RefundArgs): ...
```

```rust
App::new(catalog())
    .seal_keys([("k1", std::env::var("SEAL_KEY")?)])      // before any sealed handler
    .view("/orders/:id", Route::new(order).event("order.refund", sealed(refund)));

Button::new("Refund").on_press(server("order.refund").arg("orderId", id).arg("cents", 1999).seal());
```

- **Sealed is not secret.** Anyone with the document can read the args.
- **A seal doesn't expire and isn't tied to a user.** The handler still checks that this user may do this. [Security](security.md#sealed-args) explains what a seal proves.
- Use both halves. A sealed handler refuses plain args, and an ordinary handler refuses sealed ones (`400 invalid_seal`).
- A published batch can't carry a sealed action.
- A `kid` is 1 to 32 characters from `A-Za-z0-9_-`, and a secret is at least 32 bytes. The first key seals and every key opens. [Rotate keys](deployment.md#security) in two deploys.

## CORS

A web app on another origin than its server needs CORS. It is off by default:

```ts
createApp({ catalog, cors: { origins: ["https://app.example.com"], credentials: true, headers: ["X-Tenant"] } });
```

```python
App(catalog=CATALOG, cors=Cors(origins=["https://app.example.com"], credentials=True, headers=["X-Tenant"]))
```

```rust
App::new(catalog()).cors(Cors::new(["https://app.example.com"]).credentials(true).headers(["X-Tenant"]))
```

`origins` are exact: a wildcard, a path, or a default port (`https://x:443`) is a startup error. `credentials` (off by default) allows cookies. `headers` adds request headers your own clients send. The [CSRF defense](security.md#csrf) depends on this list staying strict.

## Section manifest and preview

[Editors](editors.md) need to know which sections exist and how they look. These endpoints are off until you say who may use them:

```ts
createApp({ catalog, auth, authorizePreview: (ctx) => ctx.user.role === "editor" });
```

| Endpoint | Returns |
|---|---|
| `GET /_viewdat/sections` | Every section's params, as JSON Schema, and its `meta` |
| `POST /_viewdat/sections/{name}/preview` | One section, rendered |
| `POST /_viewdat/preview` | A whole source document, with its references expanded |

Previews render with the request's own user and locale. Anyone `authorizePreview` lets in can render any section with any params.

In development, and in whole-document previews, the root of each expanded section carries `$src`, which tells the editor which reference produced it. Production views never do. In Rust, take the params as `SectionParams<P>` (`P: Deserialize + JsonSchema`) to include their schema in the manifest.

To export the manifest at build time:

```sh
viewdat sections export --app ./src/app.ts > sections.json        # TypeScript
python -m viewdat sections export module:app > sections.json      # Python
```

`app.sectionsManifest()` returns it in code. See [sections §6](../../spec/sections.md#6-section-manifest-for-editors).

## App options

These are options of `createApp`, arguments of Python's `App`, and methods of Rust's `App`:

| Option | Default | |
|---|---|---|
| `mode` | `VIEWDAT_MODE`, else production | [Mode](#development-and-production-mode) |
| `basePath` | none | The path the app is mounted at (`/ui`), when the framework doesn't strip it |
| `auth`, `identity` | anonymous | [User identity](#user-identity) |
| `logger` | console; `viewdat` logger in Python; stderr in Rust | |
| `validateOutput` | in development | Full schema checks of output. `{ sample: 0.01 }` checks 1% of production responses (`0.01` in Python, `Validate::Sample(0.01)` in Rust) |
| `maxBodyBytes` | 1 MiB | Larger event requests get `413` |
| `compress` | on | Brotli or gzip over 1 KiB; turn it off when a proxy compresses |
| `dedupe` | none | [Retried events](#retried-events) |
| `buildId` | none | Mixed into `version` ETags, so a deploy invalidates them |
| `deferTimeout` | 30 s | [Progressive documents](#progressive-documents) |
| `stream` | | [Stream options](#stream-options) |
| `sealKeys`, `cors`, `authorizePreview` | off | [Sealed args](#sealed-args), [CORS](#cors), [previews](#section-manifest-and-preview) |

`app.serve()` listens on `127.0.0.1:8787` and shuts down gracefully on `SIGINT` and `SIGTERM`. `HOST` and `PORT` change the address, and an address given in code wins over both. To serve from a framework or your own server, see your SDK's README.

## Testing

Test clients render views and run events without a network, and validate the output fully.

```ts
import { testClient } from "@viewdat/server/testing";

const t = testClient(app);
const res = await t.view("/cart", { user, client: { catalog: 12, platform: "ios" } });
expect(res.find("cart-total")?.props?.text).toBe("$24.00");

const batch = await t.event("/cart", "cart.remove", { args: { sku: "A" }, user });
expect(batch).toContainEqual({ op: "remove", id: "item-A", ifExists: true });
```

```python
from viewdat.testing import TestClient

t = TestClient(app)
res = await t.view("/cart", user=user, client={"catalog": 12, "platform": "ios"})
assert res.find("cart-total")["props"]["text"] == "$24.00"

batch = await t.event("/cart", "cart.remove", args={"sku": "A"}, user=user)
assert {"op": "remove", "id": "item-A", "ifExists": True} in batch
```

```rust
let t = app.test();
let res = t.view("/cart").user(user()).catalog(12).platform("ios").await?;
assert_eq!(res.find("cart-total").unwrap()["props"]["text"], "$24.00");

let batch = t.event("/cart", "cart.remove").args(json!({ "sku": "A" })).user(user()).await?;
assert!(batch.contains(&json!({ "op": "remove", "id": "item-A", "ifExists": true })));
```

- **Progressive documents:** `t.progressive(path)` returns every line of the response in `lines`.
- **Channels:** `t.stream({ channels: ["order/881"], user })` opens a real stream connection. `next()` waits for one message, `take(n)` for several, and `drain()` returns those already received.
- **Sealed handlers:** pass `sealed` to `t.event` (TypeScript and Rust).

## Next steps

- [Deployment](deployment.md) and [security](security.md), before production.
- [Performance](performance.md): where the costs are.
- [Writing an SDK](../contributing/new-sdk.md), to serve Viewdat from another language.
