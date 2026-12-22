import { z } from "zod";
import { breakpointMap, token } from "@viewdat/catalog";

// ── Sizing ─────────────────────────────────────────────────────────────────

const fixedSize = z.object({ fixed: z.number().min(0) });
const fractionSize = z.object({ fraction: z.number().min(0).max(1) });
/** How a node sizes itself along an axis inside its parent `Stack`: content (`hug`), the free space (`fill`), pixels, or a share of the parent. */
const size = z.union([z.literal("hug"), z.literal("fill"), fixedSize, fractionSize]);
/** How a node sizes itself along an axis in its parent `Stack`: `"hug"`, `"fill"`, `{ fixed }` pixels, or `{ fraction }` of the parent (0 to 1). */
export type Size = z.infer<typeof size>;

const limit = breakpointMap(z.number().min(0)).optional();

/** Where a node goes among its siblings: lower first, siblings with the same value in document order (all are 0 by default). */
export const order = breakpointMap(z.number().int()).optional();

/**
 * The props a node places and sizes itself with in its parent `Stack` (`width`, `height`, their `min`/`max`, and
 * `order`), shared by the layout-aware std components; spread them into a custom component's props.
 */
export const sizeProps = {
  width: breakpointMap(size).optional(),
  height: breakpointMap(size).optional(),
  minWidth: limit,
  maxWidth: limit,
  minHeight: limit,
  maxHeight: limit,
  order,
};

/** The width of something with no content width of its own (an `Image`): the free space, pixels, or a share of the parent. */
export const mediaWidth = breakpointMap(z.union([z.literal("fill"), fixedSize, fractionSize])).optional();

// ── Raw values ─────────────────────────────────────────────────────────────

/**
 * The groups of raw values an app can let std's props take, next to tokens (`defineStd({ raw })`):
 * - `space`: a number of px wherever a `space` token goes (padding, gaps, `Spacer.size`).
 * - `radius`: a number of px wherever a `radius` token goes.
 * - `color`: a hex color, or `{ light, dark }` hex colors, wherever a `surface` or `tone` token goes (text runs' `tone` and `highlight` too).
 * - `font`: `Text`'s and `RichText`'s `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, and `letterSpacing`, over
 *   their text style, and the same on a text run (but `lineHeight`, which is its paragraph's).
 */
export type RawGroup = "space" | "radius" | "color" | "font";

/** Options for `defineStd`, and for the text schemas (`inlineText`, `richText`) of custom components in a catalog that has them. */
export interface DefineStdOptions<R extends RawGroup = never> {
  /** The groups of raw values std's props take next to tokens. Default: none (tokens only). */
  raw?: readonly R[];
}

const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const hex = z.string().regex(HEX);
/** A raw color: a hex color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), the same in both schemes, or one per scheme. */
export const rawColor = z.union([hex, z.object({ light: hex, dark: hex })]);
/** A raw color value: a hex color for both schemes, or one per scheme (`{ light, dark }`). */
export type RawColor = string | { light: string; dark: string };

/** A raw font family name (letters, digits, spaces, `_` and `-`), and a raw font weight. */
export const fontFamily = z.string().regex(/^[A-Za-z0-9 _-]{1,64}$/);
export const fontWeight = z.enum(["100", "200", "300", "400", "500", "600", "700", "800", "900"]);
/** A raw font weight, `"100"` to `"900"`. */
export type FontWeight = z.infer<typeof fontWeight>;

// ── Rich text ──────────────────────────────────────────────────────────────

/** The inline marks rich text supports. */
export const MARKS = ["bold", "italic", "underline", "strike", "code"] as const;
/** One inline mark: bold, italic, underline, strike, or code. */
export type Mark = (typeof MARKS)[number];

/** A link target: any Viewdat action (`navigate`, `openUrl`, a server or app action, a sequence, ...), dispatched when the link is activated. */
export interface LinkAction {
  do: string;
  [param: string]: unknown;
}
/**
 * A run of rich text: its words, marks, an optional link, and its own look, over its paragraph's. `tone` colors the
 * words, `highlight` puts a tone's tint behind them, and `textStyle` sets their size, weight, family, and letter
 * spacing (the paragraph's line height stays). In a catalog with raw `color`, `tone` and `highlight` also take raw
 * colors; with raw `font`, a run takes `fontFamily`, `fontSize`, `fontWeight`, and `letterSpacing` too.
 */
export interface Inline {
  text: string;
  marks?: Mark[];
  link?: LinkAction;
  tone?: string | RawColor;
  highlight?: string | RawColor;
  textStyle?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: FontWeight;
  letterSpacing?: number;
}
/** Where a block's lines go, over its `RichText`'s `align`. */
export type BlockAlign = "start" | "center" | "end";
/**
 * A rich text block: a paragraph, quote, heading (level 1 to 6), code block, list (each item a list of blocks; an
 * ordered list counts from `start`, default 1), or divider (a rule between blocks). Paragraphs, headings, and quotes
 * take their own `align`.
 */
export type Block =
  | { type: "paragraph" | "quote"; content?: Inline[]; align?: BlockAlign }
  | { type: "heading"; level: number; content?: Inline[]; align?: BlockAlign }
  | { type: "code"; language?: string; content?: Inline[] }
  | { type: "list"; ordered?: boolean; start?: number; items: Block[][] }
  | { type: "divider" };
/** The rich text value: blocks of inline runs. */
export interface RichText {
  blocks: Block[];
}

