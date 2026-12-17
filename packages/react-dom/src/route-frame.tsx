import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { RouteScreenContext, type RouteScreen } from "@viewdat/react/internal";
import { HeadManager } from "./head.js";

const route: RouteScreen = { Inside: HeadManager };

const frame: CSSProperties = {
  minHeight: "100dvh",
  boxSizing: "border-box",
  paddingTop: "env(safe-area-inset-top)",
  paddingRight: "env(safe-area-inset-right)",
  paddingBottom: "env(safe-area-inset-bottom)",
  paddingLeft: "env(safe-area-inset-left)",
  outline: "none",
};

/** Props of `RouteFrame`. */
export interface RouteFrameProps {
  /** The route's Viewdat path: when it changes, focus moves to the frame (the screen reader announces the new page). */
  path: string;
  className?: string | undefined;
  /** Merged over the frame's own style (`minHeight: "100dvh"`, safe-area padding). */
  style?: CSSProperties | undefined;
  children?: ReactNode;
}

/**
 * What `ViewdatRouteScreen` renders around the route's view: it fills the screen, the page scrolls (the view never
 * does), it keeps clear of the safe areas, moves focus to itself when the route changes, and keeps the
 * document title and head tags (`meta.head`) in step with the view. Server rendering uses it too, so the markup hydrates.
 */
export function RouteFrame({ path, className, style, children }: RouteFrameProps): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef(path);
  useEffect(() => {
    if (last.current === path) return;
    last.current = path;
    ref.current?.focus({ preventScroll: true });
  }, [path]);
  return (
    <RouteScreenContext value={route}>
      <div ref={ref} tabIndex={-1} className={className} style={style ? { ...frame, ...style } : frame}>
        {children}
      </div>
    </RouteScreenContext>
  );
}
