# @viewdat/devtools

Devtools for [Viewdat](https://github.com/jayson-clark/viewdat): the live tree, state, updates, channels, network, and diagnostics of a development build, in a local web app.

```sh
npm install -D @viewdat/cli @viewdat/devtools
npx viewdat devtools
```

```ts
import { connectDevtools } from "@viewdat/devtools/bridge";

connectDevtools(client, { name: "my app" });
```

It works in browsers and React Native, and does nothing in production builds. See the [devtools guide](https://jayson-clark.github.io/viewdat/guide/devtools).

MIT licensed.
