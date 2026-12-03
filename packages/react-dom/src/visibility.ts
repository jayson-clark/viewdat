import { useSyncExternalStore } from "react";

const subscribe = (cb: () => void) => {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", cb);
  return () => document.removeEventListener("visibilitychange", cb);
};
const getSnapshot = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/** Whether the page is visible (not a background tab). Used as the web adapter's `useScreenVisible`. */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => true);
}
