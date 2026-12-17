import { useMemo } from "react";
import { useViewdatContext } from "./context.js";

const MAX_REMEMBERED = 500;

/** Last measured heights per client (or per provider without one), by node id; the oldest are dropped past `MAX_REMEMBERED`. */
const heights = new WeakMap<object, Map<string, number>>();

/** What `usePlaceholderHeight` returns. */
export interface PlaceholderHeight {
  /** The last height recorded for this node's id, or undefined: fall back to the server's estimate. */
  height: number | undefined;
  /** Records the node's measured height (px or points). Call it from the component that renders the real content, on layout. */
  record(height: number): void;
}

const none: PlaceholderHeight["record"] = () => {};

/**
 * Remembers the last measured height of a windowed page by node id (in memory, per client), so
 * its `PagePlaceholder` reserves exactly the space the real page took and the scroll position
 * doesn't jump when the page is swapped out and back (see "Long feeds: windowing").
 *
 * The real page's component calls `record` when it lays out; the placeholder, which has the
 * same id, reads `height`:
 *
 * ```tsx
 * PagePlaceholder: ({ node, props }) => {
 *   const { height } = usePlaceholderHeight(node);
 *   return <div style={{ height: height ?? props.estimatedHeight }} />;
 * }
 * ```
 */
export function usePlaceholderHeight(node: { id?: string | undefined } | string | undefined): PlaceholderHeight {
  const { client, rt } = useViewdatContext();
  const id = typeof node === "string" ? node : node?.id;
  const key: object = client ?? rt;
  const map = heights.get(key);
  const height = id === undefined ? undefined : map?.get(id);
  const record = useMemo(
    () =>
      id === undefined
        ? none
        : (h: number) => {
            if (!(h >= 0) || !Number.isFinite(h)) return;
            let m = heights.get(key);
            if (!m) heights.set(key, (m = new Map()));
            m.delete(id); // re-insert: most recent last
            m.set(id, h);
            if (m.size > MAX_REMEMBERED) m.delete(m.keys().next().value!);
          },
    [key, id],
  );
  return { height, record };
}
