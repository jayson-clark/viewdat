import { useRef, type ComponentRef, type ComponentType, type ReactNode } from "react";
import { Pressable, Text, View, StyleSheet } from "react-native";
import { Stack as RouterStack } from "expo-router";
import { a11yProps, createRegistry, useAppear, useDeferred, usePlaceholderHeight, useTheme, type ViewdatComponentProps } from "@viewdat/react-native";
import { stdComponents } from "@viewdat/std/native";
import { catalog } from "@example/catalog/client";
import { ScrollHostView, useEndReached, useScrollHost } from "./scroll";
import { radius, space, textStyle, useViewPalette, type Tone } from "./theme";

// The pages std's Embed may show: the /std view's map. Any other Embed renders nothing.
const std = stdComponents({ embeds: ["https://www.openstreetmap.org/export/embed.html"] });
type Part = ComponentType<{ props: object; events?: object; children?: ReactNode }>;
const { Stack: StdStack, Image: StdImage, Text: StdText } = std as unknown as Record<"Stack" | "Image" | "Text", Part>;

/** A windowed feed page: records its height, so the placeholder that later replaces it (same id) reserves the same space. */
function PageStack(p: ViewdatComponentProps<typeof catalog, "Stack">) {
  const { record } = usePlaceholderHeight(p.node);
  return (
    <View onLayout={(e) => record(e.nativeEvent.layout.height)}>
      <StdStack {...p} />
    </View>
  );
}

/**
 * Stack, Text, Button, TextField, Checkbox, Divider, and Image come from std; the registry adds the app's own
 * components (Screen, Card, List, ListItem, Badge, Skeleton, PagePlaceholder, ProductCard) next to them. Type-checked
 * against the catalog: a missing component or a misused prop is a type error.
 */
export const registry = createRegistry(catalog, {
  ...std,
  Screen: ({ props, children }) => {
    const palette = useViewPalette();
    return (
      <>
        {props.title !== undefined && <RouterStack.Screen options={{ title: props.title }} />}
        <ScrollHostView style={{ flex: 1, backgroundColor: palette.background }} contentStyle={{ flexGrow: 1 }}>
          {children}
        </ScrollHostView>
      </>
    );
  },

  // std's Stack, wrapped for the feed pages.
  Stack: (p) => (p.node.id?.startsWith("page-") ? <PageStack {...p} /> : <StdStack {...p} />),

  Card: ({ props, children, events, node }) => {
    const theme = useTheme();
    const palette = useViewPalette();
    const style = [
      styles.card,
      {
        backgroundColor: palette.card,
        borderColor: palette.border,
        borderRadius: radius(theme, "lg"),
        padding: space(theme, props.padding, 16),
        ...shadow(palette.elevation[props.elevation ?? "flat"]),
      },
    ];
    if (!events.press) {
      return (
        <View style={style} testID={node.id} {...a11yProps(props)}>
          {children}
        </View>
      );
    }
    return (
      <Pressable
        onPress={events.press}
        style={({ pressed }) => [style, pressed && styles.pressed]}
        testID={node.id}
        accessibilityRole="button"
        {...a11yProps(props)}
      >
        {children}
      </Pressable>
    );
  },

  List: ({ props, children, slots, events }) => {
    const host = useScrollHost();
    const theme = useTheme();
    const body = (
      <ListBody gap={space(theme, props.gap)} header={slots.header} empty={slots.empty} onEndReached={events.endReached}>
        {children}
      </ListBody>
    );
    // Inside a Screen the list is part of the screen's scroll view; on its own it scrolls itself.
    return host ? body : <ScrollHostView style={{ flex: 1 }}>{body}</ScrollHostView>;
  },

  ListItem: ({ props, children, events, node }) => {
    const theme = useTheme();
    const palette = useViewPalette();
    const ref = useRef<ComponentRef<typeof View>>(null);
    useAppear(ref, events.appear);
    const content = (
      <>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[textStyle(theme, "body"), { color: palette.text, fontWeight: "600" }]}>{props.title}</Text>
          {props.subtitle !== undefined && <Text style={[textStyle(theme, "caption"), { color: palette.secondaryText }]}>{props.subtitle}</Text>}
        </View>
        {props.trailing !== undefined && <Text style={[textStyle(theme, "body"), { color: palette.secondaryText }]}>{props.trailing}</Text>}
        {children.length > 0 && <View style={styles.itemAccessory}>{children}</View>}
        {events.press && children.length === 0 && <Text style={[styles.chevron, { color: palette.secondaryText }]}>›</Text>}
      </>
    );
    const style = [styles.item, { backgroundColor: palette.card, borderColor: palette.border, borderRadius: radius(theme, "md") }];
    if (!events.press) {
      return (
        <View ref={ref} style={style} testID={node.id} {...a11yProps(props)}>
          {content}
        </View>
      );
    }
    return (
      <Pressable
        ref={ref}
        onPress={events.press}
        style={({ pressed }) => [style, pressed && styles.pressed]}
        testID={node.id}
        accessibilityRole="button"
        accessibilityLabel={props.subtitle ? `${props.title}, ${props.subtitle}` : props.title}
        {...a11yProps(props)}
      >
        {content}
      </Pressable>
    );
  },

  Badge: ({ props, node }) => {
    const palette = useViewPalette();
    const tone: Tone = props.tone ?? "primary";
    return (
      <View style={[styles.badge, { backgroundColor: palette.tone[tone] }]} testID={node.id} accessibilityLabel={String(props.count)}>
        <Text style={[styles.badgeText, { color: palette.onTone }]}>{props.count}</Text>
      </View>
    );
  },

  Skeleton: ({ props, events, node }) => {
    const ref = useRef<ComponentRef<typeof View>>(null);
    useAppear(ref, events.appear);
    // A deferred part that never arrived (progressive documents): offer a retry instead of shimmering forever.
    const { failed, retry } = useDeferred(node);
    if (failed) return <SkeletonFailed onRetry={retry} />;
    return (
      <View ref={ref} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <SkeletonLines lines={props.lines ?? 3} />
      </View>
    );
  },

  PagePlaceholder: ({ props, events, node }) => {
    const ref = useRef<ComponentRef<typeof View>>(null);
    useAppear(ref, events.appear);
    // The height the real page last had (same id), so swapping it for this placeholder doesn't move the scroll position.
    const { height = props.estimatedHeight } = usePlaceholderHeight(node);
    return (
      <View ref={ref} testID={node.id} style={{ height, overflow: "hidden", gap: 12 }} accessibilityLabel="Loading" accessibilityRole="progressbar">
        <SkeletonLines lines={Math.max(1, Math.floor(height / 40))} />
      </View>
    );
  },

  // Extends std: a product tile built from std's Image, Text, and Stack, so it follows the same theme and the same
  // server theme overrides as std's own components. Only the tile (surface, border, shadow, badge) is the app's.
  ProductCard: ({ props, events, node }) => {
    const theme = useTheme();
    const palette = useViewPalette();
    const style = [
      styles.product,
      {
        backgroundColor: palette.card,
        borderColor: palette.border,
        borderRadius: radius(theme, "lg"),
        ...shadow(palette.elevation[props.elevation ?? "flat"]),
      },
    ];
    const content = (
      <>
        <StdImage props={{ media: props.image, aspect: 1.6, radius: "md" }} events={{}} />
        <StdStack props={{ direction: "row", justify: "between", align: "center", gap: "sm" }} events={{}}>
          <StdText props={{ text: props.name, textStyle: "label", lines: 1 }} />
          {props.badge !== undefined && (
            <View style={[styles.badge, { backgroundColor: palette.tone.primary }]}>
              <Text style={[styles.badgeText, { color: palette.onTone }]}>{props.badge}</Text>
            </View>
          )}
        </StdStack>
        <StdText props={{ text: props.price, textStyle: "body", tone: "primary" }} />
      </>
    );
    if (!events.press)
      return (
        <View style={style} testID={node.id} {...a11yProps(props)}>
          {content}
        </View>
      );
    return (
      <Pressable
        onPress={events.press}
        style={({ pressed }) => [style, pressed && styles.pressed]}
        testID={node.id}
        accessibilityRole="button"
        {...a11yProps(props)}
      >
        {content}
      </Pressable>
    );
  },
});

