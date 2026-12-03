import type { ReactNode } from "react";
import { ViewdatRouteScreen } from "@viewdat/react-native/expo-router";

/** Every other path is a Viewdat view: `/cart`, `/feed`, `/welcome?email=…` (the query string is kept). */
export default function ViewdatCatchAll(): ReactNode {
  return <ViewdatRouteScreen />;
}
