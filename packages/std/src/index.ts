// The std catalog and the schemas custom components can reuse, for defining catalogs (brings zod). Client code uses
// "@viewdat/std/client" (the theme) and the registries at "@viewdat/std/web" and "@viewdat/std/native".
export { defineStd, std, type DefineStdOptions, type RawColor, type RawGroup, type Std } from "./catalog.js";
export {
  MARKS,
  inlineText,
  media,
  richText,
  sizeProps,
  video,
  type Block,
  type BlockAlign,
  type Inline,
  type LinkAction,
  type Mark,
  type Media,
  type RichText,
  type Size,
  type Video,
} from "./schema.js";
export type { EmbedAllowList, IconGlyph, StdOptions } from "./types.js";
