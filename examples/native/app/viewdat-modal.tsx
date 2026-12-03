import type { ReactNode } from "react";
import { ViewdatRouteScreen } from "@viewdat/react-native/expo-router";

/** Presents `navigate(..., { presentation: "modal" })`; the Viewdat path arrives as a reserved search param. */
export default function ViewdatModal(): ReactNode {
  return <ViewdatRouteScreen />;
}
