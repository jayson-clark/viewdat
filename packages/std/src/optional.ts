// The optional native modules std's React Native components use when the app has them (peer dependencies it may
// not install). Each `require` is a literal in a `try`, so Metro bundles the module when it is there and treats it as
// optional when it isn't.
import type { ComponentType } from "react";

// Declared here so no Node or bundler typings are needed; Metro resolves the literal calls below.
declare const require: (id: string) => unknown;

/** The part of `@react-native-community/datetimepicker` std uses. */
export interface DatePickerModule {
  default: ComponentType<any>;
  DateTimePickerAndroid?: { open(options: Record<string, unknown>): void };
}

/** `@react-native-community/datetimepicker`, or null. */
export function datePickerModule(): DatePickerModule | null {
  try {
    const m = require("@react-native-community/datetimepicker") as Partial<DatePickerModule> | undefined;
    return m?.default ? (m as DatePickerModule) : null;
  } catch {
    return null;
  }
}

/** The part of `expo-video` std uses. */
export interface VideoModule {
  useVideoPlayer(source: { uri: string; contentType?: string }, setup?: (player: VideoPlayerLike) => void): VideoPlayerLike;
  VideoView: ComponentType<any>;
}
export interface VideoPlayerLike {
  loop: boolean;
  muted: boolean;
  currentTime: number;
  play(): void;
  pause(): void;
  addListener(event: "playingChange", listener: (payload: { isPlaying: boolean }) => void): { remove(): void };
  addListener(event: "playToEnd", listener: () => void): { remove(): void };
}

/** `expo-video`, or null. */
export function videoModule(): VideoModule | null {
  try {
    const m = require("expo-video") as Partial<VideoModule> | undefined;
    return m?.useVideoPlayer && m.VideoView ? (m as VideoModule) : null;
  } catch {
    return null;
  }
}

/** The part of `react-native-webview` std uses. */
export interface WebViewModule {
  WebView: ComponentType<any>;
}

/** `react-native-webview`, or null. */
export function webViewModule(): WebViewModule | null {
  try {
    const m = require("react-native-webview") as Partial<WebViewModule> | undefined;
    return m?.WebView ? (m as WebViewModule) : null;
  } catch {
    return null;
  }
}
