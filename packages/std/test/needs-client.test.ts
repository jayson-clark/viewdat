import { describe, expect, it } from "vitest";
import type { Document, Node } from "@viewdat/protocol";
import { needsClient } from "@viewdat/react-dom/server";
import { createStdRegistry } from "@viewdat/std/web";

const registry = createStdRegistry();
const page = (root: Node, extra: Partial<Document> = {}): Document => ({ viewdat: "1.0", path: "/p", root, ...extra });
const stack = (...children: Node[]): Node => ({ type: "Stack", children });

describe("needsClient", () => {
  it("is false for a page of text, images, and links", () => {
    const doc = page(
      stack(
        { type: "Text", props: { text: [{ text: "Read " }, { text: "more", link: { do: "navigate", to: "/more" } }] } },
        { type: "Button", props: { label: "Docs" }, on: { press: { do: "openUrl", url: "https://docs.example.com" } } },
        { type: "Stack", on: { press: { do: "navigate", to: "/item/1" } }, children: [{ type: "Text", props: { text: "Card" } }] },
        { type: "Text", props: { text: "wide only" }, visible: { $env: "breakpoint", in: ["lg"] } as never },
      ),
    );
    expect(needsClient(doc, registry)).toEqual({ needed: false, reasons: [] });
  });

  it("names what needs the client", () => {
    const cases: [Document, RegExp][] = [
      [page(stack({ type: "Button", props: { label: "Buy" }, on: { press: { do: "server", event: "cart.add" } } })), /on\.press is a server action/],
      [page(stack({ type: "TextField", props: { label: "Name", value: { $state: "form.name" } } })), /reads state form\.name/],
      [page(stack({ type: "Text", props: { text: { $env: "colorScheme" } as never } })), /reads \$env\.colorScheme/],
      [page(stack({ type: "Text", props: { text: "x" }, on: { appear: { do: "server", event: "seen" } } })), /on\.appear/],
      [page(stack({ type: "Text", props: { text: [{ text: "x", link: { do: "setState", key: "k", value: 1 } }] } })), /a setState action/],
      [page(stack({ type: "Divider", on: { press: { do: "navigate", to: "/x" } } })), /on\.press is a navigate action/],
      [page(stack(), { channels: ["news"] }), /channels: news/],
      [page(stack(), { options: { refreshOnFocus: true } }), /refreshOnFocus/],
    ];
    for (const [doc, why] of cases) {
      const need = needsClient(doc, registry);
      expect(need.needed).toBe(true);
      expect(need.reasons.join("\n")).toMatch(why);
    }
  });

  it("follows the allowlist: an openUrl the client would refuse is no link", () => {
    const doc = page({ type: "Button", props: { label: "x" }, on: { press: { do: "openUrl", url: "https://other.example" } } });
    expect(needsClient(doc, registry, { allowUrls: ["https://docs.example.com"] }).needed).toBe(true);
  });
});
