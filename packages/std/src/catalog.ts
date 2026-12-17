import { z } from "zod";
import { breakpointMap, component, defineCatalog, token, type TokenSchema } from "@viewdat/catalog";
import { inlineText, media, mediaWidth, richText, sizeProps, video } from "./schema.js";

/**
 * The groups of raw values an app can let std's props take, next to tokens (`defineStd({ raw })`):
 * - `space`: a number of px wherever a `space` token goes (padding, gaps, `Spacer.size`).
 * - `radius`: a number of px wherever a `radius` token goes.
 * - `color`: a hex color, or `{ light, dark }` hex colors, wherever a `surface` or `tone` token goes.
 * - `font`: `Text`'s `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, and `letterSpacing`, over its text style.
 */
export type RawGroup = "space" | "radius" | "color" | "font";

/** Options for `defineStd`. */
export interface DefineStdOptions<R extends RawGroup = never> {
  /** The groups of raw values std's props take next to tokens. Default: none (tokens only). */
  raw?: readonly R[];
}

const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const hex = z.string().regex(HEX);
/** A raw color: a hex color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), the same in both schemes, or one per scheme. */
const rawColor = z.union([hex, z.object({ light: hex, dark: hex })]);
/** A raw color value: a hex color for both schemes, or one per scheme (`{ light, dark }`). */
export type RawColor = string | { light: string; dark: string };

const px = z.number().min(0);
const fontProps = {
  fontFamily: breakpointMap(z.string().regex(/^[A-Za-z0-9 _-]{1,64}$/)).optional(),
  fontSize: breakpointMap(z.number().positive()).optional(),
  fontWeight: breakpointMap(z.enum(["100", "200", "300", "400", "500", "600", "700", "800", "900"])).optional(),
  lineHeight: breakpointMap(z.number().positive()).optional(),
  letterSpacing: breakpointMap(z.number()).optional(),
};

type Widened<R, G extends RawGroup, T extends z.ZodType, Raw> = G extends R ? z.ZodType<z.output<T> | Raw, z.input<T> | Raw> : T;
type Space<R> = Widened<R, "space", TokenSchema<"space">, number>;
type Radius<R> = Widened<R, "radius", TokenSchema<"radius">, number>;
type Surface<R> = Widened<R, "color", TokenSchema<"surface">, RawColor>;
type Tone<R> = Widened<R, "color", TokenSchema<"tone">, RawColor>;
type FontProps<R> = "font" extends R ? typeof fontProps : {};

