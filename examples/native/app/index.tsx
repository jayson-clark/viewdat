import type { ReactNode } from "react";
import { View } from "react-native";
import { ViewdatView } from "@viewdat/react-native";

/**
 * The server's home screen, with a region above it: `/regions/promo` is a view of its own, embedded in this
 * hand-written screen. It sizes to its content, and takes no space when the server answers 204 (an empty view).
 */
export default function Home(): ReactNode {
  return (
    <View style={{ flex: 1 }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 8 }}>
        <ViewdatView path="/regions/promo" />
      </View>
      <ViewdatView path="/" />
    </View>
  );
}
