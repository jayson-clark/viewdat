import type { ReactNode } from "react";
import { ViewdatRouteScreen } from "@viewdat/react-native/expo-router";

/** Presents `navigate(..., { presentation: "sheet" })` as a native form sheet. */
export default function ViewdatSheet(): ReactNode {
  return <ViewdatRouteScreen />;
}
