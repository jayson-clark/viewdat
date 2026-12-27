# Example server (Rust)

[examples/server](../server/) ported to the [Rust SDK](../../sdks/rust/): the same views (all but `/std`, the tour of every std feature), events, ids, state keys, and texts, so the unchanged web and native clients work against it.

```sh
cargo run                                   # http://localhost:8789
cd ../web && VITE_VIEWDAT_URL=http://localhost:8789 npx vite
```

`src/components.rs` is generated from the example catalog; regenerate it after changing the catalog:

```sh
viewdat gen examples/catalog/catalog.json --out examples/server-rust/src/components.rs
```

The catalog is `@viewdat/std` plus the app's own components, so `components.rs` has std's `Stack`, `Text`, `Button`, `TextField`, `Checkbox`, `Image` next to `Screen`, `Card`, `ProductCard`, and the rest. Besides the cart, sign-up, and feed views, it serves:

- `/product/:sku` (a path parameter; an unknown sku is a 404) and a Home with `ProductCard`s.
- `/regions/promo`, a view the clients embed in a screen of their own: it returns `Document::empty()` (`204`) once the user has applied a promo code, and the client renders nothing.
- `$env`: Home's aside is `visible(env("breakpoint").min("md"))`, hidden below `md`; the two-column layout is a breakpoint map on `Stack::direction`.
- A server theme: every document names `shop@1`, served by `App::themes` at `/_viewdat/themes/shop@1` (tone and radius overrides, with a dark override).
- `meta.head` (description, `openGraph`, `robots`) on Home, Cart, and the product view.

Like the TypeScript server, Home streams its "Recommended for you" card as a progressive document (a `defer` with a 600 ms simulated delay), and the cart is live: cart events publish `cart.items`, `cart.total`, and `cart.badge` section references to the `cart/{user}` channel, so every tab and device of a user updates (a publish failure is logged; it doesn't fail the event).

It is a development server: it binds `127.0.0.1`, and CORS allows only the origins in `VIEWDAT_DEV_ORIGINS` (comma-separated; default `http://localhost:5173,http://localhost:5174,http://localhost:5175`), with credentials, since `Viewdat-Protocol` is the CSRF defense and arbitrary origins must never be reflected. `app.serve_at(..)` handles SIGINT (Ctrl-C) and SIGTERM: it calls `drain_streams()` (open streams end and new ones get `503 shutting_down`; clients reconnect and replay) and finishes open requests before exiting. The resolved mode is logged at startup: production unless `VIEWDAT_MODE=development`.

To check it end to end with the web client:

```sh
cd ../web && VITE_VIEWDAT_URL=http://localhost:8789 npx vite --port 5175
SERVER_PORT=8789 CDP_PORT=9335 node examples/web/scripts/e2e.mjs http://localhost:5175   # from the repo root
```

The server keeps its data in memory, so restart it to reset carts and likes. `cargo test` covers the views and events without HTTP.
