# @example/web

The web client of the Viewdat example: Vite, React Router, and `@viewdat/react-dom`, against any of the example servers (`pnpm --filter @example/server start`, port 8787; `VITE_VIEWDAT_URL` points it at the Python or Rust one).

```sh
pnpm install && pnpm build
pnpm --filter @example/server start         # http://localhost:8787
cd examples/web && npx vite                 # http://localhost:5173
node scripts/e2e.mjs                        # headless Chrome (CHROME_PATH overrides the binary) against both
```

## What the example shows

- **No zod in the browser.** The web and native apps import the catalog from `@example/catalog/client`: `catalog.client.json` through `catalogFromJson`, typed by `catalog.ts`. After changing `catalog.ts`, run `pnpm --filter @example/catalog export`.
- **Std plus your own components.** `src/registry.tsx` is `createRegistry(catalog, { ...stdComponents(), ...ownComponents })`: Stack, Text, Button, TextField, Checkbox, Divider, and Image are std's; Screen, Card, List, ListItem, Badge, Skeleton, PagePlaceholder, and `ProductCard` are the app's. The app's components read the same theme through `useTheme()`, and `ProductCard` is built from std's own `Image`, `Text`, and `Stack` components, so std and the app's components look alike and follow server themes together.
- **Regions.** The `/` route renders `<ViewdatView path="/regions/promo" />` in a hand-written header above the route screen. After a promo code is applied the server answers `204` and the region renders nothing.
- **Environment.** `createClient({ breakpoints })` takes std's widths; the home view's aside is hidden below `md` (a `visible` on `$env.breakpoint`), and its layout switches from a column to a row at `md`.
- **Themes.** `ViewdatProvider theme={shopTheme}` (from `@example/catalog/theme`: std's values, an `elevation` group, dark values; the server may override tone, radius, and fonts). Views name `shop@1`, fetched once from `/_viewdat/themes/shop@1`.
- **Head metadata.** `ViewdatRouteScreen` keeps `document.title` and the description and Open Graph tags in step with each view.