/** An iOS/Android shadow for an elevation value. */
const shadow = (depth: number) => ({
  shadowColor: "#000",
  shadowOpacity: depth ? 0.16 : 0,
  shadowRadius: depth,
  shadowOffset: { width: 0, height: depth / 2 },
  elevation: depth,
});

function ListBody({
  gap,
  header,
  empty,
  onEndReached,
  children,
}: {
  gap: number;
  header: ReactNode[];
  empty: ReactNode[];
  onEndReached: (() => void) | undefined;
  children: ReactNode[];
}): ReactNode {
  useEndReached(useScrollHost(), onEndReached);
  return (
    <View style={{ gap }}>
      {header}
      {children.length > 0 ? children : empty}
    </View>
  );
}

function SkeletonFailed({ onRetry }: { onRetry: () => void }): ReactNode {
  const palette = useViewPalette();
  return (
    <Pressable accessibilityRole="button" onPress={onRetry} style={{ paddingVertical: 8 }}>
      <Text style={{ color: palette.secondaryText }}>Couldn't load this. Tap to retry.</Text>
    </Pressable>
  );
}

function SkeletonLines({ lines }: { lines: number }): ReactNode {
  const palette = useViewPalette();
  return (
    <View style={{ gap: 10, paddingVertical: 4 }}>
      {Array.from({ length: lines }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder lines; the position is the identity.
        <View key={i} style={{ height: 14, borderRadius: 7, backgroundColor: palette.skeleton, width: i === lines - 1 && lines > 1 ? "60%" : "100%" }} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth },
  pressed: { opacity: 0.7 },
  product: { flexGrow: 1, flexBasis: 150, maxWidth: 280, gap: 8, padding: 8, borderWidth: StyleSheet.hairlineWidth },
  item: { flexDirection: "row", alignItems: "center", gap: 12, padding: 14, borderWidth: StyleSheet.hairlineWidth, minHeight: 56 },
  itemAccessory: { flexShrink: 0 },
  chevron: { fontSize: 24, lineHeight: 24 },
  badge: { minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 13, fontWeight: "700" },
});
