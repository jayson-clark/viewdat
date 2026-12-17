import { z } from "zod";
import { breakpointMap } from "@viewdat/catalog";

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
/** A run of rich text with its marks and an optional link. */
export interface Inline {
  text: string;
  marks?: Mark[];
  link?: LinkAction;
}
/** A rich text block: a paragraph, quote, heading (level 1 to 6), code block, or list (each item a list of blocks). */
export type Block =
  | { type: "paragraph" | "quote"; content?: Inline[] }
  | { type: "heading"; level: number; content?: Inline[] }
  | { type: "code"; language?: string; content?: Inline[] }
  | { type: "list"; ordered?: boolean; items: Block[][] };
/** The rich text value: blocks of inline runs. */
export interface RichText {
  blocks: Block[];
}

const inline: z.ZodType<Inline> = z.object({
  text: z.string(),
  marks: z.array(z.enum(MARKS)).optional(),
  link: z.looseObject({ do: z.string() }).optional(),
}) as z.ZodType<Inline>;
const content = z.array(inline).optional();

const inlineTextSchema: z.ZodType<string | Inline[]> = z.union([z.string(), z.array(inline)]) as z.ZodType<string | Inline[]>;
/**
 * The schema of `Text`'s `text`: plain text, or inline runs (with `marks` and `link`s, as in rich text). Use it for a
 * prop of a custom component that shows a line or paragraph with some of its words bold or linked.
 */
export const inlineText = (): z.ZodType<string | Inline[]> => inlineTextSchema;

/** Block schemas nest lists `depth` levels deep (the schema must be finite to export as JSON Schema). */
function block(depth: number): z.ZodType<Block> {
  const options: z.ZodType[] = [
    z.object({ type: z.literal("paragraph"), content }),
    z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6), content }),
    z.object({ type: z.literal("quote"), content }),
    z.object({ type: z.literal("code"), language: z.string().optional(), content }),
  ];
  if (depth > 0) options.push(z.object({ type: z.literal("list"), ordered: z.boolean().optional(), items: z.array(z.array(block(depth - 1))) }));
  return z.discriminatedUnion("type", options as never) as unknown as z.ZodType<Block>;
}

const richTextSchema: z.ZodType<RichText> = z.object({ blocks: z.array(block(3)) }) as z.ZodType<RichText>;
/** The schema of the std rich text value (`{ blocks }`); use it for a prop of a custom component that carries rich text. */
export const richText = (): z.ZodType<RichText> => richTextSchema;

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
  /** Shown until the image paints: a color, or a blurhash (its average color is used). */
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
