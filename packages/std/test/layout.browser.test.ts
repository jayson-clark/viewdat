// Layout that only a real browser can check: server-rendered std output, measured in headless Chrome. Skipped when no
// Chrome is found (`CHROME_PATH` overrides the default macOS and Linux paths).
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import type { Node as RNode } from "@viewdat/protocol";
import { renderDocumentToString } from "@viewdat/react-dom/server";
import { stdBreakpoints, stdTheme } from "@viewdat/std/client";
import { createStdRegistry } from "@viewdat/std/web";

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(
  (p) => p && existsSync(p),
);

const registry = createStdRegistry({ icons: {} });
const dir = mkdtempSync(join(tmpdir(), "viewdat-layout-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `script` (which leaves its result in `out`) on a page of `body`, `width` px wide, in headless Chrome (with `flags`). */
async function inChrome<T>(body: string, script: string, width = 400, flags: string[] = []): Promise<T> {
  const file = join(dir, "page.html");
  writeFileSync(
    file,
    `<!doctype html><html><body style="margin:0">${body}<script>const out = {};${script}
document.body.textContent = "@@" + JSON.stringify(out) + "@@";</script></body></html>`,
  );
  const { stdout } = await promisify(execFile)(CHROME!, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    ...(process.env.CI ? ["--no-sandbox"] : []),
    `--user-data-dir=${join(dir, "profile")}`,
    `--window-size=${width},800`,
    ...flags,
    "--dump-dom",
    `file://${file}`,
  ]);
  return JSON.parse(stdout.slice(stdout.indexOf("@@") + 2, stdout.lastIndexOf("@@")));
}

const html = (root: RNode) =>
  renderDocumentToString({ viewdat: "1.0", path: "/", root }, { registry, theme: stdTheme, breakpoints: stdBreakpoints, as: "region" });

/** The rendered size of each Image's box, per case: each case is the children of a 360px row. */
async function measure(cases: Record<string, { props?: object; children: RNode[] }>): Promise<Record<string, { width: number; height: number }>> {
  let body = "";
  for (const [name, { props, children }] of Object.entries(cases)) {
    const root: RNode = { type: "Stack", id: "r", props: { direction: "row", gap: "md", width: { fixed: 360 }, ...props }, children };
    body += `<section data-name="${name}">${html(root)}</section>`;
  }
  return inChrome(
    `<div style="width:400px">${body}</div>`,
    `for (const s of document.querySelectorAll("section")) {
  const r = s.querySelector("img").parentElement.getBoundingClientRect();
  out[s.dataset.name] = { width: r.width, height: r.height };
}`,
  );
}

const image = (props: object = {}): RNode => ({ type: "Image", id: "img", props: { media: { src: "data:,", width: 3, height: 2, alt: "" }, ...props } });
const text = (words: number, props: object = {}): RNode => ({ type: "Text", id: "t", props: { text: "word ".repeat(words), ...props } });

describe.skipIf(!CHROME)("std server output in a browser", () => {
  it("an Image in a row keeps its aspect ratio beside taller content, whatever its width and with or without wrap", async () => {
    const both = (name: string, children: RNode[], props: object = {}) => ({
      [name]: { props, children },
      [`${name} (wrap)`]: { props: { ...props, wrap: true }, children },
    });
    const sizes = await measure({
      ...both("fill beside a short caption", [image(), text(1)]),
      ...both("fill beside fill text", [image(), text(60, { width: "fill" })]),
      ...both("fixed beside a paragraph", [image({ width: { fixed: 120 } }), text(60)]),
      ...both("fraction beside a paragraph", [image({ width: { fraction: 0.4 } }), text(60, { width: "fill" })]),
      ...both("aspect beside a paragraph, centered", [image({ width: { fixed: 100 }, aspect: 1 }), text(60)], { align: "center" }),
      "fill, the paragraph on the next line (wrap)": { props: { wrap: true }, children: [image(), text(60)] },
    });
    for (const [name, { width, height }] of Object.entries(sizes)) {
      const ratio = name.includes("aspect") ? 1 : 1.5;
      expect(width, name).toBeGreaterThan(50);
      expect(Math.abs(height - width / ratio), name).toBeLessThan(0.5);
    }
  }, 30_000);

  /** The boxes of a layered Stack (`data-name` on each part) at a window width. */
  const layout = (direction: unknown, width: number) => {
    const root: RNode = {
      type: "Stack",
      id: "r",
      props: { direction: direction as never, width: { fixed: 360 }, a11yLabel: "stack" },
      children: [
        image({ a11yLabel: "image" }),
        { type: "Stack", id: "over", props: { justify: "end", padding: "md", a11yLabel: "over" }, children: [text(1, { a11yLabel: "caption" })] },
      ],
    };
    return inChrome<Record<string, { top: number; bottom: number; height: number }>>(
      html(root),
      `for (const el of document.querySelectorAll("[aria-label]")) {
  const r = (el.tagName === "IMG" ? el.parentElement : el).getBoundingClientRect();
  out[el.getAttribute("aria-label")] = { top: r.top, bottom: r.bottom, height: r.height };
}`,
      width,
    );
  };

  it("layers: the first child sets the size, and a later one covers it, its content placed by its own justify", async () => {
    const box = await layout("layers", 400);
    expect(box.stack!.height).toBeCloseTo(240, 0);
    expect(box.over!.top).toBeCloseTo(box.image!.top, 0);
    expect(box.over!.bottom).toBeCloseTo(box.image!.bottom, 0);
    expect(box.image!.bottom - box.caption!.bottom).toBeCloseTo(16, 0);
  }, 30_000);

  it("layers per breakpoint: a column on a narrow screen, layers from md up", async () => {
    const direction = { base: "column", md: "layers" };
    const narrow = await layout(direction, 400);
    expect(narrow.over!.top).toBeCloseTo(narrow.image!.bottom, 0);
    expect(narrow.stack!.height).toBeGreaterThan(240);
    const wide = await layout(direction, 1000);
    expect(wide.stack!.height).toBeCloseTo(240, 0);
    expect(wide.over!.top).toBeCloseTo(wide.image!.top, 0);
  }, 30_000);

  it("an autoplaying Video is muted as parsed (what hydration compares), and users who reduce motion see its poster instead", async () => {
    const root: RNode = {
      type: "Video",
      id: "v",
      props: {
        video: { sources: [{ src: "data:,", type: "video/mp4" }], width: 16, height: 9, alt: "", poster: { src: "data:,", width: 16, height: 9, alt: "" } },
        autoplay: true,
        controls: false,
      },
    };
    const script = `const v = document.querySelector("video");
out.muted = v.muted;
out.video = getComputedStyle(v).visibility;
out.still = getComputedStyle(v.nextElementSibling).display;`;
    expect(await inChrome(html(root), script)).toEqual({ muted: true, video: "visible", still: "none" });
    expect(await inChrome(html(root), script, 400, ["--force-prefers-reduced-motion"])).toEqual({ muted: true, video: "hidden", still: "block" });
  }, 30_000);

  it("a busy Button's spinner turns and a Switch's knob slides, but for users who reduce motion one fades and the other jumps", async () => {
    const root: RNode = {
      type: "Stack",
      id: "r",
      children: [
        { type: "Button", id: "b", props: { label: "Save", busy: true } },
        { type: "Switch", id: "s", props: { label: "On", checked: true } },
      ],
    };
    const script = `const [spin] = document.querySelector("button svg").getAnimations();
out.spinner = Object.keys(Object.assign({}, ...spin.effect.getKeyframes())).filter((k) => k === "transform" || k === "opacity");
out.knob = getComputedStyle(document.querySelector("[role=switch] > span")).transitionDuration;`;
    expect(await inChrome(html(root), script)).toEqual({ spinner: ["transform"], knob: "0.12s" });
    expect(await inChrome(html(root), script, 400, ["--force-prefers-reduced-motion"])).toEqual({ spinner: ["opacity"], knob: "0s" });
  }, 30_000);
});
