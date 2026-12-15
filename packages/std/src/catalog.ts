import { z } from "zod";
import { breakpointMap, component, defineCatalog, token } from "@viewdat/catalog";
import { media, mediaWidth, richText, sizeProps } from "./schema.js";

const space = breakpointMap(token("space")).optional();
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
const hairline = breakpointMap(z.union([z.literal("none"), token("surface")])).optional();
/** `layers` puts the children on top of each other: the first sets the size, and each later one covers it. */
const direction = breakpointMap(z.enum(["row", "column", "layers"])).optional();
const radius = breakpointMap(token("radius")).optional();
const opacity = breakpointMap(z.number().min(0).max(1)).optional();

const field = { disabled: z.boolean().optional(), error: z.string().optional() };

/**
 * The standard catalog. Include it in an app catalog (`include: [{ catalog: std, adopted: { 1: 1 } }]`) to
 * use `Stack`, `Text`, `Button`, .... The app's `space`, `radius`, `tone`, `surface`, `shadow`, `gradient`, `textStyle`, and
 * `breakpoint` token groups must then list every value std defines (and the app's theme their values).
 */
export const std = defineCatalog({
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
        background: breakpointMap(token("surface")).optional(),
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
      props: z.object({
        text: z.string(),
        textStyle: breakpointMap(token("textStyle")).optional(),
        tone: breakpointMap(token("tone")).optional(),
        align: breakpointMap(z.enum(["start", "center", "end"])).optional(),
        lines: z.number().int().min(1).optional(),
        heading: z.number().int().min(1).max(6).optional(),
        ...sizeProps,
      }),
      a11y: true,
    }),
    RichText: component({
      props: z.object({
        content: richText(),
        textStyle: breakpointMap(token("textStyle")).optional(),
        tone: breakpointMap(token("tone")).optional(),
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
    Icon: component({
      description: "A glyph the app supplies by name (createStdRegistry({ icons })).",
      props: z.object({ name: z.string(), size: z.number().positive().optional(), tone: breakpointMap(token("tone")).optional() }),
      a11y: true,
    }),
    Button: component({
      props: z.object({
        label: z.string(),
        icon: z.string().optional(),
        tone: breakpointMap(token("tone")).optional(),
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

export type Std = typeof std;
