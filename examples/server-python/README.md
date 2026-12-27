# Viewdat example server (Python)

The example server ([examples/server](../server)) ported to Python: the same views (all but `/std`, the tour of every std
feature), events, texts, ids, and state keys, served by FastAPI on port **8788**. The unchanged web client works
against it.

Like the TypeScript example, Home is a progressive document (the "Recommended for you" card is
deferred behind a 600 ms simulated service), and the cart is live: cart events publish the
`cart.items`, `cart.total`, and `cart.badge` sections to the `cart/{user}` channel, so the
user's other tabs and devices update.

The catalog is `@viewdat/std` (Stack, Text, Button, TextField, Checkbox, Image, ...) plus the app's
own components (Screen, Card, List, ListItem, Badge, Skeleton, PagePlaceholder, ProductCard), so the
views use std's props (`direction="row"`, `text_style`, `heading`, `error`) and responsive maps
(`direction={"base": "column", "md": "row"}`). What it demonstrates, as the TypeScript server does:

- **Regions and empty views.** `/regions/promo` is a view the clients embed in a screen of their
  own; it returns `None` (`204`, an empty view) once the user has applied a promo code.
- **`$env`.** The home page's aside has `visible=env("breakpoint", min="md")`: hidden
  below `md`, decided by the client.
- **Server theme.** `@app.themes` serves `shop@1` (a tone and radius override and a dark value) at
  `/_viewdat/themes/shop@1`, and every document names it with `theme="shop@1"`.
- **Head metadata.** `meta={"head": {...}}` (description, Open Graph) on Home, Cart, and
  `/product/{sku}`.
- **Extending std.** `ProductCard` is an app component the clients build from std's Image, Text, and
  Stack.

```sh
cd examples/server-python
uv run python -m app                    # http://localhost:8788
uv run pytest -q

# The web client against it:
cd ../web && VITE_VIEWDAT_URL=http://localhost:8788 npx vite --port 5174
```

The server binds `127.0.0.1`. CORS (development only) allows the origins in
`VIEWDAT_DEV_ORIGINS` (default `http://localhost:5173,http://localhost:5174,http://localhost:5175`).
`VIEWDAT_MODE=development` turns on development mode (the default is production). SIGINT and
SIGTERM close stream connections first, then stop the server.

`app/components.py` is generated from the shared catalog:

```sh
viewdat gen ../catalog/catalog.json --out app/components.py
```

`packages/cli/test/gen-python.test.ts` fails if the committed file is stale.
