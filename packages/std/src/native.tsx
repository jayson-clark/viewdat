import { Children, createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  ActivityIndicator,
  Image as RNImage,
  Modal,
  PixelRatio,
  Platform,
  Pressable,
  ScrollView,
  Switch as RNSwitch,
  Text as RNText,
  TextInput,
  View,
  type LayoutChangeEvent,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import type { ThemeValues } from "@viewdat/catalog";
import {
  AppearViewport,
  a11yProps,
  createRegistry,
  notifyAppearScroll,
  useAppear,
  useBreakpoints,
  useEnv,
  type RegistryImpls,
  type ViewdatRegistry,
} from "@viewdat/react-native";
import { NestedView, ThemeContext, useSchemeTheme } from "@viewdat/react/internal";
import type { Std } from "./catalog.js";
import { stdRuntime } from "./runtime.js";
import {
  ParentContext,
  hasFraction,
  type BoxSize,
  at,
  gradientOf,
  isLayered,
  keepRatio,
  levelAt,
  levelsOf,
  orderOf,
  type FlexParent,
  type Level,
  paddingStyle,
  radiusOf,
  radiusStyle,
  sizeStyle,
  spacing,
  stackStyle,
  surfaceOf,
  textStyleOf,
  toneOf,
  type Style,
  useLook,
  withFont,
  withScheme,
} from "./layout.js";
import { clampDate, formatDate, parseDate } from "./date.js";
import { embedAllowed, useEmbedAllowed } from "./embed.js";
import { datePickerModule, videoModule, webViewModule, type VideoModule } from "./optional.js";
import { focalCrop, pickSource, placeholderColor, placeholderImage } from "./media.js";
import { useLinkDispatch } from "./link.js";
import { HEADING_STYLES, blockAlign, bolder, hasMark, headingLevel, listStart, runLook } from "./rich.js";
import { levelOf } from "@viewdat/catalog/runtime";
import type { Block, Inline, Media, Video as VideoValue } from "./schema.js";
import type { StdOptions } from "./types.js";

type Props = Record<string, any>;

// ── Responsive styles ──
// Breakpoint maps resolve against `$env.breakpoint`, in the catalog's order, so layout agrees with `visible` and
// bindings. Without configured widths, the `base` values apply. A node re-renders on a change only when one of its
// props (or the parent's direction, gap or alignment) is a map.

/** The layout level of a node: the breakpoints in effect, followed only when one of its props (or its parent's layout) is a map. */
function useLevel(p: Props, parent: FlexParent | null): Level {
  const order = useBreakpoints()?.order ?? NONE;
  const breakpoint = useEnv("breakpoint", levelsOf(p, parent, order).length > 0);
  return levelAt(order, breakpoint === undefined ? 0 : levelOf(order, breakpoint));
}

function useStyle(p: Props, parent: FlexParent | null, styleAt: (level: Level) => Style): any {
  return styleAt(useLevel(p, parent));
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
function nativeStyle(style: Style): Style {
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
const withGradient = <T extends object>(style: T, gradient: string | undefined): T =>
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
function useFlexParent({ direction = "column", gap, gapX, gapY, align }: Props, ref: { current: any }, style: Style) {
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

// ── Type ──

const ALIGN = { start: "auto", center: "center", end: "right" } as const;

/** A text style and tone as a style; with `own`, the node's own font props over the style, at that level. */
/** A font family on this platform: "monospace" is a family on Android only. */
const nativeFamily = (family: string): string => (family === "monospace" && Platform.OS === "ios" ? "Menlo" : family);

function typography(theme: ThemeValues, name: string | undefined, tone?: unknown, own?: { props: Props; level: Level }): TextStyle {
  const t = own ? withFont(textStyleOf(theme, name), own.props, own.level) : textStyleOf(theme, name);
  return {
    fontSize: t.size,
    lineHeight: t.lineHeight,
    fontWeight: t.weight,
    ...(t.family && { fontFamily: nativeFamily(t.family) }),
    ...(t.letterSpacing !== undefined && { letterSpacing: t.letterSpacing }),
    color: toneOf(theme, tone).color,
  };
}

// ── Layout ──

const ACTIVATE = [{ name: "activate" }];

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

/**
 * A container's children in their `order` (where `ordered`), each in its slot, and in a Stack with layers at some
 * level, each after the first in a wrapper that covers the first child where `layered`, and that is no box of its own
 * elsewhere (so a change of breakpoint never remounts a child).
 */
function useSlots(children: ReactNode, { layers, layered, ordered }: { layers: boolean; layered: boolean; ordered: boolean }): ReactNode {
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
const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

function Stack({
  props,
  children,
  events,
  links,
}: {
  props: Props;
  children: ReactNode;
  events: { press?: (() => void) | undefined; appear?: (() => void) | undefined };
  links?: { press?: string };
}) {
  // The container's own colors are in its scheme too.
  const merged = useSchemeTheme(props.colorScheme);
  const around = useLook();
  const theme = merged ? withScheme(merged.theme, merged.scheme) : around;
  const parent = useParent(props);
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const level = useLevel(props, parent);
  const style = nativeStyle({ ...stackStyle(props, theme, level, around), ...sizeStyle(props, parent, theme, level) });
  const { self, onLayout } = useFlexParent(props, ref, style);
  useOrder(props, parent, level);
  const layered = at(props.direction, level) === "layers";
  const slots = useSlots(children, { layers: isLayered(props), layered, ordered: !layered });
  const content = (
    <ThemeContext value={merged}>
      {props.backgroundImage && <Backdrop props={props} theme={theme} />}
      <ParentContext value={self}>{slots}</ParentContext>
    </ThemeContext>
  );
  const press = events.press;
  if (!press)
    return (
      <View ref={ref} onLayout={onLayout} style={style as ViewStyle} {...a11yProps(props)}>
        {content}
      </View>
    );
  // A screen reader reads the container as one element, named by its content, which hides buttons inside it. With a
  // label of its own, the container is an element next to its content instead.
  const a11y = { accessibilityRole: links?.press ? ("link" as const) : ("button" as const), ...a11yProps(props) };
  const apart = props.a11yLabel !== undefined && !props.a11yHidden;
  return (
    <Pressable
      ref={ref}
      onLayout={onLayout}
      onPress={press}
      accessible={!apart}
      style={({ pressed }) => [style as ViewStyle, pressed && { opacity: 0.75 }]}
      {...(!apart && a11y)}
    >
      {apart && <View accessible pointerEvents="none" style={FILL} accessibilityActions={ACTIVATE} onAccessibilityAction={press} {...a11y} />}
      {content}
    </Pressable>
  );
}

function Scroll({ props, children }: { props: Props; children: ReactNode }) {
  const theme = useLook();
  const parent = useParent(props);
  const dir = props.horizontal ? "row" : "column";
  const self = useMemo<FlexParent>(() => ({ direction: dir, gap: props.gap, content: null }), [dir, props.gap]);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const slots = useSlots(children, { layers: false, layered: false, ordered: true });
  const style = sizeStyle(props, parent, theme, level);
  const content = useStyle(props, parent, (l) => ({
    flexDirection: dir,
    ...paddingStyle(props, theme, l),
    ...(props.gap && { gap: spacing(theme, at(props.gap, l)) ?? 0 }),
  }));
  const ref = useRef<any>(null);
  return (
    <AppearViewport viewRef={ref}>
      <ScrollView
        ref={ref}
        horizontal={!!props.horizontal}
        style={style as ViewStyle}
        contentContainerStyle={content as ViewStyle}
        // Keep `appear` handlers inside the scroll content current.
        scrollEventThrottle={16}
        onScroll={notifyAppearScroll}
        onLayout={notifyAppearScroll}
        onContentSizeChange={notifyAppearScroll}
        {...a11yProps(props)}
      >
        <ParentContext value={self}>{slots}</ParentContext>
      </ScrollView>
    </AppearViewport>
  );
}

function Spacer({ props }: { props: Props }) {
  const theme = useLook();
  const style = useStyle(props, null, (l) => {
    const size = spacing(theme, at(props.size, l));
    return size === undefined ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 } : { flexGrow: 0, flexShrink: 0, flexBasis: size };
  });
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={style as ViewStyle} />;
}

function Divider({ props }: { props: Props }) {
  const theme = useLook();
  const line = surfaceOf(theme, "border");
  const style: ViewStyle = props.vertical
    ? { alignSelf: "stretch", flexShrink: 0, width: 1, backgroundColor: line }
    : { alignSelf: "stretch", flexShrink: 0, height: 1, backgroundColor: line };
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={style} />;
}

// ── Content ──

function Text({ props }: { props: Props }) {
  const theme = useLook();
  const parent = useParent(props);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const align = at<keyof typeof ALIGN>(props.align, level);
  const type = typography(theme, at(props.textStyle, level), at(props.tone, level), { props, level });
  const style = {
    ...(type as Style),
    ...(align && { textAlign: ALIGN[align] }),
    ...sizeStyle(props, parent, theme, level),
  };
  return (
    <RNText numberOfLines={props.lines} style={style} {...(props.heading && { accessibilityRole: "header" as const })} {...a11yProps(props)}>
      {typeof props.text === "string" ? props.text : <Runs runs={props.text as Inline[]} theme={theme} base={type} />}
    </RNText>
  );
}

function Runs({ runs, theme, base }: { runs: Inline[] | undefined; theme: ThemeValues; base: TextStyle }) {
  const dispatch = useLinkDispatch();
  return runs?.map((run, i) => {
    const look = runLook(theme, run);
    const decoration = [hasMark(run, "underline") || run.link ? "underline" : "", hasMark(run, "strike") ? "line-through" : ""].filter(Boolean).join(" ");
    const code = hasMark(run, "code");
    // The code mark is the code style's family over the run's own type; its size, weight, and color are the run's, as on the web.
    const family = code ? textStyleOf(theme, "code").family : look.family;
    const style: TextStyle = {
      ...(look.color !== undefined ? { color: look.color } : run.link && { color: toneOf(theme, "primary").color }),
      ...(look.size !== undefined && { fontSize: look.size }),
      ...(look.weight !== undefined && { fontWeight: look.weight as TextStyle["fontWeight"] }),
      ...(family !== undefined && { fontFamily: nativeFamily(family) }),
      ...(look.letterSpacing !== undefined && { letterSpacing: look.letterSpacing }),
      ...(hasMark(run, "bold") && { fontWeight: bolder(look.weight ?? base.fontWeight) }),
      ...(hasMark(run, "italic") && { fontStyle: "italic" }),
      ...(decoration && { textDecorationLine: decoration as TextStyle["textDecorationLine"] }),
      ...(look.background !== undefined ? { backgroundColor: look.background } : code && { backgroundColor: surfaceOf(theme, "sunken") }),
    };
    const link = run.link;
    return (
      <RNText
        // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity; they only change with the whole value.
        key={i}
        style={style}
        {...(link && { accessibilityRole: "link" as const, onPress: () => void dispatch(link) })}
      >
        {run.text}
      </RNText>
    );
  });
}

/**
 * A heading's style in rich text: its level's text style in the content's color, and in the content's family when the
 * `RichText` sets one (`ownFamily`).
 */
function headingStyle(theme: ThemeValues, level: number, ownFamily: boolean): TextStyle {
  const { color: _, fontFamily, ...rest } = typography(theme, HEADING_STYLES[level - 1]);
  return ownFamily || fontFamily === undefined ? rest : { ...rest, fontFamily };
}

/** A block's style with its own alignment over its `RichText`'s. */
function aligned(style: TextStyle, block: Block): TextStyle {
  const align = blockAlign(block);
  return align ? { ...style, textAlign: ALIGN[align] } : style;
}

function Blocks({ blocks, theme, base, ownFamily }: { blocks: Block[]; theme: ThemeValues; base: TextStyle; ownFamily: boolean }): ReactNode {
  const gap = spacing(theme, "sm");
  return blocks.map((block, i) => {
    const key = i;
    switch (block.type) {
      case "paragraph": {
        const style = aligned(base, block);
        return (
          <RNText key={key} style={style}>
            <Runs runs={block.content} theme={theme} base={style} />
          </RNText>
        );
      }
      case "heading": {
        const style = aligned({ ...base, ...headingStyle(theme, headingLevel(block.level), ownFamily) }, block);
        return (
          <RNText key={key} accessibilityRole="header" style={style}>
            <Runs runs={block.content} theme={theme} base={style} />
          </RNText>
        );
      }
      case "quote":
        return (
          <View key={key} style={{ paddingLeft: spacing(theme, "md"), borderLeftWidth: 3, borderLeftColor: surfaceOf(theme, "border") }}>
            <RNText style={aligned(base, block)}>
              <Runs runs={block.content} theme={theme} base={base} />
            </RNText>
          </View>
        );
      case "divider":
        return (
          <View
            key={key}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={{ alignSelf: "stretch", flexShrink: 0, height: 1, backgroundColor: surfaceOf(theme, "border") }}
          />
        );
      case "code": {
        const { color: _, ...code } = typography(theme, "code");
        const style = { ...base, ...code, textAlign: "auto" as const };
        return (
          <View key={key} style={{ padding: gap, borderRadius: radiusOf(theme, "md"), backgroundColor: surfaceOf(theme, "sunken") }}>
            <RNText style={style}>{block.content?.map((r) => r.text).join("")}</RNText>
          </View>
        );
      }
      case "list": {
        const { textAlign: _, ...marker } = base;
        const start = listStart(block);
        return (
          <View key={key} accessibilityRole="list" style={{ gap }}>
            {block.items.map((item, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: list items have no identity.
              <View key={j} style={{ flexDirection: "row", gap }}>
                <RNText style={[marker, { minWidth: spacing(theme, "md") }]}>{block.ordered ? `${start + j}.` : "•"}</RNText>
                <View style={{ flex: 1, gap }}>
                  <Blocks blocks={item} theme={theme} base={base} ownFamily={ownFamily} />
                </View>
              </View>
            ))}
          </View>
        );
      }
    }
  });
}

function RichText({ props }: { props: Props }) {
  const theme = useLook();
  const parent = useParent(props);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const align = at<keyof typeof ALIGN>(props.align, level);
  const base = {
    ...typography(theme, at(props.textStyle, level), at(props.tone, level), { props, level }),
    ...(align && { textAlign: ALIGN[align] }),
  };
  const style = { gap: spacing(theme, "sm") ?? 0, ...sizeStyle(props, parent, theme, level) };
  return (
    <View style={style as ViewStyle} {...a11yProps(props)}>
      <Blocks blocks={props.content.blocks} theme={theme} base={base} ownFamily={props.fontFamily !== undefined} />
    </View>
  );
}

/** The blurred placeholder of an image, under it until it has loaded. */
function Blur({ m, loaded }: { m: Media; loaded: boolean }) {
  const uri = useMemo(() => placeholderImage(m), [m]);
  return uri && !loaded ? <RNImage source={{ uri }} resizeMode="cover" accessible={false} style={FILL} /> : null;
}

/** The image behind a Stack's content, under its overlay and then its gradient. */
function Backdrop({ props, theme }: { props: Props; theme: ThemeValues }) {
  const m = props.backgroundImage as Media;
  const [box, setBox] = useState<BoxSize | null>(null);
  const level = useLevel(props, null);
  const gradient = gradientOf(theme, at(props.gradient, level));
  const overlay = at<number>(props.overlay, level) ?? 0;
  const crop = box && box.width > 0 && box.height > 0 ? focalCrop(box, m) : null;
  const [loaded, setLoaded] = useState(false);
  return (
    <View
      pointerEvents="none"
      onLayout={(e) => setBox(e.nativeEvent.layout)}
      style={{ ...FILL, overflow: "hidden", backgroundColor: placeholderColor(m), ...nativeStyle(radiusStyle(props, theme, level)) }}
    >
      <Blur m={m} loaded={loaded} />
      {crop && (
        <RNImage
          onLoad={() => setLoaded(true)}
          source={{ uri: pickSource(m, crop.width * PixelRatio.get()) }}
          resizeMode="stretch"
          style={{ position: "absolute", ...crop }}
          accessible={m.alt !== ""}
          accessibilityRole="image"
          accessibilityLabel={m.alt}
        />
      )}
      {overlay > 0 && <View style={{ ...FILL, backgroundColor: surfaceOf(theme, at(props.background, level) ?? "base"), opacity: overlay }} />}
      {gradient && <View style={withGradient({ ...FILL }, gradient) as ViewStyle} />}
    </View>
  );
}

function Image({ props, events }: { props: Props; events: { appear?: (() => void) | undefined } }) {
  const theme = useLook();
  const parent = useParent(props);
  const m = props.media as Media;
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  // The widest rendered width so far (a smaller one never swaps in a lower resolution).
  const [width, setWidth] = useState(0);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const ratio: number = at<number>(props.aspect, level) ?? m.width / m.height;
  const size = { ...sizeStyle({ ...props, width: props.width ?? "fill" }, parent, theme, level), ...keepRatio(parent, level) };
  const contain = at(props.fit, level) === "contain";
  const crop = width > 0 && !contain ? focalCrop({ width, height: width / ratio }, m) : null;
  const uri = pickSource(m, width * PixelRatio.get());
  const [loaded, setLoaded] = useState(false);
  const label = m.alt;
  return (
    <View
      ref={ref}
      onLayout={(e) => setWidth((prev) => Math.max(prev, e.nativeEvent.layout.width))}
      style={[
        {
          aspectRatio: ratio,
          overflow: "hidden",
          backgroundColor: placeholderColor(m),
          opacity: at<number>(props.opacity, level),
          ...radiusStyle(props, theme, level),
        },
        size,
      ]}
    >
      <Blur m={m} loaded={loaded} />
      {width > 0 && (
        <RNImage
          onLoad={() => setLoaded(true)}
          source={{ uri }}
          resizeMode={contain ? "contain" : "stretch"}
          style={crop ? { position: "absolute", ...crop } : { width: "100%", height: "100%" }}
          // An empty alt is a decorative image.
          accessible={label !== ""}
          accessibilityRole="image"
          accessibilityLabel={label}
          {...a11yProps(props)}
        />
      )}
    </View>
  );
}

type VideoEvents = { play?: (() => void) | undefined; end?: (() => void) | undefined; appear?: (() => void) | undefined };

/** The source a native player takes: an HLS stream if there is one (both platforms play it), else the first file it can play. */
function nativeSource(v: VideoValue): { uri: string; contentType?: string } {
  const hls = v.sources.find((s) => /mpegurl/i.test(s.type ?? "") || /\.m3u8(\?|$)/i.test(s.src));
  if (hls) return { uri: hls.src, contentType: "hls" };
  const file = v.sources.find((s) => !s.type || /^video\/(mp4|quicktime|webm)$/i.test(s.type)) ?? v.sources[0]!;
  return { uri: file.src };
}

/** A round play button over a video's poster. */
function PlayButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label || undefined}
      onPress={onPress}
      style={{ ...FILL, alignItems: "center", justifyContent: "center" }}
    >
      <View style={{ width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0, 0, 0, 0.55)" }}>
        {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
        <RNText style={{ color: "#ffffff", fontSize: 22, lineHeight: 24, marginLeft: 3 }}>{"▶"}</RNText>
      </View>
    </Pressable>
  );
}

/** A video's poster, filling its box. */
function Poster({ v, width }: { v: VideoValue; width: number }) {
  const m = v.poster;
  if (!m || width <= 0) return null;
  return <RNImage source={{ uri: pickSource(m, width * PixelRatio.get()) }} resizeMode="cover" accessible={false} style={FILL} />;
}

function Video({ props, events }: { props: Props; events: VideoEvents }) {
  const theme = useLook();
  const parent = useParent(props);
  const v = props.video as VideoValue;
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const [width, setWidth] = useState(0);
  const expo = videoModule();
  const box = {
    aspectRatio: at<number>(props.aspect, level) ?? v.width / v.height,
    overflow: "hidden",
    backgroundColor: "#000000",
    ...(at(props.opacity, level) !== undefined && { opacity: at<number>(props.opacity, level)! }),
    ...radiusStyle(props, theme, level),
    ...sizeStyle({ ...props, width: props.width ?? "fill" }, parent, theme, level),
    ...keepRatio(parent, level),
  };
  return (
    <View
      ref={ref}
      onLayout={(e) => setWidth((prev) => Math.max(prev, e.nativeEvent.layout.width))}
      style={nativeStyle(box) as ViewStyle}
      {...a11yProps(props)}
    >
      {expo ? <ExpoVideo expo={expo} props={props} v={v} level={level} width={width} events={events} /> : <VideoLink v={v} width={width} />}
    </View>
  );
}

/** Without a video player: the poster, which opens the video (through `openUrl`, so the app's URL allowlist applies). */
function VideoLink({ v, width }: { v: VideoValue; width: number }) {
  const dispatch = useLinkDispatch();
  return (
    <>
      <Poster v={v} width={width} />
      <PlayButton label={v.alt} onPress={() => dispatch({ do: "openUrl", url: nativeSource(v).uri })} />
    </>
  );
}

function ExpoVideo({
  expo,
  props,
  v,
  level,
  width,
  events,
}: {
  expo: VideoModule;
  props: Props;
  v: VideoValue;
  level: Level;
  width: number;
  events: VideoEvents;
}) {
  const reduced = useEnv("reducedMotion") === true;
  const autoplay = !!props.autoplay && !reduced;
  const controls = (props.controls ?? true) || (!!props.autoplay && reduced);
  const muted = !!props.muted || autoplay;
  const loop = !!props.loop;
  const source = useMemo(() => nativeSource(v), [v]);
  const player = expo.useVideoPlayer(source, (p) => {
    p.loop = loop;
    p.muted = muted;
    if (autoplay) p.play();
  });
  const [started, setStarted] = useState(autoplay);
  const wasAutoplay = useRef(autoplay);
  useLayoutEffect(() => {
    // The device says motion is reduced after the first render: an autoplayed video stops (before it is unmuted) and
    // goes back to its poster.
    if (wasAutoplay.current && !autoplay) {
      player.pause();
      player.currentTime = 0;
      setStarted(false);
    }
    wasAutoplay.current = autoplay;
    player.loop = loop;
    player.muted = muted;
  }, [player, loop, muted, autoplay]);
  const latest = useRef(events);
  useLayoutEffect(() => {
    latest.current = events;
  });
  useLayoutEffect(() => {
    const playing = player.addListener("playingChange", ({ isPlaying }) => {
      if (!isPlaying) return;
      setStarted(true);
      latest.current.play?.();
    });
    const ended = player.addListener("playToEnd", () => latest.current.end?.());
    return () => {
      playing.remove();
      ended.remove();
    };
  }, [player]);
  return (
    <>
      <expo.VideoView
        player={player}
        nativeControls={controls && started}
        contentFit={at(props.fit, level) === "cover" ? "cover" : "contain"}
        allowsFullscreen
        accessible={v.alt !== ""}
        accessibilityLabel={v.alt || undefined}
        style={FILL}
      />
      {/* Until it first plays: the poster and a play button (the native controls would be under the poster). */}
      {!started && (
        <>
          <Poster v={v} width={width} />
          {controls && <PlayButton label={v.alt} onPress={() => player.play()} />}
        </>
      )}
    </>
  );
}

/** Another view, loaded in its own request, in a column box like a Stack's. */
function Region({ props }: { props: Props }) {
  const theme = useLook();
  const parent = useParent(props);
  const ref = useRef<any>(null);
  const level = useLevel(props, parent);
  const style = nativeStyle(sizeStyle(props, parent, theme, level));
  const { self, onLayout } = useFlexParent({}, ref, style);
  useOrder(props, parent, level);
  return (
    <View ref={ref} onLayout={onLayout} style={style as ViewStyle}>
      <ParentContext value={self}>
        <NestedView path={props.path as string} />
      </ParentContext>
    </View>
  );
}

function Embed({ props, events, embeds }: { props: Props; events: { appear?: (() => void) | undefined }; embeds: StdOptions["embeds"] }) {
  const theme = useLook();
  const parent = useParent(props);
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const dispatch = useLinkDispatch();
  const web = webViewModule();
  const allowed = useEmbedAllowed(props.url, embeds);
  // A page the app doesn't allow is never loaded: the document can't put just any site in front of its users.
  if (!allowed) return null;
  const url = props.url as string;
  const height = at(props.height, level) !== undefined;
  const box = {
    overflow: "hidden",
    ...(!height && { aspectRatio: at<number>(props.aspect, level) ?? 16 / 9 }),
    ...radiusStyle(props, theme, level),
    ...sizeStyle({ ...props, width: props.width ?? "fill" }, parent, theme, level),
    ...(!height && keepRatio(parent, level)),
  };
  if (!web) {
    // Without a web view: a link to the page, opened through the app's URL allowlist.
    return (
      <Pressable
        ref={ref}
        accessibilityRole="link"
        onPress={() => dispatch({ do: "openUrl", url })}
        style={nativeStyle({ ...box, alignItems: "center", justifyContent: "center", padding: 16, backgroundColor: surfaceOf(theme, "sunken") }) as ViewStyle}
        {...a11yProps(props)}
      >
        <RNText style={{ ...typography(theme, "label", "primary"), textAlign: "center", textDecorationLine: "underline" }}>{props.title as string}</RNText>
      </Pressable>
    );
  }
  return (
    <View ref={ref} style={nativeStyle(box) as ViewStyle} accessibilityLabel={props.title as string} {...a11yProps(props)}>
      <web.WebView
        source={{ uri: url }}
        style={{ flex: 1, backgroundColor: "transparent" }}
        originWhitelist={["https://*", "http://*"]}
        // The page moves within what the app allows; a link anywhere else opens outside it (through openUrl), as it
        // would from a frame on the web, where the page can't navigate the app.
        onShouldStartLoadWithRequest={(req: { url: string; isTopFrame?: boolean }) => {
          if (req.isTopFrame === false || req.url === "about:blank" || embedAllowed(req.url, embeds)) return true;
          dispatch({ do: "openUrl", url: req.url });
          return false;
        }}
        setSupportMultipleWindows={false}
        onOpenWindow={(e: { nativeEvent: { targetUrl: string } }) => dispatch({ do: "openUrl", url: e.nativeEvent.targetUrl })}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction
        allowsFullscreenVideo
        nestedScrollEnabled
      />
    </View>
  );
}

function Icon({ props, icons }: { props: Props; icons: NonNullable<StdOptions["icons"]> }) {
  const theme = useLook();
  const level = useLevel(props, null);
  const Glyph = icons[props.name];
  if (!Glyph) return null;
  const size = props.size ?? 20;
  const color = toneOf(theme, at(props.tone, level)).color;
  // Decorative unless it has a label.
  const hidden = props.a11yLabel ? {} : { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" as const };
  return (
    <View
      style={{ width: size, height: size, flexShrink: 0 }}
      {...(props.a11yLabel && { accessible: true, accessibilityRole: "image" as const })}
      {...hidden}
      {...a11yProps(props)}
    >
      <Glyph size={size} color={color} />
    </View>
  );
}

// ── Inputs ──

function Button({
  props,
  events,
  icons,
}: {
  props: Props;
  events: { press?: (() => void) | undefined; appear?: (() => void) | undefined };
  icons: NonNullable<StdOptions["icons"]>;
}) {
  const theme = useLook();
  const parent = useParent(props);
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const tone = toneOf(theme, at(props.tone, level) ?? "primary");
  const variant = at<string>(props.variant, level) ?? "solid";
  const inert = props.disabled || props.busy;
  const fg = variant === "solid" ? tone.onColor : tone.color;
  const size = sizeStyle(props, parent, theme, level);
  const Glyph = props.icon ? icons[props.icon] : undefined;
  return (
    <Pressable
      ref={ref}
      disabled={inert}
      onPress={events.press}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!inert, busy: !!props.busy }}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing(theme, "sm"),
          // The minimum comfortable touch target.
          minHeight: 44,
          paddingHorizontal: spacing(theme, "md"),
          borderRadius: radiusOf(theme, "md"),
          borderWidth: 1,
          borderColor: variant === "outline" ? tone.color : "transparent",
          backgroundColor: variant === "solid" ? tone.color : "transparent",
          opacity: props.disabled ? 0.5 : pressed ? 0.75 : 1,
        },
        size,
      ]}
      {...a11yProps(props)}
    >
      {props.busy ? <ActivityIndicator size="small" color={fg} /> : Glyph && <Glyph size={16} color={fg} />}
      <RNText style={{ ...typography(theme, "label"), color: fg }}>{props.label}</RNText>
    </Pressable>
  );
}

