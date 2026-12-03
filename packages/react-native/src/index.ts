export * from "@viewdat/react";
// The native provider: feeds the environment, frames regions, loads theme fonts with expo-font.
export { ViewdatProvider } from "./provider.js";
export { createClient, type NativeClientOptions } from "./client.js";
// The native `useAppear` (measures the view in the window); registry components import it from here, and call
// `notifyAppearScroll` from their scroll containers' `onScroll`, `onLayout` and `onContentSizeChange`.
export { useNativeAppear as useAppear, notifyAppearScroll, AppearViewport } from "./appear.js";
export { a11yProps, type NativeA11yProps } from "./a11y.js";
export { asyncStoragePersistence, type AsyncStorageLike } from "./persistence.js";
export { viewdatPathFromParams, PATH_PARAM } from "./logic.js";
// The Expo Router adapter is at "@viewdat/react-native/expo-router" (expo-router is an optional peer).
// Animations: "@viewdat/react-native/animate". The React Navigation adapter: "@viewdat/react-native/react-navigation" (an optional peer).
