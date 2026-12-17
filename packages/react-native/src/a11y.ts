import type { AccessibilityRole } from "react-native";
import type { A11yProps } from "@viewdat/react";

/** The React Native accessibility props that `a11yProps` returns. */
export interface NativeA11yProps {
  accessible?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityRole?: AccessibilityRole;
  accessibilityElementsHidden?: boolean;
  importantForAccessibility?: "auto" | "yes" | "no" | "no-hide-descendants";
}

/** ARIA-style tokens → React Native `accessibilityRole`. */
const NATIVE_ALIASES: Record<string, string> = {
  heading: "header",
  img: "image",
  searchbox: "search",
  slider: "adjustable",
  dialog: "none",
  presentation: "none",
};

/** Every `accessibilityRole` React Native accepts; other values are dropped rather than passed to native code. */
const NATIVE_ROLES = new Set([
  "none",
  "button",
  "dropdownlist",
  "togglebutton",
  "link",
  "search",
  "image",
  "keyboardkey",
  "text",
  "adjustable",
  "imagebutton",
  "header",
  "summary",
  "alert",
  "checkbox",
  "combobox",
  "menu",
  "menubar",
  "menuitem",
  "progressbar",
  "radio",
  "radiogroup",
  "scrollbar",
  "spinbutton",
  "switch",
  "tab",
  "tabbar",
  "tablist",
  "timer",
  "list",
  "toolbar",
  "grid",
]);

/**
 * Maps a11yLabel/a11yHint/a11yRole/a11yHidden to `accessibilityLabel`, `accessibilityHint`, `accessibilityRole`
 * (roles React Native doesn't know are dropped), and (hidden) `accessibilityElementsHidden` +
 * `importantForAccessibility="no-hide-descendants"`. Spread the result onto the view.
 */
export function a11yProps(props: A11yProps): NativeA11yProps {
  const out: NativeA11yProps = {};
  if (props.a11yLabel !== undefined) out.accessibilityLabel = props.a11yLabel;
  if (props.a11yHint !== undefined) out.accessibilityHint = props.a11yHint;
  if (props.a11yRole !== undefined) {
    const role = Object.hasOwn(NATIVE_ALIASES, props.a11yRole) ? NATIVE_ALIASES[props.a11yRole]! : props.a11yRole;
    if (NATIVE_ROLES.has(role)) out.accessibilityRole = role as AccessibilityRole;
  }
  if (props.a11yHidden === true) {
    // iOS and Android spellings.
    out.accessibilityElementsHidden = true;
    out.importantForAccessibility = "no-hide-descendants";
  }
  return out;
}
