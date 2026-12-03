import { Platform } from "react-native";

/**
 * The example server (`pnpm --filter @example/server start`, port 8787).
 * The Android emulator reaches the host machine at 10.0.2.2; the iOS
 * simulator shares the host's network. Override with EXPO_PUBLIC_VIEWDAT_URL
 * (e.g. your machine's LAN address when running on a device).
 */
export const VIEWDAT_URL: string =
  process.env.EXPO_PUBLIC_VIEWDAT_URL ?? Platform.select({ android: "http://10.0.2.2:8787", default: "http://localhost:8787" });
