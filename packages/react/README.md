# @viewdat/react

React bindings for [Viewdat](https://github.com/jayson-clark/viewdat), a server-driven UI protocol. Install it together with the package for your platform, which re-exports everything here:

- Web: [`@viewdat/react-dom`](https://github.com/jayson-clark/viewdat/tree/main/packages/react-dom)
- React Native and Expo: [`@viewdat/react-native`](https://github.com/jayson-clark/viewdat/tree/main/packages/react-native)

```sh
npm install @viewdat/react @viewdat/react-dom react react-dom
```

```tsx
import { ViewdatProvider, ViewdatView, createClient, createRegistry } from "@viewdat/react-dom";

const client = createClient({ baseUrl: "https://api.example.com", catalog });
const registry = createRegistry(catalog, { Text: ({ props }) => <p>{props.text}</p>, /* one per component */ });

<ViewdatProvider client={client} registry={registry}>
  <ViewdatView path="/home" />
</ViewdatProvider>;
```

`@viewdat/react/editor` is for [building editors](https://jayson-clark.github.io/viewdat/guide/editors). `@viewdat/react/internal` has no stability promise.

Requires React 19. See the [client guide](https://jayson-clark.github.io/viewdat/guide/client).

MIT licensed.
