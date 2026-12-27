import { useEffect, useRef, type ReactNode } from "react";
import type { ViewdatPlatform } from "@viewdat/react";
import { devBuild } from "@viewdat/client/internal";
import { useLatest } from "@viewdat/react/internal";
import type { ThemeFont } from "@viewdat/catalog/runtime";

const hasWindow = () => typeof window !== "undefined";
const query = (q: string) => (hasWindow() && typeof window.matchMedia === "function" ? window.matchMedia(q) : null);

const DARK = "(prefers-color-scheme: dark)";
const REDUCED = "(prefers-reduced-motion: reduce)";

// ── Breakpoint CSS ──

const cssCache = new WeakMap<readonly number[], string>();

/**
 * The class that hides an element in breakpoint i's range. It names the range, not the breakpoint: providers in one page
 * may have other widths, and all their stylesheets apply to all of it.
 */
const hideClass = (widths: readonly number[], i: number) => `viewdat-hide-${i && widths[i]}-${widths[i + 1] ?? "up"}`.replaceAll(".", "_");

/**
 * Hides each `hideClass` while the viewport width is in breakpoint i's range (it starts at its minimum width and ends
 * before the next one's; the first reaches down to 0, the last up). `!important` beats the wrapper's inline `display: contents`.
 */
function breakpointCss(widths: readonly number[]): string {
  let css = cssCache.get(widths);
  if (css === undefined) {
    css = widths
      .map((min, i) => {
        const next = widths[i + 1];
        const conditions = [i > 0 ? `(min-width:${min}px)` : "", next !== undefined ? `(max-width:${next - 0.02}px)` : ""].filter(Boolean);
        const rule = `.${hideClass(widths, i)}{display:none!important}`;
        return conditions.length ? `@media ${conditions.join(" and ")}{${rule}}` : rule;
      })
      .join("");
    cssCache.set(widths, css);
  }
  return css;
}

/**
 * The element that stays mounted: `display: contents` (no box of its own) and one class per breakpoint it is hidden at.
 * CSS decides, so server and client render the same markup, and a hidden element has no box, so nothing in it
 * appears (an IntersectionObserver sees nothing). The stylesheet is a React `<style href precedence>`: emitted
 * once however many nodes use it, in the server output as well as on the client.
 */
function hideByBreakpoint(element: ReactNode, hidden: readonly number[], widths: readonly number[]): ReactNode {
  return (
    <div style={{ display: "contents" }} className={hidden.map((i) => hideClass(widths, i)).join(" ")}>
      <style href={`viewdat-breakpoints-${widths.join("-")}`} precedence="viewdat">
        {breakpointCss(widths)}
      </style>
      {element}
    </div>
  );
}

// ── Regions ──

/** A block that sizes to its content and reports whether it intersects the viewport (IntersectionObserver). */
function Region({ onViewport, children }: { onViewport(inViewport: boolean): void; children?: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const report = useLatest(onViewport);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) report.current(last.isIntersecting);
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return <div ref={ref}>{children}</div>;
}

// ── Fonts ──

/** The files of a theme's fonts, each with the weight and style its key names (`700italic`). */
function fontFiles(fonts: Readonly<Record<string, ThemeFont>>) {
  return Object.values(fonts).flatMap(({ family, files }) =>
    Object.entries(files).flatMap(([key, url]) => {
      const match = /^(\d00)(italic)?$/.exec(key);
      return match ? [{ family, key, url, weight: match[1]!, style: match[2] ?? "normal" }] : [];
    }),
  );
}

const registered = new Set<string>();

function loadFonts(fonts: Readonly<Record<string, ThemeFont>>, report: Parameters<NonNullable<ViewdatPlatform["loadFonts"]>>[1]): void {
  if (typeof document === "undefined") return;
  if (typeof FontFace === "undefined" || !document.fonts) {
    report({ code: "font_unsupported", message: "this browser can't load theme fonts (no FontFace)" });
    return;
  }
  for (const { family, key, url, weight, style } of fontFiles(fonts)) {
    const id = `${family}|${key}|${url}`;
    if (registered.has(id)) continue;
    registered.add(id);
    const face = new FontFace(family, `url(${JSON.stringify(url)})`, { weight, style, display: "swap" });
    face.load().then(
      () => void document.fonts.add(face),
      (e: unknown) => {
        registered.delete(id);
        report({ code: "font_failed", message: `theme font ${JSON.stringify(family)} ${key}: ${(e as Error)?.message ?? String(e)}`, detail: { url } });
      },
    );
  }
}

const cssString = (s: string) => `"${s.replace(/["\\<\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`;

/** `@font-face` rules in server-rendered markup, so the browser loads a theme's fonts with the page. */
function serverFonts(fonts: Readonly<Record<string, ThemeFont>>) {
  if (hasWindow()) return null;
  const text = fontFiles(fonts)
    .map(
      ({ family, url, weight, style }) =>
        `@font-face{font-family:${cssString(family)};src:url(${cssString(url)});font-weight:${weight};font-style:${style};font-display:swap}`,
    )
    .join("");
  return (
    <style href={`viewdat-fonts-${text.replace(/[^A-Za-z0-9]+/g, "-")}`} precedence="viewdat">
      {text}
    </style>
  );
}

/** What `@viewdat/react-dom`'s `ViewdatProvider` adds: device facts, breakpoint CSS, regions, fonts. */
export const webPlatform: ViewdatPlatform = {
  readEnv() {
    if (!hasWindow()) return {};
    const dark = query(DARK);
    const reduced = query(REDUCED);
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      colorScheme: dark ? (dark.matches ? "dark" : "light") : undefined,
      reducedMotion: reduced?.matches,
    };
  },
  watchEnv(set) {
    if (!hasWindow()) return () => {};
    // Resizes are applied once per frame.
    let frame: number | null = null;
    const onResize = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        set({ viewport: { width: window.innerWidth, height: window.innerHeight } });
      });
    };
    window.addEventListener("resize", onResize);
    const dark = query(DARK);
    const reduced = query(REDUCED);
    const onDark = () => set({ colorScheme: dark?.matches ? "dark" : "light" });
    const onReduced = () => set({ reducedMotion: reduced?.matches ?? false });
    dark?.addEventListener("change", onDark);
    reduced?.addEventListener("change", onReduced);
    return () => {
      window.removeEventListener("resize", onResize);
      if (frame !== null) cancelAnimationFrame(frame);
      dark?.removeEventListener("change", onDark);
      reduced?.removeEventListener("change", onReduced);
    };
  },
  hideByBreakpoint,
  Region,
  serverFonts,
  loadFonts,
  checkHydration(doc, setup, report) {
    // Behind `devBuild`, so production bundles don't carry the check.
    if (devBuild) void import("./hydration-check.js").then((m) => m.checkHydration(doc, setup, report));
  },
};