function Validation({ text, theme }: { text: string | undefined; theme: ThemeValues }) {
  return text ? (
    <RNText accessibilityLiveRegion="polite" style={typography(theme, "caption", "danger")}>
      {text}
    </RNText>
  ) : null;
}

/** The box of a text field, a select, and a date field. */
const fieldBox = (theme: ThemeValues, error: string | undefined): ViewStyle => ({
  paddingHorizontal: spacing(theme, "md"),
  paddingVertical: spacing(theme, "sm"),
  minHeight: 44,
  borderRadius: radiusOf(theme, "md"),
  borderWidth: 1,
  borderColor: error ? toneOf(theme, "danger").color : surfaceOf(theme, "border"),
  backgroundColor: surfaceOf(theme, "base"),
});

/** A labelled field that opens a choice: its label, a pressable box showing the value, and its validation message. */
function Picker({
  props,
  shown,
  dead,
  onOpen,
  expanded,
  children,
}: {
  props: Props;
  /** The text in the box: the value, else the placeholder (muted). */
  shown: string | undefined;
  dead: boolean;
  onOpen: () => void;
  expanded: boolean;
  children?: ReactNode;
}) {
  const theme = useLook();
  const parent = useParent(props);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  return (
    <View style={{ gap: spacing(theme, "xs") ?? 0, ...sizeStyle(props, parent, theme, level) } as ViewStyle}>
      {props.label && <RNText style={typography(theme, "label")}>{props.label}</RNText>}
      <Pressable
        disabled={dead}
        onPress={onOpen}
        accessibilityRole="combobox"
        accessibilityLabel={props.label}
        accessibilityValue={shown === undefined ? undefined : { text: shown }}
        accessibilityHint={props.error}
        accessibilityState={{ disabled: dead, expanded }}
        style={{ ...fieldBox(theme, props.error), flexDirection: "row", alignItems: "center", gap: spacing(theme, "sm"), opacity: dead ? 0.5 : 1 }}
        {...a11yProps(props)}
      >
        <RNText numberOfLines={1} style={{ ...typography(theme, "body", shown === undefined ? "muted" : undefined), flex: 1 }}>
          {shown ?? props.placeholder ?? ""}
        </RNText>
        {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
        <RNText style={typography(theme, "body", "muted")}>{"▾"}</RNText>
      </Pressable>
      <Validation text={props.error} theme={theme} />
      {children}
    </View>
  );
}

/** A dialog over the screen (closed by its backdrop and the back button), with `title` and `children`. */
function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title?: string; children: ReactNode }) {
  const theme = useLook();
  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <Pressable
        accessible={false}
        onPress={onClose}
        style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0, 0, 0, 0.4)" }}
      >
        {/* Presses inside the dialog stay in it. */}
        <Pressable
          accessible={false}
          accessibilityViewIsModal
          style={{
            width: "85%",
            maxWidth: 420,
            maxHeight: "70%",
            paddingVertical: spacing(theme, "sm"),
            borderRadius: radiusOf(theme, "lg"),
            backgroundColor: surfaceOf(theme, "base"),
          }}
        >
          {title && (
            <RNText
              accessibilityRole="header"
              style={{ ...typography(theme, "label", "muted"), paddingHorizontal: spacing(theme, "md"), paddingVertical: spacing(theme, "sm") }}
            >
              {title}
            </RNText>
          )}
          {children}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function Select({ props, bind, events }: { props: Props; bind: { value?: ((v: string) => void) | undefined }; events: { change?: (() => void) | undefined } }) {
  const theme = useLook();
  const [open, setOpen] = useState(false);
  const options: { value: string; label: string; disabled?: boolean }[] = props.options ?? [];
  const chosen = options.find((o) => o.value === props.value);
  const pick = (value: string) => {
    setOpen(false);
    if (value === props.value) return;
    bind.value?.(value);
    events.change?.();
  };
  return (
    <Picker props={props} shown={chosen?.label} dead={!!props.disabled || !bind.value} onOpen={() => setOpen(true)} expanded={open}>
      <Dialog open={open} onClose={() => setOpen(false)} title={props.label}>
        <ScrollView>
          {options.map((o) => {
            const on = o.value === props.value;
            return (
              <Pressable
                key={o.value}
                disabled={o.disabled}
                onPress={() => pick(o.value)}
                accessibilityRole="radio"
                accessibilityState={{ checked: on, disabled: !!o.disabled }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  minHeight: 44,
                  paddingHorizontal: spacing(theme, "md"),
                  gap: spacing(theme, "sm"),
                  opacity: o.disabled ? 0.5 : 1,
                }}
              >
                <RNText style={{ ...typography(theme, "body", on ? "primary" : undefined), flex: 1 }}>{o.label}</RNText>
                {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
                {on && <RNText style={typography(theme, "body", "primary")}>{"✓"}</RNText>}
              </Pressable>
            );
          })}
        </ScrollView>
      </Dialog>
    </Picker>
  );
}

