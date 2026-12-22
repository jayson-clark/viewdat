import type { ThemeValues } from "@viewdat/catalog";
import { textStyleOf, toneOf } from "./layout.js";
import type { Block, Inline, Mark } from "./schema.js";

/** The `textStyle` token a heading level renders in. */
export const HEADING_STYLES = ["display", "title", "heading", "subheading", "label", "label"] as const;

/** A heading's level, 1 to 6 (props aren't validated in production, and it names an element). */
export const headingLevel = (v: unknown): number => (typeof v === "number" && v >= 1 ? Math.min(6, Math.floor(v)) : 1);

export const hasMark = (run: Inline, mark: Mark): boolean => run.marks?.includes(mark) ?? false;

/** The text of a block's inline runs, for an accessible label. */
export const plainText = (block: Block): string => ("content" in block ? (block.content?.map((r) => r.text).join("") ?? "") : "");

/**
 * The weight of bold text over text of `weight` (`400` when unknown): CSS's `bolder`, so bold in a text that is
 * already heavy is heavier still, never lighter (400 → 700, 600 → 900).
 */
export function bolder(weight: string | number | undefined): "400" | "700" | "900" {
  const w = Number(weight === undefined || weight === "normal" ? 400 : weight === "bold" ? 700 : weight);
  if (!Number.isFinite(w)) return "700";
  return w < 350 ? "400" : w < 550 ? "700" : "900";
}

/** A run's own look over its paragraph's: only what the run sets (undefined fields inherit). */
export interface RunLook {
  color?: string;
  background?: string;
  size?: number;
  weight?: string;
  family?: string;
  letterSpacing?: number;
}

const FAMILY = /^[A-Za-z0-9 _-]{1,64}$/;
const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/**
 * A run's `tone`, `highlight`, `textStyle`, and raw font fields as values. The line height is never the run's: lines
 * are as tall as their paragraph's, the same on the web and native.
 */
export function runLook(theme: ThemeValues, run: Inline): RunLook {
  const look: RunLook = {};
  // Production clients don't validate props: an unknown token is no value.
  if (run.tone != null) look.color = toneOf(theme, run.tone)?.color;
  if (run.highlight != null) look.background = toneOf(theme, run.highlight)?.subtle;
  if (typeof run.textStyle === "string") {
    const t = textStyleOf(theme, run.textStyle);
    if (t) {
      look.size = t.size;
      look.weight = t.weight;
      if (t.family) look.family = t.family;
      if (t.letterSpacing !== undefined) look.letterSpacing = t.letterSpacing;
    }
  }
  if (typeof run.fontFamily === "string" && FAMILY.test(run.fontFamily)) look.family = run.fontFamily;
  look.size = positive(run.fontSize) ?? look.size;
  if (typeof run.fontWeight === "string" && /^[1-9]00$/.test(run.fontWeight)) look.weight = run.fontWeight;
  if (typeof run.letterSpacing === "number" && Number.isFinite(run.letterSpacing)) look.letterSpacing = run.letterSpacing;
  for (const k of Object.keys(look) as (keyof RunLook)[]) if (look[k] === undefined) delete look[k];
  return look;
}

/** A block's own alignment, when it has a valid one (props aren't validated in production). */
export function blockAlign(block: Block): "start" | "center" | "end" | undefined {
  const a = (block as { align?: unknown }).align;
  return a === "start" || a === "center" || a === "end" ? a : undefined;
}

/** The number an ordered list counts from: its `start` (a whole number, 0 or more), else 1. */
export function listStart(block: Block): number {
  const s = (block as { start?: unknown }).start;
  return typeof s === "number" && Number.isInteger(s) && s >= 0 ? s : 1;
}
