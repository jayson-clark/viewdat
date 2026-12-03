import type { ReactNode } from "react";
import type { ViewdatProviderProps } from "@viewdat/react";
import { CoreProvider } from "@viewdat/react/internal";
import { webPlatform } from "./platform.js";

/**
 * `ViewdatProvider` for the web: feeds the browser's viewport size, `prefers-color-scheme` and
 * `prefers-reduced-motion` into the client's environment (`$env`), renders `visible` on `$env.breakpoint` with
 * CSS (so server and client markup match), frames regions, and loads theme fonts with `FontFace`.
 */
export function ViewdatProvider(props: ViewdatProviderProps): ReactNode {
  return <CoreProvider {...props} platform={webPlatform} />;
}
