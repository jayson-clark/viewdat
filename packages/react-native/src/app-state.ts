import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

const subscribe = (cb: () => void) => {
  const sub = AppState.addEventListener("change", cb);
  return () => sub.remove();
};
// Only `background` hides: iOS reports `inactive` for transient overlays (Face ID,
// Apple Pay, system alerts, the app switcher), during which the view is still
// shown and must not refresh-on-focus when they close.
const getSnapshot = () => AppState.currentState !== "background";

export function useAppActive(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => true);
}

/** A view's visibility for the route adapters: its route is `focused` and the app is in the foreground. */
export function useRouteVisible(focused: boolean): boolean {
  return useAppActive() && focused;
}
