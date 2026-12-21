# @viewdat/client

The [Viewdat](https://github.com/jayson-clark/viewdat) client core: it loads views, applies updates, dispatches actions, and keeps live channels open. It renders nothing.

**Apps don't install this package themselves.** Use [`@viewdat/react-dom`](https://www.npmjs.com/package/@viewdat/react-dom) or [`@viewdat/react-native`](https://www.npmjs.com/package/@viewdat/react-native), and import `createClient` from there. They are built on this package and set the right platform.

To build a client for another UI framework, start here:

```ts
import { createClient, type ViewHost } from "@viewdat/client";
import catalog from "./catalog.client.json";

declare const host: ViewHost; // your navigation and app actions

const client = createClient({ baseUrl: "https://api.example.com/ui", catalog, platform: "web" });
const view = client.openView("/cart", host);
await view.load();
```

`@viewdat/client/persistence` has the stores for offline documents. `@viewdat/client/internal` has the pieces the official packages build on, with no stability promise.

See the [client guide](https://jayson-clark.github.io/viewdat/guide/client) for the options and features.

MIT licensed.
