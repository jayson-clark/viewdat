// What a raw value may be (`defineStd({ raw })`). The schemas check it, and so do the components: production clients
// don't validate props, and some come from stored content.
import type { FontWeight } from "./schema.js";

/** A hex color: `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa`. */
export const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
/** A font family name: letters, digits, spaces, `_` and `-`. */
export const FONT_FAMILY = /^[A-Za-z0-9 _-]{1,64}$/;

/** `v` when it is a finite number over 0. */
export const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

export interface RawFont {
  family?: string;
  size?: number;
  weight?: FontWeight;
  letterSpacing?: number;
}

/** The font values a node or a text run sets, without the ones that aren't valid. */
export function rawFont(p: { fontFamily?: unknown; fontSize?: unknown; fontWeight?: unknown; letterSpacing?: unknown }): RawFont {
  const out: RawFont = {};
  if (typeof p.fontFamily === "string" && FONT_FAMILY.test(p.fontFamily)) out.family = p.fontFamily;
  const size = positive(p.fontSize);
  if (size !== undefined) out.size = size;
  if (typeof p.fontWeight === "string" && /^[1-9]00$/.test(p.fontWeight)) out.weight = p.fontWeight as FontWeight;
  if (typeof p.letterSpacing === "number" && Number.isFinite(p.letterSpacing)) out.letterSpacing = p.letterSpacing;
  return out;
}
