# Devtools

`viewdat devtools` serves a local web app that shows what a development build of your app is doing: the live tree, state, ops, channels, network, and diagnostics. It works with web and React Native clients.

## Quickstart

1. Install the CLI and the bridge in your app:

   ```sh
   npm i -D @viewdat/cli @viewdat/devtools
   npx viewdat devtools            # http://127.0.0.1:7357
   ```

2. Connect your development client (no-op in production builds):

   ```ts
   import { connectDevtools } from "@viewdat/devtools/bridge";

   connectDevtools(client, { name: "my app" }); // returns disconnect()
   ```

3. Open the printed URL. The app appears in the header's picker.

Flags:

```sh
npx viewdat devtools --port 7400 --host 0.0.0.0
npx viewdat devtools --allow-origin http://192.168.1.5:5173   # repeatable
```

`--port` defaults to 7357 (`0` picks a free port). `--host` defaults to `127.0.0.1`; bind `0.0.0.0` only when a phone or another machine must reach it.

## Connecting an app

| `connectDevtools` option | Default | |
| --- | --- | --- |
| `url` | `ws://localhost:7357` | The devtools server. |
| `name` | the page's host | Shown in the app picker. |
| `ring` | 200 | Events kept while disconnected, and sent on the next connect. |
| `maxBytes` | 262,144 | The largest message. A larger event is cut short. |

- **Web:** the default URL works from a page on `localhost`. A page served from another host (a LAN IP for testing on a phone) needs `--allow-origin` for that origin.
- **React Native on a device:** use your computer's LAN IP and start the server with `--host 0.0.0.0`: `connectDevtools(client, { url: "ws://192.168.1.20:7357" })`.
- **iOS simulator:** `ws://localhost:7357`.
- **Android emulator:** `ws://10.0.2.2:7357` (the emulator's alias for the host).

If the server isn't running, the bridge keeps retrying in the background. The browser logs each failed attempt in its console as a network error, which is harmless.

## Panels

- **Views:** the connected app's views and a collapsible tree of the selected view's document. Selecting a node shows its `type`, `id`, `props`, `on`, and `visible` as JSON.
- **State:** the selected view's state map, live.
- **Ops:** every applied batch with its source (`event`, `channel`, `local`, `stream`), time, ops, and result. Filter by source or by failures; select a row for the full JSON.
- **Channels:** connection state, the last `seq` and message count per channel, and a log of channel messages.
- **Network:** document, event, and stream requests with method, URL, status, duration, and size.
- **Diagnostics:** everything the client reports to `onDiagnostic`.

Each log keeps the last 1,000 entries. Several apps can connect at once; pick one in the header.

## Security

**Devtools have no authentication, so don't expose them on an untrusted network.** By default the server listens only on your own machine.

- A web page you visit can't read what your app sends: the server refuses `Host` headers that name another domain, and cross-origin UI connections.
- Pages on `localhost`, `127.0.0.1`, or `[::1]` can connect as apps, and so can React Native and Node. Any other origin needs `--allow-origin`.
- Memory is bounded: at most 16 apps, and about 8 MB of recent messages for each.

## Production builds

`connectDevtools` does nothing in a production build (`process.env.NODE_ENV === "production"`), and bundlers drop its code. Without a bundler or a global `process`, it is off too.

## Building from source

`pnpm build` doesn't build the devtools UI. Run `pnpm --filter @viewdat/devtools build:ui` too.
