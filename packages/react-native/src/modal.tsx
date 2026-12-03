import type { ReactNode } from "react";
import { Modal } from "react-native";
import type { PresenterProps } from "@viewdat/react";
import { ScreenScroll } from "./route-frame.js";

/**
 * Presents `modal`/`sheet` with React Native's `Modal` (iOS: full-screen /
 * page sheet), for adapters configured to use the provider's presentation
 * layer instead of routes. Its content scrolls. The hardware back button dismisses it.
 */
export function NativeModalPresenter({ presentation, onDismiss, children }: PresenterProps): ReactNode {
  return (
    <Modal visible animationType="slide" presentationStyle={presentation === "sheet" ? "pageSheet" : "fullScreen"} onRequestClose={onDismiss}>
      <ScreenScroll>{children}</ScreenScroll>
    </Modal>
  );
}
