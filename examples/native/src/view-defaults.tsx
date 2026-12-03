import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { ViewError } from "@viewdat/client";
import { VIEWDAT_URL } from "./config";
import { usePalette } from "./theme";

/** Shown by every Viewdat route before its document arrives. */
export function Loading(): ReactNode {
  const palette = usePalette();
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: palette.background }}>
      <ActivityIndicator accessibilityLabel="Loading" />
    </View>
  );
}

/** Shown when a view failed to load. */
export function LoadError({ error, retry }: { error: ViewError; retry: () => void }): ReactNode {
  const palette = usePalette();
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24, backgroundColor: palette.background }}>
      <Text style={{ color: palette.text, fontSize: 18, fontWeight: "700" }} accessibilityRole="header">
        {error.kind === "not_found" ? "Not found" : "Couldn't load this page"}
      </Text>
      <Text style={{ color: palette.secondaryText, textAlign: "center" }}>
        {error.kind === "network" ? `Is the example server running at ${VIEWDAT_URL}?` : error.message}
      </Text>
      <Pressable
        onPress={retry}
        accessibilityRole="button"
        style={{ paddingVertical: 10, paddingHorizontal: 20, borderRadius: 10, backgroundColor: palette.tone.primary }}
      >
        <Text style={{ color: palette.onTone, fontWeight: "600" }}>Try again</Text>
      </Pressable>
    </View>
  );
}

export const viewDefaults = {
  loading: <Loading />,
  error: (error: ViewError, retry: () => void) => <LoadError error={error} retry={retry} />,
};