const align = z.enum(["start", "center", "end"]).optional();
/** Block schemas nest lists `depth` levels deep (the schema must be finite to export as JSON Schema). */
function block(depth: number, content: z.ZodType): z.ZodType<Block> {
  const options: z.ZodType[] = [
    z.object({ type: z.literal("paragraph"), content, align }),
    z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6), content, align }),
    z.object({ type: z.literal("quote"), content, align }),
    z.object({ type: z.literal("code"), language: z.string().optional(), content }),
    z.object({ type: z.literal("divider") }),
  ];
  if (depth > 0)
    options.push(
      z.object({
        type: z.literal("list"),
        ordered: z.boolean().optional(),
        start: z.number().int().min(0).optional(),
        items: z.array(z.array(block(depth - 1, content))),
      }),
    );
  return z.discriminatedUnion("type", options as never) as unknown as z.ZodType<Block>;
}

interface TextSchemas {
  inline: z.ZodType<string | Inline[]>;
  rich: z.ZodType<RichText>;
}
const textSchemas = new Map<string, TextSchemas>();

/** The text schemas for a catalog with these raw groups (only `color` and `font` change them): one instance per set. */
export function textSchemasFor(raw: ReadonlySet<RawGroup>): TextSchemas {
  const color = raw.has("color");
  const font = raw.has("font");
  const key = `${color}|${font}`;
  let out = textSchemas.get(key);
  if (!out) {
    const colorValue = color ? z.union([token("tone"), rawColor]) : token("tone");
    const inline = z.object({
      text: z.string(),
      marks: z.array(z.enum(MARKS)).optional(),
      link: z.looseObject({ do: z.string() }).optional(),
      tone: colorValue.optional(),
      highlight: colorValue.optional(),
      textStyle: token("textStyle").optional(),
      ...(font && {
        fontFamily: fontFamily.optional(),
        fontSize: z.number().positive().optional(),
        fontWeight: fontWeight.optional(),
        letterSpacing: z.number().optional(),
      }),
    });
    const content = z.array(inline).optional();
    out = {
      inline: z.union([z.string(), z.array(inline)]) as unknown as z.ZodType<string | Inline[]>,
      rich: z.object({ blocks: z.array(block(3, content)) }) as unknown as z.ZodType<RichText>,
    };
    textSchemas.set(key, out);
  }
  return out;
}

const groups = (options: DefineStdOptions<RawGroup>): ReadonlySet<RawGroup> => new Set(options.raw ?? []);

/**
 * The schema of `Text`'s `text`: plain text, or inline runs (with `marks`, `link`s, and their own look, as in rich
 * text). Use it for a prop of a custom component that shows a line or paragraph with some of its words bold, colored,
 * or linked. Pass the `raw` groups the app's std takes (`inlineText({ raw: ["color"] })`) for runs that take the same.
 */
export const inlineText = (options: DefineStdOptions<RawGroup> = {}): z.ZodType<string | Inline[]> => textSchemasFor(groups(options)).inline;

/**
 * The schema of the std rich text value (`{ blocks }`); use it for a prop of a custom component that carries rich
 * text. Pass the `raw` groups the app's std takes, as for `inlineText`.
 */
export const richText = (options: DefineStdOptions<RawGroup> = {}): z.ZodType<RichText> => textSchemasFor(groups(options)).rich;

// ── Media ──────────────────────────────────────────────────────────────────

/** An image value: what std's image props and `media()` take. */
export interface Media {
  src: string;
  /** Intrinsic size of `src` in pixels; sets the aspect ratio before the image loads. */
  width: number;
  height: number;
  alt: string;
  /** The point to keep in view when the image is cropped, as fractions of its width and height. Default: the center. */
  focal?: [number, number];
  /** Shown until the image paints: a color, or a blurhash (decoded to a small blurred image). */
  placeholder?: { blurhash: string } | { color: string };
  /** Alternate resolutions of the image; the smallest one that covers the rendered pixel width is used. */
  sources?: { width: number; src: string }[];
}

const fraction = z.number().min(0).max(1);
const mediaSchema: z.ZodType<Media> = z.object({
  src: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  alt: z.string(),
  focal: z.tuple([fraction, fraction]).optional(),
  placeholder: z.union([z.object({ blurhash: z.string() }), z.object({ color: z.string() })]).optional(),
  sources: z.array(z.object({ width: z.number().int().positive(), src: z.string() })).optional(),
}) as z.ZodType<Media>;
/** The schema of the std media value; use it for a prop of a custom component that shows an image. */
export const media = (): z.ZodType<Media> => mediaSchema;

// ── Video ──────────────────────────────────────────────────────────────────

/** A video: its sources, its size, a poster, and captions. */
export interface Video {
  /** The files or streams of the video, in order of preference (a player takes the first it can play): `type` is the MIME type (`video/mp4`, `application/x-mpegURL` for HLS). */
  sources: { src: string; type?: string }[];
  /** Its size in pixels; sets the aspect ratio before it loads. */
  width: number;
  height: number;
  /** What it shows, for screen readers: `""` marks it decorative (a looping background). */
  alt: string;
  /** Shown until it plays. */
  poster?: Media;
  /** WebVTT captions (the web; a native player shows the captions in the stream, such as HLS's). */
  captions?: { src: string; lang: string; label: string; default?: boolean }[];
}

const videoSchema: z.ZodType<Video> = z.object({
  sources: z.array(z.object({ src: z.string(), type: z.string().optional() })).min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  alt: z.string(),
  poster: mediaSchema.optional(),
  captions: z.array(z.object({ src: z.string(), lang: z.string(), label: z.string(), default: z.boolean().optional() })).optional(),
}) as z.ZodType<Video>;
/** The schema of the std video value; use it for a prop of a custom component that plays a video. */
export const video = (): z.ZodType<Video> => videoSchema;
