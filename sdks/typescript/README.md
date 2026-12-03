# @viewdat/server

The TypeScript server SDK for [Viewdat](https://github.com/jayson-clark/viewdat), a server-driven UI protocol. Your server describes views as JSON built from a typed component catalog, and native and web clients render them.

## Install

```sh
npm install @viewdat/server @viewdat/catalog zod
```

Runs on Node 22 or newer, Bun, and Deno. Cloudflare Workers and other Fetch runtimes should work but are untested.

## JSX

JSX needs no React. Set this in `tsconfig.json`:

```json
{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "@viewdat/server" } }
```

You can also build views without JSX, because components are plain functions: `Button({ label: "Wave", onPress: server("wave") })`.

## Quick start

The package is ESM, so set `"type": "module"` in `package.json`. A catalog lists the components your clients can render:

```ts
// catalog.ts
import { z } from "zod";
import { component, defineCatalog } from "@viewdat/catalog";

export const catalog = defineCatalog({
  name: "hello",
  version: 1,
  components: {
    Stack: component({ children: true }),
    Text: component({ props: z.object({ text: z.string() }) }),
    Button: component({ props: z.object({ label: z.string() }), events: ["press"] }),
  },
});
```

The server builds views from it. An event handler returns the changes to make:

```tsx
// server.tsx
import { z } from "zod";
import { components, createApp, event, ops, server } from "@viewdat/server";
import { catalog } from "./catalog.js";

const { Stack, Text, Button } = components(catalog); // typed from your catalog

const app = createApp({ catalog });

app.view("/", {
  render: () => ({
    root: (
      <Stack>
        <Text id="greeting" text="Hello, Viewdat" />
        <Button label="Wave" onPress={server("wave", { args: { times: 2 } })} />
      </Stack>
    ),
  }),
  events: {
    wave: event({
      args: z.object({ times: z.number().int() }),
      handler: (_ctx, { times }) => [ops.replace(<Text id="greeting" text={"👋".repeat(times)} />)],
    }),
  },
});

await app.serve(); // http://127.0.0.1:8787
```

```sh
npx tsx server.tsx
curl -H 'Viewdat-Protocol: 1.0' localhost:8787/
```

## Serving

`app.serve({ host, port })` runs `node:http`. It closes streams and then the server on `SIGINT` and `SIGTERM`, and cuts off whatever is still running after 10 s (`shutdownTimeout`).

On Bun, Deno, and other Fetch runtimes, `export default app.fetch`. For your own Node server, or Express:

```ts
import { createServer } from "node:http";
import { toNodeListener } from "@viewdat/server/node";

createServer(toNodeListener(app, { publicUrl: "https://shop.example" })).listen(8787);
```

| Option | Default | |
|---|---|---|
| `publicUrl` | none | The origin your app is served under. Recommended in production: the `Host` header is then ignored. |
| `trustProxy` | `false` | Take the origin from `X-Forwarded-Proto` and `X-Forwarded-Host`. Only behind a proxy that overwrites them. |
| `maxBodyBytes` | the app's | Larger requests get `413`. |
| `onError` | the app's logger | Called when the adapter itself fails. |

With neither `publicUrl` nor `trustProxy`, the origin comes from the `Host` header, and a malformed one gets `400`. `app.serve` takes the same options as `listener`.

## Entry points

| Import | Holds |
|---|---|
| `@viewdat/server` | The app, builders, actions, and ops |
| `@viewdat/server/node` | `toNodeListener` |
| `@viewdat/server/testing` | `testClient` |
| `@viewdat/server/redis` | `RedisBackend`, to run several stream instances (`npm install redis`) |
| `@viewdat/server/channels` | `MemoryBackend`, and the types for writing your own backend |

`RedisBackend` takes a `url` or your own node-redis `client`, plus `prefix` (default `viewdat`), `replay: { ms, batches }` (2 minutes, 1,000), and `logger`.

## Documentation

- [Server guide](https://jayson-clark.github.io/viewdat/guide/server): events, live updates, progressive loading, themes, testing, and every option.
- [Deployment](https://jayson-clark.github.io/viewdat/guide/deployment) and [security](https://jayson-clark.github.io/viewdat/guide/security).
- [Protocol](https://jayson-clark.github.io/viewdat/spec/protocol).

## License

MIT
