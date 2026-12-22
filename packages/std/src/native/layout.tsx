import { useMemo, useRef } from "react";
import { Pressable, ScrollView, View, type ViewStyle } from "react-native";
import { a11yProps, AppearViewport, notifyAppearScroll, useAppear } from "@viewdat/react-native";
import { NestedView, ThemeContext, useSchemeTheme } from "@viewdat/react/internal";
import type { PartProps } from "../components.js";
import { at, isLayered, paddingStyle, ParentContext, sizeStyle, spacing, stackStyle, surfaceOf, useLook, withScheme, type FlexParent } from "../layout.js";
import { FILL, nativeStyle, useFlexParent, useLevel, usePlace, useSlots } from "./box.js";
import { Backdrop } from "./media.js";

const ACTIVATE = [{ name: "activate" }];

export function Stack({ props, children, events = {}, links }: PartProps<"Stack">) {
  // The container's own colors are in its scheme too.
  const merged = useSchemeTheme(props.colorScheme);
  const around = useLook();
  const theme = merged ? withScheme(merged.theme, merged.scheme) : around;
  const { parent, level } = usePlace(props);
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const style = nativeStyle({ ...stackStyle(props, theme, level, around), ...sizeStyle(props, parent, theme, level) });
  const { self, onLayout } = useFlexParent(props, ref, style);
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

export function Scroll({ props, children }: PartProps<"Scroll">) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
  const dir = props.horizontal ? "row" : "column";
  const self = useMemo<FlexParent>(() => ({ direction: dir, gap: props.gap, content: null }), [dir, props.gap]);
  const slots = useSlots(children, { layers: false, layered: false, ordered: true });
  const style = sizeStyle(props, parent, theme, level);
  const content = {
    flexDirection: dir,
    ...paddingStyle(props, theme, level),
    ...(props.gap && { gap: spacing(theme, at(props.gap, level)) ?? 0 }),
  };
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

export function Spacer({ props }: PartProps<"Spacer">) {
  const theme = useLook();
  const size = spacing(theme, at(props.size, useLevel(props, null)));
  const style: ViewStyle = size === undefined ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 } : { flexGrow: 0, flexShrink: 0, flexBasis: size };
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={style} />;
}

export function Divider({ props }: PartProps<"Divider">) {
  const theme = useLook();
  const line = surfaceOf(theme, "border");
  const style: ViewStyle = props.vertical
    ? { alignSelf: "stretch", flexShrink: 0, width: 1, backgroundColor: line }
    : { alignSelf: "stretch", flexShrink: 0, height: 1, backgroundColor: line };
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={style} />;
}

/** Another view, loaded in its own request, in a column box like a Stack's. */
export function Region({ props }: PartProps<"Region">) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
  const ref = useRef<any>(null);
  const style = nativeStyle(sizeStyle(props, parent, theme, level));
  const { self, onLayout } = useFlexParent({}, ref, style);
  return (
    <View ref={ref} onLayout={onLayout} style={style as ViewStyle}>
      <ParentContext value={self}>
        <NestedView path={props.path as string} />
      </ParentContext>
    </View>
  );
}
