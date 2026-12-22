import { Children, createContext, useContext, useLayoutEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { useBreakpoints, useEnv } from "@viewdat/react-native";
import { hasFraction, levelAt, levelsOf, orderOf, ParentContext, type BoxSize, type FlexParent, type Level, type Props, type Style } from "../layout.js";
import { levelOf } from "@viewdat/catalog/runtime";

// ── Responsive styles ──
// Breakpoint maps resolve against `$env.breakpoint`, in the catalog's order, so layout agrees with `visible` and
// bindings. Without configured widths, the `base` values apply. A node re-renders on a change only when one of its
// props (or the parent's direction, gap or alignment) is a map.

/** The layout level of a node: the breakpoints in effect, followed only when one of its props (or its parent's layout) is a map. */
export function useLevel(p: Props, parent: FlexParent | null): Level {
  const order = useBreakpoints()?.order ?? NONE;
  const breakpoint = useEnv("breakpoint", levelsOf(p, parent, order).length > 0);
  return levelAt(order, breakpoint === undefined ? 0 : levelOf(order, breakpoint));
}

const NONE: readonly string[] = [];

/** React Native's names for CSS's logical inline border sides and corners; it has no per-side border style (borders are solid). */
const NATIVE_BORDER: Record<string, string | null> = {
  borderStartStartRadius: "borderTopStartRadius",
  borderStartEndRadius: "borderTopEndRadius",
  borderEndStartRadius: "borderBottomStartRadius",
  borderEndEndRadius: "borderBottomEndRadius",
  borderInlineStartWidth: "borderStartWidth",
  borderInlineStartColor: "borderStartColor",
  borderInlineEndWidth: "borderEndWidth",
  borderInlineEndColor: "borderEndColor",
  borderTopStyle: null,
  borderBottomStyle: null,
  borderInlineStartStyle: null,
  borderInlineEndStyle: null,
};

/** A shared layout style in React Native's terms: its names for the border sides, and a gradient for older versions too. */
export function nativeStyle(style: Style): Style {
  const borders = "borderTopWidth" in style || "borderBottomWidth" in style || "borderInlineStartWidth" in style || "borderInlineEndWidth" in style;
  if (!borders && !("borderStartStartRadius" in style) && !("backgroundImage" in style)) return style;
  const out: Style = {};
  for (const [k, v] of Object.entries(style)) {
    const key = k in NATIVE_BORDER ? NATIVE_BORDER[k] : k;
    if (key) out[key] = v;
  }
  return withGradient(out, style.backgroundImage as string | undefined);
}

/** A CSS gradient as a background: `backgroundImage`, which earlier React Native versions call `experimental_backgroundImage`. */
export const withGradient = <T extends object>(style: T, gradient: string | undefined): T =>
  gradient ? { ...style, backgroundImage: gradient, experimental_backgroundImage: gradient } : style;

// ── Fractions ──
// Native styles have no `calc`, so a fraction of a container with a gap needs the container's size. It is measured
// before paint, and only for containers that have such a child. The result is still a percentage, so a container
// that fits its content never shrinks around its own measurement.

/** The flex container `props` is in, with its content size when a fraction needs it. */
function useParent(props: Props): FlexParent | null {
  const parent = useContext(ParentContext);
  const gapped = parent?.gap !== undefined || parent?.gapX !== undefined || parent?.gapY !== undefined;
  const follow = gapped && hasFraction(props) ? parent?.follow : undefined;
  const [content, setContent] = useState<BoxSize | null>(null);
  useLayoutEffect(() => follow?.(setContent), [follow]);
  return parent && follow && content ? { ...parent, content } : parent;
}

/** What a container tells its children, and the `onLayout` that keeps its size current while one follows it. */
export function useFlexParent({ direction = "column", gap, gapX, gapY, align }: Props, ref: { current: any }, style: Style) {
  const [followed, setFollowed] = useState(false);
  const [box] = useState(() => ({ size: null as BoxSize | null, listeners: new Set<(size: BoxSize) => void>() }));
  const inset = (...keys: string[]) => keys.reduce((sum, k) => sum + Number(style[k] ?? 0), 0);
  const x = inset("paddingInlineStart", "paddingInlineEnd", "borderStartWidth", "borderEndWidth");
  const y = inset("paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth");
  const measured = (outer: BoxSize) => {
    const size = { width: outer.width - x, height: outer.height - y };
    if (box.size && Math.abs(box.size.width - size.width) < 0.5 && Math.abs(box.size.height - size.height) < 0.5) return;
    box.size = size;
    for (const l of box.listeners) l(size);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `measured` only changes with the insets.
  useLayoutEffect(() => {
    if (followed) ref.current?.measure?.((_x: number, _y: number, width: number, height: number) => measured({ width, height }));
  }, [followed, x, y]);
  const self = useMemo<FlexParent>(
    () => ({
      direction,
      gap,
      gapX,
      gapY,
      align,
      content: null,
      follow: (onSize) => {
        box.listeners.add(onSize);
        if (box.size) onSize(box.size);
        setFollowed(true);
        return () => box.listeners.delete(onSize);
      },
    }),
    [direction, gap, gapX, gapY, align, box],
  );
  return { self, onLayout: followed ? (e: LayoutChangeEvent) => measured(e.nativeEvent.layout) : undefined };
}

/** Not a box of its own: its children are laid out as the parent's. */
const CONTENTS = { display: "contents" } as const;

// ── Order ──
// Yoga has no `order`, so a container puts its children in order itself. Each std child reports its `order` at its
// level to its slot (in a layout effect, so the container re-renders in order before paint); the container sorts
// the slots, stably, and keeps their keys, so a move never remounts a child.

/** The slot a child is in: where it reports its `order` (undefined: none, or it left). */
const OrderContext = createContext<((order: number | undefined) => void) | null>(null);

/** Reports a node's `order` at its level to the container it is in. */
function useOrder(p: Props, parent: FlexParent | null, level: Level): void {
  const report = useContext(OrderContext);
  const value = orderOf(p, parent, level);
  useLayoutEffect(() => report?.(value), [report, value]);
  useLayoutEffect(() => () => report?.(undefined), [report]);
}

/** Where a node is laid out: the flex container it is in and the level it is at. Reports its `order` there. */
export function usePlace(props: Props): { parent: FlexParent | null; level: Level } {
  const parent = useParent(props);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  return { parent, level };
}

/**
 * A container's children in their `order` (where `ordered`), each in its slot, and in a Stack with layers at some
 * level, each after the first in a wrapper that covers the first child where `layered`, and that is no box of its own
 * elsewhere (so a change of breakpoint never remounts a child).
 */
export function useSlots(children: ReactNode, { layers, layered, ordered }: { layers: boolean; layered: boolean; ordered: boolean }): ReactNode {
  const [orders, setOrders] = useState<ReadonlyMap<string, number>>(NO_ORDERS);
  const [reporters] = useState(() => new Map<string, (order: number | undefined) => void>());
  const reporter = (key: string) => {
    let r = reporters.get(key);
    if (!r)
      reporters.set(
        key,
        (r = (order) =>
          setOrders((prev) => {
            if (prev.get(key) === order) return prev;
            const next = new Map(prev);
            if (order === undefined) next.delete(key);
            else next.set(key, order);
            return next;
          })),
      );
    return r;
  };
  const slots = Children.toArray(children).map((child, i) => {
    const key = String((child as ReactElement).key ?? i);
    const content =
      layers && i > 0 ? (
        <View key={key} style={layered ? FILL : CONTENTS}>
          {child}
        </View>
      ) : (
        child
      );
    return {
      key,
      element: (
        <OrderContext key={key} value={reporter(key)}>
          {content}
        </OrderContext>
      ),
    };
  });
  if (reporters.size > slots.length) {
    const present = new Set(slots.map((s) => s.key));
    for (const key of reporters.keys()) if (!present.has(key)) reporters.delete(key);
  }
  if (ordered && orders.size) slots.sort((a, b) => (orders.get(a.key) ?? 0) - (orders.get(b.key) ?? 0));
  return slots.map((s) => s.element);
}

const NO_ORDERS: ReadonlyMap<string, number> = new Map();

export const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;
