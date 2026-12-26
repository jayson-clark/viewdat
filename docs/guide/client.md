# Client (Web and React Native)

Web and React Native work the same way. Both use `@viewdat/client` (logic) and `@viewdat/react` (rendering). The platform packages, `@viewdat/react-dom` and `@viewdat/react-native`, add navigation adapters and platform defaults, and re-export `@viewdat/react`, so most imports come from there.

## Setup

```sh
npm install @viewdat/react @viewdat/react-dom           # web
npx expo install @viewdat/react @viewdat/react-native   # React Native
```

Client code takes the catalog as JSON, typed by the TypeScript catalog: the client's part of `catalog.json`, which `viewdat export src/catalog.ts --client --out catalog.client.json` writes. It leaves out the prop schemas, which only servers and tools read. The TypeScript catalog itself brings zod into the bundle, which roughly triples what a web page downloads ([bundle size](#bundle-size)):

```ts
// viewdat/catalog.ts
import type { catalog as shop } from "@shop/ui-catalog"; // types only
import { catalogFromJson } from "@viewdat/catalog/runtime";
import json from "@shop/ui-catalog/catalog.client.json";

export const catalog = catalogFromJson<typeof shop>(json); // for createClient, createRegistry, defineActions, defineTheme
```

```tsx
import { createClient, ViewdatProvider } from "@viewdat/react-native"; // or "@viewdat/react-dom"
import { useExpoRouterAdapter } from "@viewdat/react-native/expo-router";
import { catalog } from "./viewdat/catalog";
import { registry } from "./viewdat/registry";
import { appActions } from "./viewdat/actions";

const client = createClient({
  baseUrl: "https://api.example.com/ui",
  catalog,
  headers: async () => ({ Authorization: `Bearer ${await getToken()}` }),
  onUnauthorized: () => auth.logout(),
  onUpgradeRequired: () => showUpdatePrompt(),
  onDiagnostic: (d) => logger.warn(d),
});

export function App() {
  const navigation = useExpoRouterAdapter();
  return (
    <ViewdatProvider
      client={client}
      registry={registry}
      actions={appActions}
      navigation={navigation}
      viewDefaults={{ loading: <Spinner />, error: (err, retry) => <ErrorView onRetry={retry} /> }}
    >
      <AppNavigator />
    </ViewdatProvider>
  );
}
```

