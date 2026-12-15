import type { Block, Inline, Mark } from "./schema.js";

/** The `textStyle` token a heading level renders in. */
export const HEADING_STYLES = ["display", "title", "heading", "subheading", "label", "label"] as const;

export const hasMark = (run: Inline, mark: Mark): boolean => run.marks?.includes(mark) ?? false;

/** The text of a block's inline runs, for an accessible label. */
export const plainText = (block: Block): string => (block.type === "list" ? "" : (block.content?.map((r) => r.text).join("") ?? ""));

/**
 * The weight of bold text over text of `weight` (`400` when unknown): CSS's `bolder`, so bold in a text that is
 * already heavy is heavier still, never lighter (400 → 700, 600 → 900).
 */
export function bolder(weight: string | number | undefined): "400" | "700" | "900" {
  const w = Number(weight === undefined || weight === "normal" ? 400 : weight === "bold" ? 700 : weight);
  if (!Number.isFinite(w)) return "700";
  return w < 350 ? "400" : w < 550 ? "700" : "900";
}
