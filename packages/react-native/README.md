# @viewdat/react-native

[Viewdat](https://github.com/jayson-clark/viewdat) for React Native. It re-exports [`@viewdat/react`](https://github.com/jayson-clark/viewdat/tree/main/packages/react), so import everything from here.

```sh
npx expo install @viewdat/react @viewdat/react-native
```

```tsx
// app/_layout.tsx
import { Stack } from "expo-router";
import { ViewdatProvider, createClient } from "@viewdat/react-native";
import { useExpoRouterAdapter } from "@viewdat/react-native/expo-router";

const client = createClient({ baseUrl: "https://api.example.com", catalog });

export default function Layout() {
  const navigation = useExpoRouterAdapter();
  return (
    <ViewdatProvider client={client} registry={registry} navigation={navigation}>
      <Stack>
        <Stack.Screen name="viewdat-modal" options={{ presentation: "modal" }} />
        <Stack.Screen name="viewdat-sheet" options={{ presentation: "formSheet" }} />
      </Stack>
    </ViewdatProvider>
  );
}

// app/[...viewdat].tsx, app/viewdat-modal.tsx, and app/viewdat-sheet.tsx
import { ViewdatRouteScreen } from "@viewdat/react-native/expo-router";

export default function Screen() {
  return <ViewdatRouteScreen />;
}
```

| Entry | |
| --- | --- |
| `@viewdat/react-native/expo-router` | Expo Router |
| `@viewdat/react-native/react-navigation` | React Navigation 7 and later |
| `@viewdat/react-native/animate` | Layout animations |
| `@viewdat/react-native/testing` | Snapshots of your components |

Requires React 19 and React Native 0.78 or later. Server theme fonts also need `expo-font`. See the [client guide](https://jayson-clark.github.io/viewdat/guide/client) and the [native example](https://github.com/jayson-clark/viewdat/tree/main/examples/native).

MIT licensed.