function stdCatalog<R extends RawGroup>(raw: ReadonlySet<RawGroup>) {
  const or = <T extends z.ZodType>(group: RawGroup, schema: T, wide: z.ZodType): T => (raw.has(group) ? (z.union([schema, wide]) as unknown as T) : schema);
  const spaceValue = or("space", token("space"), px) as Space<R>;
  const radiusValue = or("radius", token("radius"), px) as Radius<R>;
  const surfaceValue = or("color", token("surface"), rawColor) as Surface<R>;
  const toneValue = or("color", token("tone"), rawColor) as Tone<R>;
  const font = (raw.has("font") ? fontProps : {}) as FontProps<R>;

  const space = breakpointMap(spaceValue).optional();
  /** Padding all round, on an axis, or on one side (`start` and `end` follow the text direction); the most specific wins. */
  const padding = {
    padding: space,
    paddingX: space,
    paddingY: space,
    paddingTop: space,
    paddingBottom: space,
    paddingStart: space,
    paddingEnd: space,
  };
  /** A hairline in a `surface` color, or `none` (a side without one, or no border below some breakpoint). */
  const hairline = breakpointMap(z.union([z.literal("none"), surfaceValue])).optional();
  /** `layers` puts the children on top of each other: the first sets the size, and each later one covers it. */
  const direction = breakpointMap(z.enum(["row", "column", "layers"])).optional();
  const radius = breakpointMap(radiusValue).optional();
  const tone = breakpointMap(toneValue).optional();
  const opacity = breakpointMap(z.number().min(0).max(1)).optional();

  const field = { disabled: z.boolean().optional(), error: z.string().optional() };
  /** A calendar date, with no time or time zone to shift it. */
  const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

  return defineCatalog({
    name: "std",
    version: 1,
    tokens: {
      space: ["none", "xs", "sm", "md", "lg", "xl"],
      radius: ["none", "sm", "md", "lg", "full"],
      tone: ["neutral", "muted", "primary", "success", "warning", "danger"],
      surface: ["base", "raised", "sunken", "border"],
      shadow: ["none", "sm", "md", "lg"],
      gradient: ["none", "primary", "subtle", "scrim"],
      textStyle: ["display", "title", "heading", "subheading", "body", "label", "caption", "code"],
      breakpoint: ["sm", "md", "lg"],
    },
    components: {
      Stack: component({
        description:
          "A flex container (`direction` row or column), or `layers`: the children on top of each other, the first setting the size and each later one covering it. Layout props take a breakpoint map: { base, sm?, md?, lg? }. `overlay` is how much of the `background` color covers the `backgroundImage`, 0 to 1. A `gradient` (a theme value) paints over the background color, and over the image and its overlay. With a `press` action the whole container is a link or button.",
        props: z.object({
          direction,
          reverse: breakpointMap(z.boolean()).optional(),
          gap: space,
          gapX: space,
          gapY: space,
          ...padding,
          align: breakpointMap(z.enum(["start", "center", "end", "stretch"])).optional(),
          justify: breakpointMap(z.enum(["start", "center", "end", "between", "around"])).optional(),
          wrap: breakpointMap(z.boolean()).optional(),
          background: breakpointMap(surfaceValue).optional(),
          gradient: breakpointMap(token("gradient")).optional(),
          backgroundImage: media().optional(),
          overlay: breakpointMap(z.number().min(0).max(1)).optional(),
          border: hairline,
          borderTop: hairline,
          borderBottom: hairline,
          borderStart: hairline,
          borderEnd: hairline,
          shadow: breakpointMap(token("shadow")).optional(),
          radius,
          radiusTopStart: radius,
          radiusTopEnd: radius,
          radiusBottomStart: radius,
          radiusBottomEnd: radius,
          clip: breakpointMap(z.boolean()).optional(),
          opacity,
          colorScheme: z.enum(["light", "dark", "inverse"]).optional(),
          ...sizeProps,
        }),
        events: ["press", "appear"],
        children: true,
        a11y: true,
      }),
      Scroll: component({
        description: "A scrolling container (vertical, or horizontal with `horizontal`).",
        props: z.object({ horizontal: z.boolean().optional(), gap: space, ...padding, ...sizeProps }),
        children: true,
        a11y: true,
      }),
      Spacer: component({
        description: "Empty space: `size` px token, or all the free space of the parent Stack when absent.",
        props: z.object({ size: space }),
      }),
      Divider: component({ description: "A hairline rule across the parent Stack.", props: z.object({ vertical: z.boolean().optional() }) }),
      Text: component({
        description:
          "A line or paragraph of text, styled as a unit. `text` is a string, or inline runs (`{ text, marks?, link? }`, as in RichText) to make some words bold, italic, or a link. `heading` (1 to 6) makes it a heading; `lines` truncates it.",
        props: z.object({
          text: inlineText(),
          textStyle: breakpointMap(token("textStyle")).optional(),
          tone,
          align: breakpointMap(z.enum(["start", "center", "end"])).optional(),
          lines: z.number().int().min(1).optional(),
          heading: z.number().int().min(1).max(6).optional(),
          ...font,
          ...sizeProps,
        }),
        a11y: true,
      }),
      RichText: component({
        props: z.object({
          content: richText(),
          textStyle: breakpointMap(token("textStyle")).optional(),
          tone,
          ...sizeProps,
        }),
        a11y: true,
      }),
      Image: component({
        description:
          "A media value at its aspect ratio (or `aspect`, width over height, cropping around the value's focal point). `width` (fill, fixed, or a fraction) defaults to fill; the height follows the ratio, even in a row.",
        props: z.object({
          media: media(),
          fit: breakpointMap(z.enum(["cover", "contain"])).optional(),
          aspect: breakpointMap(z.number().positive()).optional(),
          radius,
          opacity,
          priority: z.boolean().optional(),
          width: mediaWidth,
          maxWidth: sizeProps.maxWidth,
          order: sizeProps.order,
        }),
        events: ["appear"],
        a11y: true,
      }),
      Video: component({
        description:
          "A video at its aspect ratio (or `aspect`), with a poster until it plays and controls (`controls`, default true). `autoplay` plays it muted, except for users who reduce motion, who get the controls instead. `play` fires when it starts playing, `end` when it ends.",
        props: z.object({
          video: video(),
          autoplay: z.boolean().optional(),
          loop: z.boolean().optional(),
          muted: z.boolean().optional(),
          controls: z.boolean().optional(),
          fit: breakpointMap(z.enum(["cover", "contain"])).optional(),
          aspect: breakpointMap(z.number().positive()).optional(),
          radius,
          opacity,
          width: mediaWidth,
          maxWidth: sizeProps.maxWidth,
          order: sizeProps.order,
        }),
        events: ["play", "end", "appear"],
        a11y: true,
      }),
      Embed: component({
        description:
          "A page from another site (a map, a booking form) in a frame, if the app allows its URL. `title` names it for screen readers. The box keeps `aspect` (width over height, 16/9 by default) unless it has a `height`.",
        props: z.object({
          url: z.string(),
          title: z.string(),
          aspect: breakpointMap(z.number().positive()).optional(),
          radius,
          ...sizeProps,
        }),
        events: ["appear"],
        a11y: true,
      }),
      Region: component({
        description:
          "Another view of the app's server, loaded by `path` in its own request: a live part of a page that is cached, or one that changes on its own schedule. It has its own caching, events, and channels. Shows nothing until it loads (give it a `minHeight` to keep its place), and nothing where the page is rendered on the server.",
        props: z.object({ path: z.string().regex(/^\/(?![\\/])/), ...sizeProps }),
      }),
      Icon: component({
        description: "A glyph the app supplies by name (createStdRegistry({ icons })).",
        props: z.object({ name: z.string(), size: z.number().positive().optional(), tone }),
        a11y: true,
      }),
      Button: component({
        props: z.object({
          label: z.string(),
          icon: z.string().optional(),
          tone,
          variant: breakpointMap(z.enum(["solid", "outline", "text"])).optional(),
          busy: z.boolean().optional(),
          disabled: z.boolean().optional(),
          ...sizeProps,
        }),
        events: ["press", "appear"],
        a11y: true,
      }),
      TextField: component({
        bindable: ["value"],
        props: z.object({
          value: z.string(),
          label: z.string().optional(),
          placeholder: z.string().optional(),
          keyboard: z.enum(["text", "email", "number", "phone", "url", "search"]).optional(),
          secure: z.boolean().optional(),
          multiline: z.boolean().optional(),
          ...field,
          ...sizeProps,
        }),
        events: ["change", "submit"],
        a11y: true,
      }),
      Select: component({
        description: 'One of `options`, bound to `value`: an option\'s value, or "" for none (then `placeholder` shows).',
        bindable: ["value"],
        props: z.object({
          value: z.string(),
          options: z.array(z.object({ value: z.string(), label: z.string(), disabled: z.boolean().optional() })),
          label: z.string().optional(),
          placeholder: z.string().optional(),
          ...field,
          ...sizeProps,
        }),
        events: ["change"],
        a11y: true,
      }),
      DateField: component({
        description: 'A date, bound to `value` as `YYYY-MM-DD` ("" for none), between `min` and `max`.',
        bindable: ["value"],
        props: z.object({
          value: z.union([z.literal(""), isoDate]),
          label: z.string().optional(),
          placeholder: z.string().optional(),
          min: isoDate.optional(),
          max: isoDate.optional(),
          ...field,
          ...sizeProps,
        }),
        events: ["change"],
        a11y: true,
      }),
      Checkbox: component({
        bindable: ["checked"],
        props: z.object({ checked: z.boolean(), label: z.string().optional(), ...field }),
        events: ["change"],
        a11y: true,
      }),
      Switch: component({
        bindable: ["checked"],
        props: z.object({ checked: z.boolean(), label: z.string().optional(), ...field }),
        events: ["change"],
        a11y: true,
      }),
    },
  });
}

/**
 * The standard catalog, with props that take raw values next to tokens in the `raw` groups (`defineStd({ raw: ["space", "color"] })`).
 * A raw value is the app's choice, declared in its catalog: without `raw`, std takes tokens only, so a server can't
 * send a value the app's design system didn't name. Include the result in an app catalog the way `std` is included.
 */
export function defineStd<const R extends RawGroup = never>(options: DefineStdOptions<R> = {}) {
  return stdCatalog<R>(new Set(options.raw ?? []));
}

/**
 * The standard catalog. Include it in an app catalog (`include: [{ catalog: std, adopted: { 1: 1 } }]`) to
 * use `Stack`, `Text`, `Button`, .... The app's `space`, `radius`, `tone`, `surface`, `shadow`, `gradient`, `textStyle`, and
 * `breakpoint` token groups must then list every value std defines (and the app's theme their values). Its props take
 * tokens only; `defineStd({ raw })` makes one whose props take raw values too.
 */
export const std = defineStd();

/** The type of the standard catalog (`std`), tokens only. */
export type Std = typeof std;
