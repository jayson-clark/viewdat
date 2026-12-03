import type { Block, Inline, Mark } from "./schema.js";

/** The `textStyle` token a heading level renders in. */
export const HEADING_STYLES = ["display", "title", "heading", "subheading", "label", "label"] as const;

export const hasMark = (run: Inline, mark: Mark): boolean => run.marks?.includes(mark) ?? false;

/** The text of a block's inline runs, for an accessible label. */
export const plainText = (block: Block): string => (block.type === "list" ? "" : (block.content?.map((r) => r.text).join("") ?? ""));
