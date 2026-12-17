import type { ReactNode } from "react";

/** A glyph the app supplies for `Icon`: renders the icon at `size` px in `color` (an SVG, an icon-font character, ...). */
export type IconGlyph = (props: { size: number; color: string }) => ReactNode;

/**
 * The pages `Embed` may show. An entry is a URL (`"https://www.google.com/maps/embed"`), which allows the same
 * scheme and host (and port, when it has one) under its path, or a scheme (`"https:"`), which allows every page with
 * it; a function decides for itself. Only `https:` (and `http:`) pages are ever embedded.
 */
export type EmbedAllowList = readonly string[] | ((url: URL) => boolean);

/** Options for the std component implementations (`createStdRegistry`, `stdComponents`). */
export interface StdOptions {
  /** The icons `Icon` and `Button.icon` can show, by name. An unknown name renders nothing. */
  icons?: Readonly<Record<string, IconGlyph>>;
  /** The pages `Embed` may show. Default: none (an `Embed` renders nothing). */
  embeds?: EmbedAllowList;
}
