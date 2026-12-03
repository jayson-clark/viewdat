# @viewdat/react-dom

[Viewdat](https://github.com/jayson-clark/viewdat) for the web. It re-exports [`@viewdat/react`](https://github.com/jayson-clark/viewdat/tree/main/packages/react), so import everything from here.

```sh
npm install @viewdat/react @viewdat/react-dom react react-dom react-router
```

```tsx
import { ViewdatProvider, createClient } from "@viewdat/react-dom";
import { ViewdatRouteScreen, useReactRouterAdapter } from "@viewdat/react-dom/react-router";

const client = createClient({ baseUrl: "https://api.example.com", catalog });

function App() {
  const navigation = useReactRouterAdapter();
  return (
    <ViewdatProvider client={client} registry={registry} navigation={navigation}>
      <Routes>
        <Route path="*" element={<ViewdatRouteScreen />} />
      </Routes>
    </ViewdatProvider>
  );
}
```

| Entry | |
| --- | --- |
| `@viewdat/react-dom/react-router` | React Router 7 and 8 |
| `@viewdat/react-dom/next` | Next.js App Router, 15 and later |
| `@viewdat/react-dom/server` | Server rendering |
| `@viewdat/react-dom/animate` | View transitions |
| `@viewdat/react-dom/testing` | Snapshots of your components |

Requires React 19. See the [client guide](https://jayson-clark.github.io/viewdat/guide/client) and the [web example](https://github.com/jayson-clark/viewdat/tree/main/examples/web).

MIT licensed.
