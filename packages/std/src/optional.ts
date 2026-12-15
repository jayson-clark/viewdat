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