function DateField({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { value?: ((v: string) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const scheme = useContext(ThemeContext)?.scheme ?? "light";
  const picker = datePickerModule();
  const [draft, setDraft] = useState<Date | null>(null);
  const value = parseDate(props.value);
  const min = parseDate(props.min);
  const max = parseDate(props.max);
  const dead = !!props.disabled || !bind.value;
  const commit = (date: Date) => {
    const next = formatDate(date);
    if (next === props.value) return;
    bind.value?.(next);
    events.change?.();
  };
  if (!picker) return <DateText props={props} bind={bind} events={events} />;
  const start = clampDate(value ?? new Date(), min, max);
  const open = () => {
    // Android has a system dialog; iOS shows the calendar in a dialog of ours.
    if (Platform.OS === "android" && picker.DateTimePickerAndroid)
      picker.DateTimePickerAndroid.open({
        value: start,
        mode: "date",
        ...(min && { minimumDate: min }),
        ...(max && { maximumDate: max }),
        onChange: (event: { type: string }, date?: Date) => event.type === "set" && date && commit(date),
      });
    else setDraft(start);
  };
  const Calendar = picker.default;
  // Choosing a day is the answer (std has no words of its own for a Done button); the backdrop closes it unchanged.
  return (
    <Picker
      props={props}
      shown={value?.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}
      dead={dead}
      onOpen={open}
      expanded={draft !== null}
    >
      <Dialog open={draft !== null} onClose={() => setDraft(null)} title={props.label}>
        {draft && (
          <Calendar
            value={draft}
            mode="date"
            display="inline"
            themeVariant={scheme}
            accentColor={toneOf(theme, "primary").color}
            {...(min && { minimumDate: min })}
            {...(max && { maximumDate: max })}
            onChange={(event: { type?: string } | undefined, date?: Date) => {
              if (!date || event?.type === "dismissed") return;
              setDraft(null);
              commit(date);
            }}
          />
        )}
      </Dialog>
    </Picker>
  );
}

/** A date typed as `YYYY-MM-DD`, without a date picker: written to the value once it is a date (or empty). */
function DateText({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { value?: ((v: string) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const parent = useParent(props);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const [text, setText] = useState<string | null>(null);
  return (
    <View style={{ gap: spacing(theme, "xs") ?? 0, ...sizeStyle(props, parent, theme, level) } as ViewStyle}>
      {props.label && <RNText style={typography(theme, "label")}>{props.label}</RNText>}
      <TextInput
        value={text ?? (parseDate(props.value) ? props.value : "")}
        placeholder={props.placeholder ?? "YYYY-MM-DD"}
        placeholderTextColor={toneOf(theme, "muted").color}
        editable={!props.disabled && !!bind.value}
        keyboardType="numbers-and-punctuation"
        maxLength={10}
        onChangeText={(next) => {
          setText(next);
          if ((next === "" || parseDate(next)) && next !== props.value) {
            bind.value?.(next);
            events.change?.();
          }
        }}
        onBlur={() => setText(null)}
        accessibilityLabel={props.label}
        accessibilityHint={props.error}
        style={{ ...typography(theme, "body"), ...fieldBox(theme, props.error) }}
        {...a11yProps(props)}
      />
      <Validation text={props.error} theme={theme} />
    </View>
  );
}

const KEYBOARDS = { text: "default", email: "email-address", number: "decimal-pad", phone: "phone-pad", url: "url", search: "web-search" } as const;

function TextField({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { value?: ((v: string) => void) | undefined };
  events: { change?: (() => void) | undefined; submit?: (() => void) | undefined };
}) {
  const theme = useLook();
  const parent = useParent(props);
  const level = useLevel(props, parent);
  useOrder(props, parent, level);
  const style = { gap: spacing(theme, "xs") ?? 0, ...sizeStyle(props, parent, theme, level) };
  return (
    <View style={style as ViewStyle}>
      {props.label && <RNText style={typography(theme, "label")}>{props.label}</RNText>}
      <TextInput
        value={props.value ?? ""}
        placeholder={props.placeholder}
        placeholderTextColor={toneOf(theme, "muted").color}
        editable={!props.disabled && !!bind.value}
        secureTextEntry={!!props.secure}
        keyboardType={KEYBOARDS[(props.keyboard ?? "text") as keyof typeof KEYBOARDS]}
        multiline={!!props.multiline}
        returnKeyType={events.submit && !props.multiline ? "go" : undefined}
        onChangeText={(value) => {
          bind.value?.(value);
          events.change?.();
        }}
        onSubmitEditing={events.submit}
        accessibilityLabel={props.label}
        accessibilityHint={props.error}
        style={{
          ...typography(theme, "body"),
          ...fieldBox(theme, props.error),
          minHeight: props.multiline ? 88 : 44,
          textAlignVertical: props.multiline ? "top" : "center",
        }}
        {...a11yProps(props)}
      />
      <Validation text={props.error} theme={theme} />
    </View>
  );
}

function Checkbox({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { checked?: ((v: boolean) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const on = !!props.checked;
  const dead = props.disabled || !bind.checked;
  const primary = toneOf(theme, "primary");
  return (
    <View>
      <Pressable
        disabled={dead}
        onPress={() => {
          bind.checked?.(!on);
          events.change?.();
        }}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: on, disabled: !!dead }}
        accessibilityLabel={props.label}
        accessibilityHint={props.error}
        style={{ flexDirection: "row", alignItems: "center", gap: spacing(theme, "sm"), minHeight: 44, opacity: dead ? 0.5 : 1 }}
        {...a11yProps(props)}
      >
        <View
          style={{
            width: 22,
            height: 22,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radiusOf(theme, "sm"),
            borderWidth: 2,
            borderColor: on ? primary.color : surfaceOf(theme, "border"),
            backgroundColor: on ? primary.color : "transparent",
          }}
        >
          {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
          {on && <RNText style={{ color: primary.onColor, fontSize: 14, lineHeight: 16, fontWeight: "700" }}>{"✓"}</RNText>}
        </View>
        {props.label && <RNText style={typography(theme, "body")}>{props.label}</RNText>}
      </Pressable>
      <Validation text={props.error} theme={theme} />
    </View>
  );
}

function Switch({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { checked?: ((v: boolean) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const on = !!props.checked;
  const dead = props.disabled || !bind.checked;
  const toggle = (value: boolean) => {
    bind.checked?.(value);
    events.change?.();
  };
  return (
    <View>
      {/* The label toggles too; the row itself isn't an accessibility element (the switch is). */}
      <Pressable
        disabled={dead}
        accessible={false}
        onPress={() => toggle(!on)}
        style={{ flexDirection: "row", alignItems: "center", gap: spacing(theme, "sm"), minHeight: 44 }}
      >
        <RNSwitch
          value={on}
          disabled={dead}
          onValueChange={toggle}
          trackColor={{ false: surfaceOf(theme, "border"), true: toneOf(theme, "primary").color }}
          accessibilityLabel={props.label}
          accessibilityHint={props.error}
          {...a11yProps(props)}
        />
        {props.label && <RNText style={typography(theme, "body")}>{props.label}</RNText>}
      </Pressable>
      <Validation text={props.error} theme={theme} />
    </View>
  );
}

/**
 * The implementations of the std components for React Native (`@viewdat/react-native`). Layout reads the `space`, `radius`, `surface`, `tone`,
 * `textStyle`, and `breakpoint` values of the nearest view's theme (the default `stdTheme` fills what an app theme lacks);
 * breakpoint maps resolve from the window width.
 */
export function stdComponents(options: StdOptions = {}): RegistryImpls<Std> {
  const icons = options.icons ?? {};
  return {
    Stack,
    Scroll,
    Spacer,
    Divider,
    Text,
    RichText,
    Image,
    Video,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Icon: (p: any) => <Icon {...p} icons={icons} />,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Embed: (p: any) => <Embed {...p} embeds={options.embeds} />,
    Region,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Button: (p: any) => <Button {...p} icons={icons} />,
    TextField,
    Select,
    DateField,
    Checkbox,
    Switch,
  } as never;
}

/** The std registry: `createRegistry(std, stdComponents(options))`. An app that includes `std` in its own catalog builds its registry from `stdComponents` and its own components instead. */
export function createStdRegistry(options: StdOptions = {}): ViewdatRegistry<Std> {
  return createRegistry(stdRuntime, stdComponents(options));
}
