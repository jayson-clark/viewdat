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

/** The rendered size of each Image's box, per case: each case is the children of a 360px row. */
async function measure(cases: Record<string, { props?: object; children: RNode[] }>): Promise<Record<string, { width: number; height: number }>> {
  let body = "";
  for (const [name, { props, children }] of Object.entries(cases)) {
    const root: RNode = { type: "Stack", id: "r", props: { direction: "row", gap: "md", width: { fixed: 360 }, ...props }, children };
    body += `<section data-name="${name}">${renderDocumentToString({ viewdat: "1.0", path: "/", root }, { registry, theme: stdTheme, breakpoints: stdBreakpoints, as: "region" })}</section>`;
  }
  const script = `const out = {};
for (const s of document.querySelectorAll("section")) {
  const r = s.querySelector("img").parentElement.getBoundingClientRect();
  out[s.dataset.name] = { width: r.width, height: r.height };
}
document.body.textContent = "@@" + JSON.stringify(out) + "@@";`;
  const file = join(dir, "page.html");
  writeFileSync(file, `<!doctype html><html><body style="margin:0;width:400px">${body}<script>${script}</script></body></html>`);
  const { stdout } = await promisify(execFile)(CHROME!, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    ...(process.env.CI ? ["--no-sandbox"] : []),
    `--user-data-dir=${join(dir, "profile")}`,
    "--dump-dom",
    `file://${file}`,
  ]);
  return JSON.parse(stdout.slice(stdout.indexOf("@@") + 2, stdout.lastIndexOf("@@")));
}

const image = (props: object = {}): RNode => ({ type: "Image", id: "img", props: { media: { src: "data:,", width: 3, height: 2, alt: "" }, ...props } });
const text = (words: number, props: object = {}): RNode => ({ type: "Text", id: "t", props: { text: "word ".repeat(words), ...props } });

describe.skipIf(!CHROME)("std layout in a browser", () => {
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
});
