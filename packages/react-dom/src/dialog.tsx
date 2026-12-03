import { useId, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PresenterProps } from "@viewdat/react";
import { usePresentationHistory } from "./history.js";

// The dialog fills the viewport (its own backdrop and the click target for dismissing); the panel is the visible box.
const overlay: CSSProperties = {
  position: "fixed",
  inset: 0,
  width: "100%",
  height: "100%",
  maxWidth: "none",
  maxHeight: "none",
  margin: 0,
  padding: 0,
  border: "none",
  background: "rgba(0, 0, 0, 0.4)",
  overscrollBehavior: "contain",
  // Only rendered open, so flex is safe here (a closed <dialog> must stay display: none).
  display: "flex",
  justifyContent: "center",
};
const panels: Record<PresenterProps["presentation"], { overlay: CSSProperties; panel: CSSProperties }> = {
  modal: {
    overlay: { alignItems: "center" },
    panel: {
      maxWidth: "min(640px, 100vw)",
      maxHeight: "100vh",
      overflow: "auto",
      overscrollBehavior: "contain",
      background: "Canvas",
      color: "CanvasText",
      borderRadius: 12,
    },
  },
  sheet: {
    overlay: { alignItems: "flex-end" },
    panel: {
      width: "min(640px, 100vw)",
      maxHeight: "90vh",
      overflow: "auto",
      overscrollBehavior: "contain",
      background: "Canvas",
      color: "CanvasText",
      borderRadius: "12px 12px 0 0",
    },
  },
};

const DEFAULT_LABELS: Record<PresenterProps["presentation"], string> = { modal: "Dialog", sheet: "Sheet" };

// Native modal dialogs don't lock the page's scroll; one lock is shared by every open dialog.
let locks = 0;
let savedOverflow = "";
function lockScroll(): () => void {
  if (locks++ === 0) {
    savedOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
  }
  return () => {
    if (--locks === 0) document.documentElement.style.overflow = savedOverflow;
  };
}

/**
 * The default web presenter for `presentation: "modal" | "sheet"`: a native `<dialog>` opened with
 * `showModal()`, portaled to `document.body`. The browser makes the rest of the page inert, traps
 * focus, moves focus in on open and back on close, and stacks nested dialogs.
 *
 * - Named by the presented view's first heading (`aria-labelledby`), else `aria-label`
 *   "Dialog"/"Sheet". The name is resolved when the dialog opens and, if the view had not
 *   loaded yet, again when focus first moves inside it.
 * - Escape, a backdrop click and browser back (see `usePresentationHistory`) dismiss it.
 * - The page doesn't scroll behind it.
 *
 * Style it with `[data-viewdat-presentation]` (the `<dialog>`). Loading/error UI comes from the
 * provider's `viewDefaults`.
 */
export function DialogPresenter({ presentation, onDismiss, children }: PresenterProps): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const named = useRef(false);
  const titleId = useId();
  usePresentationHistory(onDismiss);

  const name = () => {
    const el = dialog.current;
    if (!el || named.current) return;
    const heading = el.querySelector<HTMLElement>('h1, h2, h3, h4, h5, h6, [role="heading"]');
    if (heading) {
      heading.id ||= titleId;
      el.setAttribute("aria-labelledby", heading.id);
      el.removeAttribute("aria-label");
      named.current = true;
    } else el.setAttribute("aria-label", DEFAULT_LABELS[presentation] ?? DEFAULT_LABELS.modal);
  };

  // Before paint, and its cleanup runs while the dialog is still attached, so `close()` restores focus.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `name` only touches refs and constants; the effect runs once per mount.
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    name();
    const unlock = lockScroll();
    return () => {
      unlock();
      el.close();
    };
  }, []);

  const style = panels[presentation] ?? panels.modal;
  const content = (
    <dialog
      ref={dialog}
      data-viewdat-presentation={presentation}
      style={{ ...overlay, ...style.overlay }}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return; // a file input's own `cancel` bubbles
        e.preventDefault(); // dismissing unmounts the dialog; the presenter's state decides, not the browser
        onDismiss();
      }}
      onFocus={name}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div style={style.panel}>{children}</div>
    </dialog>
  );
  return typeof document === "undefined" ? content : createPortal(content, document.body);
}
