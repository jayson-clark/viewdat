import type { ReactNode } from "react";
import { View } from "react-native";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ViewdatProvider } from "@viewdat/react-native";
import { layoutAnimations } from "@viewdat/react-native/animate";
import { useExpoRouterAdapter } from "@viewdat/react-native/expo-router";
import { appActions } from "../src/actions";
import { client } from "../src/client";
import { registry } from "../src/registry";
import { viewDefaults } from "../src/view-defaults";
import { theme, usePalette } from "../src/theme";
import { ToastHost } from "../src/toast";

// `animate` hints in server ops (a removed cart item) run as layout animations, unless the OS asks for reduced motion.
const animator = layoutAnimations();

export default function RootLayout(): ReactNode {
  // navigate → router.push/replace; modal/sheet → the viewdat-modal/viewdat-sheet routes below.
  const navigation = useExpoRouterAdapter();
  const palette = usePalette();
  return (
    <SafeAreaProvider>
      {/* viewDefaults: loading/error UI for every Viewdat view (routes and presented ones). */}
      <ViewdatProvider
        client={client}
        registry={registry}
        theme={theme}
        actions={appActions}
        navigation={navigation}
        viewDefaults={viewDefaults}
        animator={animator}
      >
        <View style={{ flex: 1, backgroundColor: palette.background }}>
          <Stack
            screenOptions={{
              headerStyle: { backgroundColor: palette.card },
              headerTintColor: palette.tone.primary,
              headerTitleStyle: { color: palette.text },
              contentStyle: { backgroundColor: palette.background },
            }}
          >
            <Stack.Screen name="index" options={{ title: "Viewdat" }} />
            <Stack.Screen name="[...viewdat]" options={{ title: "" }} />
            <Stack.Screen name="viewdat-modal" options={{ presentation: "modal", title: "" }} />
            <Stack.Screen
              name="viewdat-sheet"
              options={{ presentation: "formSheet", headerShown: false, sheetAllowedDetents: [0.5, 1], sheetGrabberVisible: true }}
            />
          </Stack>
          <ToastHost />
        </View>
        <StatusBar style={palette.scheme === "dark" ? "light" : "dark"} />
      </ViewdatProvider>
    </SafeAreaProvider>
  );
}
