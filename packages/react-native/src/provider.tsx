import type { ReactNode } from "react";
import type { ViewdatProviderProps } from "@viewdat/react";
import { CoreProvider } from "@viewdat/react/internal";
import { nativePlatform } from "./platform.js";

/**
 * `ViewdatProvider` for React Native: feeds the window size, `Appearance` and the reduce-motion setting into
 * the client's environment (`$env`), frames regions, and loads theme fonts with `expo-font` (an optional peer).
 */
export function ViewdatProvider(props: ViewdatProviderProps): ReactNode {
  return <CoreProvider {...props} platform={nativePlatform} />;
}
