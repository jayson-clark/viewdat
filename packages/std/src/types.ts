import type { ReactNode } from "react";

/** A glyph the app supplies for `Icon`: renders the icon at `size` px in `color` (an SVG, an icon-font character, ...). */
export type IconGlyph = (props: { size: number; color: string }) => ReactNode;

export interface StdOptions {
  /** The icons `Icon` and `Button.icon` can show, by name. An unknown name renders nothing. */
  icons?: Readonly<Record<string, IconGlyph>>;
}
