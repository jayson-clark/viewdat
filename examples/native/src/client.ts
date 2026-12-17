import { createClient } from "@viewdat/react-native";
import { catalog } from "@example/catalog/client";
import { shopBreakpoints } from "@example/catalog/theme";
import { VIEWDAT_URL } from "./config";

/** One client for the app; `platform` comes from Platform.OS. */
export const client = createClient({
  baseUrl: VIEWDAT_URL,
  catalog,
  // The widths behind `$env.breakpoint` (the home page's aside is hidden below md) and std's responsive layout props.
  breakpoints: shopBreakpoints,
  // Progressive views (the home page's recommendations) and live channels (the cart).
  streaming: { progressive: true, channels: true },
  onDiagnostic: (d) => {
    if (__DEV__) console.warn("[viewdat]", d.code, d.message, d.path ?? "");
  },
});
