import type { ReactNode } from "react";
import { Platform, Text as RNText, View, type TextStyle, type ViewStyle } from "react-native";
import type { ThemeValues } from "@viewdat/catalog";
import { a11yProps } from "@viewdat/react-native";
import type { PartProps } from "../components.js";
import { at, radiusOf, sizeStyle, spacing, surfaceOf, textStyleOf, toneOf, useLook, withFont, type Level, type Props, type Style } from "../layout.js";
import { useLinkDispatch } from "../link.js";
import { blockAlign, bolder, hasMark, HEADING_STYLES, headingLevel, listStart, runLook } from "../rich.js";
import type { Block, Inline } from "../schema.js";
import { usePlace } from "./box.js";

const ALIGN = { start: "auto", center: "center", end: "right" } as const;

/** A text style and tone as a style; with `own`, the node's own font props over the style, at that level. */
/** A font family on this platform: "monospace" is a family on Android only. */
const nativeFamily = (family: string): string => (family === "monospace" && Platform.OS === "ios" ? "Menlo" : family);

export function typography(theme: ThemeValues, name: string | undefined, tone?: unknown, own?: { props: Props; level: Level }): TextStyle {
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

export function Text({ props }: PartProps<"Text">) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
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

export function RichText({ props }: PartProps<"RichText">) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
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