The registry implements the catalog's components ([catalogs](catalogs.md#implementing-a-registry-per-platform)). For the router's side, see [Navigation](#navigation).

### Client options

| Option | Default | |
| --- | --- | --- |
| `baseUrl` | required | Where the server's views are mounted. |
| `catalog` | required | The TypeScript catalog, its `catalog.client.json`, or its `catalog.json` ([bundle size](#bundle-size)). |
| `headers` | none | Headers for every request. May be async. |
| `appVersion` | none | Sent as `Viewdat-App-Version`. |
| `platform` | set by the platform package | Sent as `Viewdat-Platform`. |
| `locale`, `timezone` | from the device | Functions. See [Locale and time zone](#locale-and-time-zone). |
| `breakpoints` | none | Minimum widths. See [Environment](#environment). |
| `theme` | none | The default server theme id. See [Server themes](#server-themes). |
| `allowUrls` | `https:`, `mailto:`, `tel:` | What `openUrl` may open. See [Security](#security-which-urls-can-be-opened). |
| `timeout` | 60,000 ms | For a page load or an event. `0` turns it off. See also [progressive documents](#progressive-documents). |
| `limits` | `payloadBytes` 1 MiB | Payload and tree limits. See [protocol §11](../../spec/protocol.md#11-limits-recommended-defaults). |
| `validate` | `"dev"` | Catalog and schema validation: `"dev"`, `"always"`, or `"never"`. |
| `streaming` | off | See [Streaming](#streaming). |
| `cache` | `{ size: 32 }` | Documents kept by [prefetching](#prefetching). `0` turns it off. |
| `persistence`, `identity` | off | See [Offline](#offline). |
| `online` | `navigator.onLine` | A function that reports connectivity. |
| `onUnauthorized` | none | Called on `401` and `403`. |
| `onUpgradeRequired` | none | Called on `426`: the app is too old for the server. |
| `onDiagnostic` | console in development | Problems for developers ([codes](../../spec/protocol.md#12-diagnostics)). |
| `onIncomplete` | none | A [progressive load](#progressive-documents) ended early. |
| `fetch`, `streamFetch`, `transport` | built in | Replace the network layer. |

### Bundle size

What a web page downloads to run Viewdat, minified and gzipped, without React and React DOM (about 68 KB more):

| Setup | gzip |
| --- | --- |
| `@viewdat/client` alone, with `catalog.client.json` | 19 KB |
| A page that hydrates: `@viewdat/react-dom`, std's components and theme, `catalog.client.json` | 40 KB |
| The same page with the TypeScript catalog | 136 KB, almost all of it zod |

Live channels, offline persistence, and `observe()` are separate chunks that load only when used (about 10 KB more in all). The first two rows are budgets that CI enforces ([performance](performance.md#budgets)).

[Packages](packages.md) says which entry points belong in client code. So import the TypeScript catalog in client code only for its types, and pass `catalog.client.json` (or the full `catalog.json`, about 4 KB more for a catalog with std) through `catalogFromJson` ([setup](#setup)). In a development build, `createClient` from `@viewdat/react-dom` warns in the browser console when it gets the TypeScript catalog. The client then also skips the zod check of app action params, which only development builds make.

## Views

```tsx
<ViewdatView
  path="/cart"
  loading={<CartSkeleton />}        // before the document arrives
  error={(err, retry) => <ErrorView onRetry={retry} />}
/>
```

`loading` and `error` default to the provider's `viewDefaults`. Views that the provider presents in a dialog always use `viewDefaults`, because your app doesn't render those elements.

You can mix Viewdat views and hand-written ones freely. The navigation adapter decides where each path goes.

### Regions and route screens

`<ViewdatView path>` behaves differently depending on where it sits:

- **A region** is a `ViewdatView` in your own code, such as a banner inside a hand-written screen. It sizes to its content and never scrolls. It counts as visible while it is in the viewport, unless you pass `visible`.
- **A route screen** is what `ViewdatRouteScreen` renders for a navigation route. It fills the screen, scrolls, applies the safe area, and sets the page title. It counts as visible while its route is focused and the app is in the foreground. On the web it also moves focus to itself on navigation.

```tsx
<ProfileScreen>
  <ViewdatView path="/banners/profile" />      {/* a region: renders nothing when the server answers 204 */}
  <ProfileForm />
</ProfileScreen>
```

A view with no tree (`root: null`, or a `204`) is [empty](server.md#empty-views): it renders nothing and takes no space. Its channels stay live, so the server can fill it later.

### Views from another server

Most apps talk to one server, and when a partner's content belongs in your pages, your server can [show it as a section](server.md#sections-from-another-server). When the other server's view is a widget your app places itself, such as a vendor's loyalty card or support chat, give it its own client in a nested provider:

```tsx
const vendor = createClient({ baseUrl: "https://loyalty.vendor.com/ui", catalog, part: "vendor-loyalty", headers: vendorAuth });

<ViewdatProvider client={client} registry={registry} actions={actions} theme={theme} navigation={navigation}>
  <ViewdatRouteScreen ... />
  <ViewdatProvider client={vendor} registry={registry} actions={{}} theme={theme}>
    <ViewdatView path="/card" />
  </ViewdatProvider>
</ViewdatProvider>
```

- **Each view talks to its own server.** The vendor's views load from, post events to, and stream from the vendor's server, over the vendor client's own connection.
- **Its catalog is a part of yours.** Include the vendor's catalog package in your catalog ([composing catalogs](catalogs.md#composing-catalogs)), and `part` makes the vendor client announce that part at the version your app has, so the vendor's server encodes for it.
- **You decide what it may do.** The nested provider's `actions` are the only app actions the vendor's views can call, and the vendor client's `allowUrls` the only URLs they can open. Without a `navigation` adapter, their `navigate` and `openUrl` actions fail (a `no_navigation` diagnostic, and the action's `onError`); pass one, or a wrapper of yours, to let them through.
- **Pass your `theme`** to the nested provider too, so the vendor's views look like your app (a provider doesn't inherit one). The vendor's server themes apply on top only where your theme allows it.
- **Identity is yours to pass.** The vendor client's `headers` add what the vendor's server reads, typically a short-lived token your server mints for that audience.

### View status

`useViewStatus()` describes the nearest view, for banners and refresh indicators:

| Field | |
| --- | --- |
| `status` | `"loading"`, `"ready"`, `"empty"`, or `"error"`. |
| `error` | Why the first load failed. |
| `refreshing` | A refresh is in flight. |
| `stale` | What is shown may be out of date: a refresh failed, or it came from offline storage. |
| `refreshError` | Why the last refresh failed. |
| `deferred`, `incomplete` | For [progressive loads](#progressive-documents). |

### Refreshes

The client refreshes a view by itself when it may be out of sync with the server, for example after an update it couldn't apply. It keeps what the user typed into bound inputs and resets server-written state. Every refresh keeps scroll positions and other component state where the new tree has the same nodes (the same id and type or, for nodes without an id, the same type at the same position among such siblings), so a reload that changes a few rows doesn't jump to the top. A refresh that the server or an action asks for keeps only the state keys it lists in `keep` ([protocol §6.10](../../spec/protocol.md#610-refresh)).

**A failed refresh never replaces a working view.** The view stays `ready`, with its input, and gets `stale: true` and a `refreshError`. It tries again when it next becomes visible. Only a view whose first load failed shows the error UI.

## Navigation

Pass an adapter for your router to `<ViewdatProvider navigation>`, and render `ViewdatRouteScreen` for the routes that Viewdat serves. It takes the same props as `ViewdatView`, except `path`.

For another router, write your own `NavigationAdapter`. On the web, give it `useScreenVisible: useDocumentVisible`, so views in a background tab count as hidden, and render the route's view in a `<RouteFrame path={path}>`, which is what `ViewdatRouteScreen` adds: the full height, safe areas, focus on navigation, and the page's head.

### React Router

`@viewdat/react-dom/react-router`, for React Router 7 and 8:

```tsx
function App() {
  const navigation = useReactRouterAdapter(); // call it inside the router
  return (
    <ViewdatProvider client={client} registry={registry} navigation={navigation}>
      <Routes>
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<ViewdatRouteScreen />} />
      </Routes>
    </ViewdatProvider>
  );
}
```

The React Router and Next.js adapters take the same options:

| Option | Default | |
| --- | --- | --- |
| `href` | unchanged | Maps a Viewdat path to your app's route. |
| `backFallback` | `"/"` | Where `back` goes when the page was opened directly. `false` always goes back one history entry. |
| `canGoBack` | from browser history | With a memory router, pass your own. |
| `openUrl` | a new window | Opens external URLs. |
| `Presenter` | `DialogPresenter` | Renders `modal` and `sheet` views. `false` navigates to them instead. |

`DialogPresenter` is a native `<dialog>`. Escape, a backdrop click, and the browser's back button dismiss it, and the URL doesn't change. A `Presenter` of your own calls `usePresentationHistory(onDismiss)` for the same back button.

### Next.js (App Router)

`@viewdat/react-dom/next`, for Next.js 15 and later. A server component loads the document and a client component hydrates it, with no second request:

```tsx
// app/[[...viewdat]]/page.tsx (a server component)
import { ViewdatPage } from "./viewdat-page";

export default async function Page({ params }: { params: Promise<{ viewdat?: string[] }> }) {
  const path = `/${((await params).viewdat ?? []).join("/")}`;
  const res = await fetch(`${process.env.VIEWDAT_URL}${path}`, { headers: { Accept: "application/vnd.viewdat+json" }, cache: "no-store" });
  return <ViewdatPage path={path} initialDocument={await res.json()} initialEtag={res.headers.get("etag") ?? undefined} />;
}
```

```tsx
// app/[[...viewdat]]/viewdat-page.tsx
"use client";
import { ViewdatProvider, ViewdatView, createClient } from "@viewdat/react-dom";
import { useNextAdapter } from "@viewdat/react-dom/next";
import type { Document } from "@viewdat/protocol";
import { catalog } from "@/viewdat/catalog";   // catalog.client.json, as in Setup
import { registry } from "@/viewdat/registry";   // importable on the server: no browser-only code at module level

const client = createClient({ baseUrl: process.env.NEXT_PUBLIC_VIEWDAT_URL!, catalog });

export function ViewdatPage(props: { path: string; initialDocument: Document; initialEtag?: string }) {
  const navigation = useNextAdapter();
  return (
    <ViewdatProvider client={client} registry={registry} navigation={navigation}>
      <ViewdatView {...props} />
    </ViewdatProvider>
  );
}
```

`@viewdat/react-dom/next` also has a `ViewdatRouteScreen` for the current URL. On statically rendered pages it needs a `<Suspense>` boundary above it.

### Expo Router

`@viewdat/react-native/expo-router`. Add a catch-all route and two presentation routes, each rendering `ViewdatRouteScreen`:

```tsx
// app/_layout.tsx, inside <ViewdatProvider navigation={useExpoRouterAdapter()}>
<Stack>
  <Stack.Screen name="viewdat-modal" options={{ presentation: "modal" }} />
  <Stack.Screen name="viewdat-sheet" options={{ presentation: "formSheet" }} />
</Stack>

// app/[...viewdat].tsx, app/viewdat-modal.tsx, and app/viewdat-sheet.tsx
export default function Screen() {
  return <ViewdatRouteScreen />;
}
```

To present with React Native's `Modal` instead of routes, pass `presentationRoutes: false`. Use `href` to map a Viewdat path to another route.

### React Navigation

`@viewdat/react-native/react-navigation`, for React Navigation 7 and later. `ViewdatStack` is a stack navigator with the Viewdat routes added to your own screens:

```tsx
const Stack = createNativeStackNavigator();

function Root() { // inside <NavigationContainer>
  const navigation = useReactNavigationAdapter();
  return (
    <ViewdatProvider client={client} registry={registry} navigation={navigation}>
      <ViewdatStack Stack={Stack} initialRouteName="Home">
        <Stack.Screen name="Home" component={Home} />
      </ViewdatStack>
    </ViewdatProvider>
  );
}
```

Adapter options: `route(to)` maps a path to one of your own screens, `routes` renames the Viewdat routes (`Viewdat`, `ViewdatModal`, `ViewdatSheet`; pass the same to `ViewdatStack`), and `presentationRoutes: false` presents with React Native's `Modal`.

### App menu

`useAppMenu(path, rules)` reads the app's tabs or drawer from a server view ([server guide](server.md#the-app-menu-from-the-server)), including badges, and keeps it live:

```tsx
const { menu, source } = useAppMenu("/app", {
  fallback: { kind: "tabs", items: [{ id: "home", path: "/home", label: "Home", icon: "home" }] },
  kinds: ["tabs"],           // what the shell can render (default: the fallback's kind)
  maxItems: 5,               // the default
  icons: ["home", "bag", "person"],   // default: none, so icons are dropped
});
// Render `menu.items` with your own tab bar, and open items with the navigation adapter.
```

The fallback shows until the view loads, and whenever the server's menu isn't usable. Items and icons that break the rules are dropped and reported as `menu_ignored`. `parseAppMenu(meta, rules)` applies the same rules outside React.

## App actions

App actions run code that is compiled into the app. The catalog declares them, and the app implements them:

```ts
import { defineActions } from "@viewdat/react";

export const appActions = defineActions(catalog, {
  "toast.show": ({ text, tone }) => toast(text, { tone }),
  "haptics.impact": ({ style }) => Haptics.impactAsync(style),
});
// ❌ Type error if a catalog action is missing or the params don't match.
```

Handlers may be async, and a `sequence` waits for them. The second argument is a context: `ctx.dispatch(action)` runs another action on the same view, `ctx.view.state.get(key)` reads state, and `ctx.node` and `ctx.error` describe what triggered the action.

### App actions that produce values

Some actions produce a value the view needs: a location, a picked photo, a scanned code. The document names a state key, and the handler writes the value there:

```ts
"location.get": async ({ into }, ctx) => {
  const { lat, lng } = await getLocation();
  await ctx.dispatch({ do: "setState", values: { [into]: `${lat},${lng}` } });
},
```

```jsonc
{ "do": "sequence", "actions": [
  { "do": "location.get", "into": "coords" },
  { "do": "server", "event": "stores.nearby", "send": ["coords"] }
] }
```

Every node that reads `{ "$state": "coords" }` updates at once, and the next step in the `sequence` sees the new value. Declare `into` as an ordinary string param in the catalog, so one action serves any view.

To report a failure, throw: the `sequence` stops and an `action_failed` diagnostic is reported. Only `server` actions have `onError`, so a handler that should show something on failure does it itself.

State is discarded with its view. Keep longer-lived values in the app's own storage.

## Environment

Documents can depend on the device through `$env` references ([protocol §4.4](../../spec/protocol.md#44-environment-reference)): `breakpoint`, `orientation`, `colorScheme`, and `reducedMotion`. The client knows all of them except where your breakpoints are:

```tsx
const client = createClient({
  baseUrl,
  catalog,                                           // declares a `breakpoint` token group: sm, md, lg
  breakpoints: { sm: 0, md: 600, lg: 900 },          // minimum widths in px, increasing in the catalog's order
});
```

Without `breakpoints`, breakpoint references resolve to `null` and breakpoint maps use their `base` value.

In components, `useEnv(key)` reads one fact, and `useBreakpoints()` returns the configured widths.

## Server themes

Your app has a built-in theme, and a document can name a theme from the server to lay over it ([protocol §15](../../spec/protocol.md#15-themes)). The app decides what a server theme may change:

```tsx
const brand = defineTheme(catalog, values, {
  dark: darkValues,                                                        // optional values for dark mode
  serverOverridable: ["tone.primary", "tone.accent", "radius", "fonts"],   // default: nothing
});

const client = createClient({ baseUrl, catalog, theme: "brand@1" });       // used when a document names no theme
<ViewdatProvider client={client} registry={registry} theme={brand}>
```

- **`serverOverridable`** lists token groups (`"radius"`), single tokens (`"tone.primary"`), and `"fonts"`. By default a server theme is ignored altogether. Anything not listed is ignored and reported as `theme_override_ignored`.
- **`useTheme()`** returns the merged theme of the nearest view, for your components to style themselves with. Later values win: built-in, built-in `dark`, server `tokens`, server `dark`.
- **Loading.** A view waits up to 2 seconds for its theme, then renders with the built-in one and switches when the theme arrives.
- **Fonts** must pass `allowUrls`. React Native also needs `expo-font`. There, each file is registered as `{family}-{weight}` (`Fraunces-700`, `Fraunces-400italic`), and the `400` file also as `{family}`.
- **Previews.** An editor can try out a theme that isn't on the server: `<ViewdatView path="/home" theme={draft} onThemeIgnored={setIgnored} />`. The same rules apply, and `onThemeIgnored` gets what the app doesn't allow.

## Streaming

Both parts of [streaming](../../spec/streaming.md) are off by default:

```ts
createClient({
  ...,
  streaming: {
    progressive: true,     // show the fast part of a page first
    channels: true,        // live updates
  },
});
```

On React Native, streaming uses Expo's `fetch` (`expo/fetch`, SDK 52 and later) when the app has it, and XMLHttpRequest otherwise. The XMLHttpRequest fallback ends a stream after 4 MiB (`stream_buffer_limit`). Live channels then reconnect without losing anything.

### Progressive documents

The server can send a page before its slow parts are ready. Until they arrive, it shows placeholders, which are ordinary catalog components. `useDeferred(node)` tells a placeholder whether its content failed to arrive:

```tsx
Skeleton: ({ node }) => {
  const { failed, retry } = useDeferred(node);   // { deferred, failed, retry }
  return failed ? <InlineError onRetry={retry} /> : <Shimmer />;
},
```

If the response ends early, the view keeps what it has, its status has `incomplete: true`, and `onIncomplete({ path, deferred, retry })` is called.

A response that goes silent ends the same way: when nothing arrives for as long as `timeout` (60 s), or for 45 s if `timeout` is shorter. The server sends nothing while a part renders, so if its [`deferTimeout`](server.md#progressive-documents) (30 s) or a part's own `timeout` is longer than that, set the client's `timeout` above it.

### Live channels

A document lists the channels it wants, and the client keeps one connection open for all mounted views. It reconnects by itself and catches up on what it missed ([streaming §2](../../spec/streaming.md#2-live-channels)).

`useChannelStatus()` returns `{ state, channels }` for a connection banner. `state` is `"off"`, `"idle"`, `"connecting"`, `"open"`, `"reconnecting"`, `"unauthorized"`, or `"unsupported"` (the server has no streaming).

**Don't cache HTML that holds a live document.** A view rendered into the page counts as loaded when the page was. If a CDN or browser cache serves older HTML, the view can miss updates until its next refresh. If you must cache it, call `client.refreshAll("cached")` after hydration.

## Prefetching

```tsx
<Link onPointerEnter={() => client.prefetch("/product/42")} />
```

A prefetched view opens at once, with no loading state, and then checks with the server for changes. `prefetch` never rejects: a failure is a `prefetch_failed` diagnostic.

The server can say which views a view most likely leads to, in its `meta.prefetch` ([server guide](server.md#prefetch-hints)). A second after the view is shown, the client prefetches them one at a time, up to 8, skipping the view's own path and anything that isn't a view path. A hidden view waits until it is shown again. Nothing is prefetched with the cache off (`cache: { size: 0 }`) or when the device asks to save data (`navigator.connection.saveData`).

## Offline

Local actions and app actions work offline. Server events fail at once with code `offline` and run `onError`. Viewdat never queues them: an app that needs offline writes implements an app action with its own queue.

Documents with `options.offline: true` can be saved and opened offline:

```ts
import { webStoragePersistence } from "@viewdat/client/persistence";
// React Native: import { asyncStoragePersistence } from "@viewdat/react-native";
//               persistence: asyncStoragePersistence(AsyncStorage)

createClient({
  ...,
  persistence: webStoragePersistence(),
  identity: () => auth.userId ?? "", // "": nobody is signed in
});
```

- **An app with users must set `identity`** to the user's id, even without `persistence`. Saved views are separated by it, and a view on screen starts over when it changes, so without it the next person to log in can see the previous user's views and what they typed. On logout, change the user first, then call `client.clearPersisted()`, which deletes every view saved by this client (every user's), and `client.refreshAll("logout")`. A view on screen is saved again only once it has loaded for the new user.
- **A view opened offline** is `ready` with `stale: true`, so you can show a banner.
- **`offline: "first"`** opens the saved copy whenever there is one, online too, so the view shows with no wait. It then loads again at once (a `304` when nothing changed: a copy keeps the ETag it was served with until local state changes it), and a changed document replaces the copy the way a refresh does (bound input and scroll positions are kept). The server chooses it per view (below): it suits views that are the same for everyone or change slowly, such as a home screen or a menu.
- **Reconnecting** refreshes the view. React Native has no `online` event, so call `client.refreshAll("online")` from your connectivity listener.
- **Writes** are delayed by half a second. On React Native, call `client.flushPersisted()` when `AppState` changes to `background`. The web does this by itself. Views saved with another catalog version are ignored.
- **Saved views are snapshots** ([protocol §10.1](../../spec/protocol.md#101-snapshots)): `{ path, document, etag?, catalog, locale }`, one JSON string per view under a key that starts with `viewdat:` and names the server (`baseUrl`), catalog, user, and locale. So clients of different servers or catalogs, such as a [nested vendor's](#views-from-another-server), can share one storage: each finds, and `clearPersisted()` deletes, only its own. A server-rendered page carries the same shape (`readDocumentScript()` returns one), and so do documents bundled with an app. The `Snapshot` type and `isSnapshot` come from `@viewdat/client`.
- **Images and other files** a saved view shows aren't saved with it. `onPersist(snapshot)` is called after each copy is written, so the app can keep them itself, with the service worker cache or the platform's image cache. The app knows which of its props hold images, so it walks the document for them. Copies are written after every change, so the same view comes again: skip what you already have.

  ```ts
  createClient({ ..., onPersist: ({ document }) => document && cacheImages(imagesIn(document.root)) });
  ```
- **Storage.** `webStoragePersistence({ maxEntryChars })` uses `localStorage` and skips entries over 512 Ki characters. `memoryPersistence()` is for tests. For anything else, implement `Persistence` (`get`, `set`, `delete`, `keys`). A failing store never breaks a view: it is reported as `persist_failed`.

### Documents bundled with the app

An app can ship with snapshots of some views, so they open with no network on first launch. `viewdat snapshot` loads them from your server as a signed-out client of your catalog, once per locale, and writes a JSON file:

```sh
viewdat snapshot --base-url https://api.example.com --catalog catalog.json \
  --locale en --locale fr --platform ios --out src/snapshots.json /home /menu
```

The paths can also come from a file, one per line (`--paths paths.txt`; `#` starts a comment).

```ts
import snapshots from "./snapshots.json";

createClient({ ..., seed: snapshots });
```

A seeded view opens like a saved one: at once if its document says `offline: "first"` (it then loads again), and otherwise only when the network fails. A saved copy wins over a seed, and seeds for another catalog version or locale are ignored, so rebuild them when the catalog changes.

The command refuses documents served `private` or `no-store`, which is every view that doesn't declare `varies` without `user` ([caching](server.md#caching)): they may be personal. Pass `--allow-private` for a view that is the same for every signed-out visitor. It warns when a view varies by platform or time zone, since a snapshot holds only the one the run asked for (`--platform`, default `web`; `--timezone`, default `UTC`).

## Locale and time zone

The client sends its locale and time zone with every request, and the server does all text and date formatting. They come from the device unless you set `locale` and `timezone`, for example `createClient({ locale: () => settings.language })`.

**When the language, time zone, or signed-in user changes, call `client.refreshAll(cause)`**, for example `client.refreshAll("locale")`. It refreshes every mounted view, reconnects the live channels, and empties the prefetch cache.

When the user changed, `client.refreshAll` needs [`identity`](#offline) to know it: every view then loads from scratch, so nothing the previous user saw or typed stays. For any other change, and when a visitor signs in (`identity` returned `""` before), input is kept.

## Security: which URLs can be opened

`openUrl` is the only way for a document to leave the app, and the client checks every URL against `allowUrls`. The default allows `https:`, `mailto:`, and `tel:`, and outside production builds also `http:` on `localhost`, `127.0.0.1`, and `[::1]`. Everything else, including `javascript:` and `data:`, is refused with a `url_blocked` diagnostic, and the action fails.

```ts
allowUrls: ["https:", "myapp:"]                    // schemes
allowUrls: ["https://docs.example.com/help"]       // this host, at or under this path
allowUrls: (url) => url.hostname === "example.com" // decide yourself
```

Setting `allowUrls` replaces the default list. Relative URLs resolve against `baseUrl`, and your `openUrl` gets the absolute URL. `navigate` is in-app only and refuses absolute URLs. See [security](security.md) for the rest.

## Server rendering

`@viewdat/react-dom/server` renders a document to HTML with no client and no network. For Next.js, use the [recipe above](#nextjs-app-router), which doesn't need it. Anywhere else:

```tsx
// server
import { documentScript, headTags, renderDocumentToString } from "@viewdat/react-dom/server";

const render = { registry };                              // the same options for both
const html = renderDocumentToString(doc, render);          // or renderDocumentToStream
const page = `<head>${headTags(doc)}</head><body><div id="root">${html}</div>${documentScript(doc, { etag, render })}</body>`;
```

```tsx
// client
import { readDocumentScript } from "@viewdat/react-dom";

const saved = readDocumentScript()!;
<ViewdatRouteScreen initialDocument={saved.document} initialEtag={saved.etag} initialTheme={saved.theme} />
```

`documentScript` embeds a [snapshot](#offline) (the document, its ETag, its theme, and the registry's catalog), and `readDocumentScript()` returns it. The first render uses the saved document and makes no request. Give the server and the client the same setup, or the markup won't match:

- `wrap` adds whatever your client has between the provider and the view.
- `as: "region"` renders a plain `<ViewdatView>` instead of a route screen.
- `breakpoints`, `theme`, and `allowUrls` are the same as on the client.
- `initialEnv` (`{ breakpoint: "md", colorScheme: "light" }`) is what `$env` reads until the page has hydrated. Pass the same value to `<ViewdatProvider>`. A `visible` on `breakpoint` doesn't need it: CSS picks the right variant.
- `initialTheme` is the [server theme](#server-themes) the document names. Pass it to `documentScript` too, as `theme`.

**When the markup doesn't match**, React warns about a DOM node. Passing the render options to `documentScript` as `render` makes a development build say which setting differs instead: the server records its setup next to the document, and the client reports a `hydration_mismatch` diagnostic naming each setting it has differently (`as`, `initialEnv`, `breakpoints`, the themes, `allowUrls`, or the registry). Production builds record nothing. `wrap` can't be compared, so check it when nothing else differs.

### Pages that need no client

Many pages work as plain HTML: text, images, and links. `needsClient(document, registry)` says whether a page needs the client, and why:

```ts
import { needsClient } from "@viewdat/react-dom/server";

const { needed, reasons } = needsClient(doc, registry);   // reasons: ["/root/children/2 (Button): on.press is a server action"]
```

A page needs the client for live updates (`channels`, `refreshOnFocus`), state (`$state` references and bindings), `$env` references other than `breakpoint` (CSS handles that one), `appear` and `disappear`, a component whose markup needs a script (std's `Region`, whose view loads in the browser), and every action that isn't a `navigate` or `openUrl` the component renders as a real link. std's pressable `Stack` and `Button`, and inline links in `Text` and `RichText`, are real links. Your own components say so with `staticBehavior`:

```ts
const registry = createRegistry(catalog, {
  Card: staticBehavior(Card, { links: ["press"] }),     // renders press navigations as <a href>
  Map: staticBehavior(Map, { needsScript: true }),     // draws in an effect
  ...
});
```

When `needed` is false, serve the page without the client's script. When it's true and the page is mostly read, load the client late with `hydrateOn` from `@viewdat/react-dom/loader`, a few hundred bytes:

```ts
import { hydrateOn } from "@viewdat/react-dom/loader";

hydrateOn("interaction", () => import("./hydrate.js"));   // or "idle", or "visible"
```

The tap that starts loading isn't replayed, so the first tap on a button can be lost on a slow connection, which `"idle"` mostly avoids. Links work before hydration. Text typed or boxes checked before hydration go into state: std's inputs do it, and your own bound inputs can with `useHydratedInput(id, value, write, read)`. The render worker reports `needsClient` as `live`.

### Servers in other languages

The markup comes from your registry, which is React code, so only TypeScript can render it. A Python or Rust server gets its HTML from a **render worker**: a small script of your app's that runs as its own process and answers on stdin and stdout.

```sh
npx viewdat render-worker init --registry ./src/registry   # writes render-worker.tsx; bundle it with your app
```

The server starts the worker once and asks it for pages. Each answer has the page's `body` (for the element you hydrate), `head` (the title and head tags), and `script` (the document script). The server gives it a [snapshot](#offline) of the view: the document, its ETag, and the theme the document names.

::: code-group

```python [Python]
from viewdat.render_worker import RenderWorker

worker = RenderWorker(["node", "dist/render-worker.js"])

page = await worker.render({"path": path, "document": document, "etag": etag}, initial_env={"colorScheme": "light"})
html = f"<head>{page.head}</head><body><div id=\"root\">{page.body}</div>{page.script}</body>"
```

```rust [Rust]
// viewdat = { features = ["render-worker"] }
use viewdat::render_worker::{RenderOptions, RenderWorker};

let worker = RenderWorker::new(tokio::process::Command::new("node").arg("dist/render-worker.js"));

let page = worker.render(&json!({ "path": path, "document": document, "etag": etag }), RenderOptions::default()).await?;
let html = format!("<head>{}</head><body><div id=\"root\">{}</div>{}</body>", page.head, page.body, page.script);
```

:::

Each answer also has `live`: whether the page needs the client at all ([above](#pages-that-need-no-client)). One worker process serves concurrent renders, and one that exits is started again on the next render. Rendering is CPU work on one thread, so a busy server runs several (Python `RenderWorker(cmd, processes=4)`, Rust `.processes(4)`), and each render goes to the one with the fewest in flight. A render that takes longer than the timeout (10 s by default; Python `timeout=`, Rust `.timeout(...)`) fails and stops its process, since a stuck render blocks every render on it. Give the worker the setup the client hydrates with (`wrap`, `breakpoints`, `theme`, `allowUrls` in `serveRenderWorker`'s options), as for any server rendering. A TypeScript server doesn't need a worker: it calls `renderDocumentToString`, or `createRenderWorker({ registry }).render(...)` for the same three parts.

**The worker protocol**, for a client in another language: each request is one line of JSON, `{ "id", "snapshot", "initialEnv"?, "as"? }`, and each answer one line, `{ "id", "body", "head", "script", "live" }` or `{ "id", "error": { "message" } }`. Answers may come in any order; match them by `id`.

### Head metadata

A document's `meta.head` can hold a `title`, `description`, `canonical`, `robots`, `openGraph`, `twitter`, `jsonLd`, and `alternates`. On the web, `ViewdatRouteScreen` keeps the page's head in step with it. On React Native it sets the screen title. Without `head.title`, `meta.title` is used.

## Animation

Ops can carry `animate` hints. To honor them, pass an animator to the provider. Create it once, outside your components:

```tsx
import { viewTransitions } from "@viewdat/react-dom/animate";   // React Native: layoutAnimations from "@viewdat/react-native/animate"

const animator = viewTransitions();
<ViewdatProvider animator={animator} ...>
```

Nothing animates while the user prefers reduced motion.

- **Web** uses the View Transitions API. Components opt in by rendering `data-viewdat-id={node.id}`, or you pass `find(id)`. For a named hint such as `animate: "slide"`, the element gets the `view-transition-class` `slide` (rename it with `transitions: { slide: "my-slide" }`), and `<html>` has `data-viewdat-transition="slide"` while it runs.
- **React Native** uses `LayoutAnimation`, with presets for `fade`, `slide`, and `scale`. Add your own with `layoutAnimations({ presets, default })`.

## Appear events on React Native

`useAppear` measures views against the window. Inside a scroll container, wrap the content in `<AppearViewport viewRef={scrollRef}>`, and call `notifyAppearScroll()` from the container's `onScroll`, `onLayout`, and `onContentSizeChange`. Without an `AppearViewport`, a view under a header or tab bar counts as visible. `ViewdatRouteScreen` does all of this for its own scrolling.

## Embedding a document directly (no server)

```tsx
<ViewdatView document={doc} onEvent={(req) => localHandlers[req.event]?.(req)} />
```

This renders a document you already have, such as one bundled with the app, and needs no `client`. Server events go to `onEvent`, and the ops it returns are applied. Passing a new `document` reloads the view. To edit a document, use [`@viewdat/react/editor`](editors.md).

## Testing registries

Both platform packages can render a document with your registry at several widths, environments, and themes, with no network. Snapshot the results, and changes to the catalog or registry show up as diffs:

```tsx
import { renderMatrix } from "@viewdat/react-dom/testing";

const entries = renderMatrix(fixture, {
  registry,
  breakpoints: { sm: 0, md: 600, lg: 900 },
  widths: { phone: 390, desktop: 1280 },       // or [390, 1280]
  env: [{}, { colorScheme: "dark" }],
  themes: { brand },
});
for (const e of entries) expect(e.html).toMatchSnapshot(e.name);
```

On React Native, use `await renderMatrixNative(...)` from `@viewdat/react-native/testing`, and snapshot `e.tree`. Pass `render(element)`, which renders with the test library you already use and returns the `{ type, props, children }` tree.

## Development checks

In development the client checks every document and update against the protocol's schema, and every node's props and app action's params against the catalog. Problems go to `onDiagnostic`. In production it checks only structure and limits. `validate: "always"` keeps the catalog checks on there. The catalog checks need the TypeScript catalog, not `catalog.json`.

A component that throws while rendering, in the browser or on the server, doesn't take the page with it: its node shows its `fallback`, or nothing, and `onDiagnostic` gets `render_error`. It is tried again when its props change. The first time this happens in a view, the view's components start over, so what they hold in React state is lost.

[Devtools](devtools.md) show the live tree, state, updates, and network of a running app.

### Observing the client (devtools, analytics)

`client.observe(listener)` reports what the client does, and returns a function that stops it. `client.inspect()` returns the mounted views with their documents and state.

```ts
const off = client.observe((e) => log(e));
client.inspect();   // { views: [{ viewId, path, document, state, status }] }
```

| `e.type` | When |
| --- | --- |
| `view` | A view opened, loaded, refreshed, or closed (`phase`). |
| `ops` | A batch was applied or rejected. `source` is `event`, `channel`, `local`, or `stream`. |
| `state` | State keys changed. |
| `diagnostic` | Any diagnostic, and `recovery_refresh` when the client refreshes a view by itself. |
| `request` | An HTTP request started or ended. |
| `channel` | A channel message arrived or was rejected. |
| `channelStatus` | The live connection changed. |

The fields of each are in the `ClientEvent` type. Events hold live objects, so don't change them. The code behind `observe` loads on first use: events in the first few milliseconds are missed, and `inspect()` is empty until then.
