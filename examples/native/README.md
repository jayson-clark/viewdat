# @example/native

The Expo (iOS/Android) client of the Viewdat example. Every view comes from the example server as a JSON document and is rendered with the native components in `src/registry.tsx`.

## Run

From the repo root:

```sh
pnpm install
pnpm build                                  # builds the @viewdat/* packages (dist/)
pnpm --filter @example/server start         # http://localhost:8787
```

Then, in another terminal:

```sh
cd examples/native
npx expo start          # press i (iOS simulator) or a (Android emulator)
```

The app needs a development build or Expo Go matching SDK 58 (`npx expo run:ios` / `npx expo run:android` builds one).

It installs std's optional native modules, which Expo Go includes: `expo-video` (std's `Video`), `react-native-webview` (`Embed`), and `@react-native-community/datetimepicker` (`DateField`). The TypeScript server's `/std` view (from the home list) shows every std feature, for checking them on a device; the Python and Rust example servers don't have it.

### Server URL

| Target | Default |
|---|---|
| iOS simulator | `http://localhost:8787` |
| Android emulator | `http://10.0.2.2:8787` (the host's loopback) |
| Physical device | set `EXPO_PUBLIC_VIEWDAT_URL` |

The example servers bind `127.0.0.1`, which the iOS simulator and the Android emulator (`10.0.2.2`) both reach. For a physical device, start the server with `HOST=0.0.0.0` and point the app at your machine's LAN address: `EXPO_PUBLIC_VIEWDAT_URL=http://192.168.1.20:8787 npx expo start`. The example server is plain HTTP, which debug builds allow; release builds need an HTTPS server (or ATS / cleartext exceptions).

## Layout

- `app/_layout.tsx`: `ViewdatProvider` (client, registry, the app's `theme`, app actions, Expo Router adapter), the stack, and the toast host. `viewdat-modal` and `viewdat-sheet` are registered with `presentation: "modal"` / `"formSheet"`, so `navigate("/size-guide", { presentation: "sheet" })` opens a native form sheet.
- `app/index.tsx`: the server's `/`, with a region above it (below). `app/[...viewdat].tsx`: every other server path (keeps the query string, e.g. `/welcome?email=`).
- `src/registry.tsx`: `{ ...stdComponents(), ...the app's own }` (type-checked against `@example/catalog`).
- `src/theme.ts`: palettes read from the app theme (`@example/catalog/theme`): `usePalette()` for the chrome around views, `useViewPalette()` inside registry components (it follows the view's server theme).
- `src/scroll.tsx`: the screen's scroll view; it drives `appear` (via `notifyAppearScroll`, with its frame as the `AppearViewport`) and the `List` `endReached` event.
- `src/actions.ts`, `src/toast.tsx`: the `toast.show` app action.

## What the example shows

- **Std plus your own components.** The catalog (`examples/catalog`) includes `@viewdat/std` un-namespaced and adds Screen, Card, List, ListItem, Badge, Skeleton, PagePlaceholder, and `ProductCard`. The registry spreads `stdComponents()` and implements the rest. `ProductCard` extends std: it is built from std's `Image`, `Text`, and `Stack` (rendered as components) plus a tile of its own, so it follows the same theme tokens as std's components, and a server theme restyles both.
- **Regions.** `app/index.tsx` renders `<ViewdatView path="/regions/promo" />` above the home view. The server answers `204` (an empty view) once the cart has a promo applied; the region then takes no space.
- **`$env`.** The home view's aside is `visible` only from the `md` breakpoint up (`env("breakpoint", { min: "md" })`); the widths are the client's `breakpoints` (std's). The home layout is a `Stack` whose `direction` is a breakpoint map.
- **Themes.** The app's built-in theme (`shopTheme`) is std's values plus an `elevation` group, with dark values, and lets a server theme override tone, radius, and fonts. Every view names `shop@1`, which the server serves at `/_viewdat/themes/shop@1` (a purple primary). Fonts need `expo-font`, which this app doesn't include (the example theme has none); add it, and a theme's `fonts` load without a rebuild of the JS side.
- **Head metadata.** `meta.head` (title, description, Open Graph) sets the screen title here; on the web example it also updates the page's `<head>`.

## Checks

```sh
npx tsc --noEmit -p examples/native                 # from the repo root
npx expo export --platform ios --output-dir /tmp/x  # from examples/native
```
