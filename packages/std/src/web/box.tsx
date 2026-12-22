import { useMemo, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useBreakpoints } from "@viewdat/react-dom";
import { BASE, levelAt, levelsOf, type FlexParent, type Level, type Props, type Style } from "../layout.js";

// ── Responsive styles ──
// A node with no breakpoint map gets an inline style. One with a map gets a class and a media-query stylesheet
// (a React `<style href precedence>`, emitted once per distinct stylesheet, in server output too), so the first
// paint is right without JavaScript and hydration sees the same markup.

const UNITLESS = new Set(["aspectRatio", "flexGrow", "flexShrink", "fontWeight", "lineHeight", "opacity", "order", "zIndex"]);

/** Characters that could end the declaration. Production doesn't validate props, and some come from stored content. */
const UNSAFE = /[;{}<\\]|\/\*/;

/** An inline style without values that could end their declaration: React writes them into server output as they are. */
export function inline(style: Style): CSSProperties {
  const out: Style = {};
  for (const [k, v] of Object.entries(style)) if (!UNSAFE.test(String(v))) out[k] = v;
  return out as CSSProperties;
}

const declaration = (key: string, value: string | number) => {
  if (UNSAFE.test(String(value))) return "";
  return `${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${typeof value === "number" && value !== 0 && !UNITLESS.has(key) ? `${value}px` : value}`;
};

function stylesheet(styleAt: (level: Level) => Style, levels: number[], order: readonly string[], widths: Readonly<Record<string, number>>): string {
  let prev = styleAt(BASE);
  let css = `&{${Object.entries(prev)
    .map(([k, v]) => declaration(k, v))
    .join(";")}}`;
  for (const level of levels) {
    // A level whose breakpoint has no configured width is never reached.
    const width = widths[order[level - 1]!];
    if (width === undefined) continue;
    const next = styleAt(levelAt(order, level));
    const changes: string[] = [];
    for (const [k, v] of Object.entries(next)) if (prev[k] !== v) changes.push(declaration(k, v));
    for (const k of Object.keys(prev)) if (!(k in next)) changes.push(declaration(k, "unset"));
    if (changes.length) css += `@media(min-width:${width}px){&{${changes.join(";")}}}`;
    prev = next;
  }
  return css;
}

/** FNV-1a, base 36: the same text gives the same class on the server and in the browser. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

interface Box {
  className?: string;
  style: CSSProperties | undefined;
  /** Render next to the element. */
  sheet: ReactNode;
}

/**
 * The layout of a node: `styleAt(level)` for its props, applied inline or as media queries (at the renderer's
 * breakpoint widths, in the catalog's order) when a prop or the parent's direction, gap or alignment is a breakpoint map. Without
 * configured widths, the `base` values apply.
 */
export function useBox(p: Props, parent: FlexParent | null, styleAt: (level: Level) => Style, select?: string): Box {
  const table = useBreakpoints();
  return useMemo(() => {
    const levels = table ? levelsOf(p, parent, table.order) : [];
    // A style for other elements than the node's own (`select`) is always a stylesheet.
    if ((!levels.length || !table) && select === undefined) return { style: inline(styleAt(BASE)), sheet: null };
    const css = stylesheet(styleAt, table ? levels : [], table?.order ?? [], table?.byName ?? {});
    const name = `viewdat-std-${hash(css + (select ?? ""))}`;
    return {
      className: name,
      style: undefined,
      sheet: (
        <style href={`viewdat-std-${name}`} precedence="viewdat">
          {css.replaceAll("&", `.${name}${select ?? ""}`)}
        </style>
      ),
    };
  }, [p, table, parent, styleAt, select]);
}

/** What a container tells its children (one object while it doesn't change, so they don't re-render). */
export const useFlexParent = (direction: FlexParent["direction"], { gap, gapX, gapY, align }: Props): FlexParent =>
  useMemo(() => ({ direction, gap, gapX, gapY, align }), [direction, gap, gapX, gapY, align]);

/** The class of what a Stack draws itself behind its content (a background image, a press target), which isn't a child. */
export const BEHIND_CLASS = "viewdat-std-behind";

export const flexBox: Style = { boxSizing: "border-box" };

/** A real link: plain clicks run the action, and new-tab and new-window gestures are left to the browser. */
export const linkProps = (href: string, press: () => unknown) => ({
  href,
  onClick: (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (press() !== false) e.preventDefault();
  },
});
