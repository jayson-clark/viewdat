import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogJson } from "@viewdat/catalog";
import { main } from "@viewdat/cli";
import { generateRust } from "../src/gen/rust.ts";

const root = join(import.meta.dirname, "../../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const example = JSON.parse(read("examples/catalog/catalog.json")) as CatalogJson;

/**
 * Reverses the order of components, token groups, and actions. (The order of
 * props, events, slots, and token values is meaningful and kept.)
 */
function shuffled(c: CatalogJson): CatalogJson {
  const rev = <T>(o: Record<string, T> | undefined) => o && Object.fromEntries(Object.entries(o).reverse());
  return { ...c, components: rev(c.components)!, tokens: rev(c.tokens), actions: rev(c.actions) };
}

const hasRustfmt = (() => {
  try {
    execFileSync("rustfmt", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function rustfmtCheck(code: string) {
  const file = join(mkdtempSync(join(tmpdir(), "viewdat-gen-rust-")), "components.rs");
  writeFileSync(file, code);
  execFileSync("rustfmt", ["--check", "--edition", "2024", file], { encoding: "utf8" });
}

/** Names the generator must handle: keywords, prelude names, collisions, long names, inline enums. */
const tricky: CatalogJson = {
  name: "tricky",
  version: 9,
  minProtocol: "1.0",
  tokens: { text: { a: 1, "b-c": 2, "2xl": 3, self: 1, fadeIn: 1, "fade-in": 4 }, option: { x: 1 }, emptyGroup: {} },
  $defs: {},
  components: {
    Text: {
      since: 1,
      description: 'Line one.\n\nLine "two" with a backslash \\.',
      props: {
        type: "object",
        properties: {
          type: { type: "string" },
          self: { type: "boolean" },
          id: { type: "string" },
          style: { $ref: "#/$defs/tokens.text" },
          kind: { type: "string", enum: ["a", "b"] },
          this: { type: "number" },
          aVeryLongPropertyNameThatGoesOnAndOnForeverAndEver: { type: "integer", "x-viewdat-since": 3 },
          header: { type: "string" },
        },
        required: ["this", "type", "aVeryLongPropertyNameThatGoesOnAndOnForeverAndEver"],
      },
      events: { press: { since: 1 }, someExtremelyLongEventNameThatKeepsGoingAndGoing: { since: 2 } },
      children: { types: ["Text"] },
      slots: { header: { since: 2 } },
    },
    TextStyle: { since: 1, props: { type: "object", properties: {} } },
    Option: { since: 2, props: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } },
  },
  actions: {
    "toast.show": { since: 2, params: { type: "object", properties: { text: { type: "string" }, once: { type: "boolean" } }, required: ["text"] } },
    "text.style": { since: 1 },
  },
};

describe("viewdat gen --lang rust", () => {
  it("keeps a name or value with a line break inside its doc comment", () => {
    const evil = "a\npub fn injected() {}\n";
    const out = generateRust(
      {
        name: "x",
        version: 1,
        minProtocol: "1.0",
        tokens: { space: { [evil]: 1 } },
        components: {
          Box: { since: 1, description: "One\ntwo", props: { type: "object", properties: { [evil]: { type: "string" }, kind: { enum: [evil, "b"] } } } },
        },
      } as never,
      {},
    );
    expect(out).not.toMatch(/^\s*pub fn injected/m);
    expect(out).toContain("/// One\n/// two");
  });

  it("never turns a description into a doctest", () => {
    const description = [
      ...["```", "bare()", "```"],
      ...["```rust,no_run", "rust()", "```"],
      ...["~~~ignore", "tilde()", "~~~"],
      ...["```jsx title", "<Card />", "```"],
      ...["> ```", "-     indented()", "1. ~~~", "- [ ] ```", "<!--"],
      ...["````", "```", "still inside", "````"],
      ...["```", "never closed"],
    ].join("\n");
    const out = generateRust({ name: "x", version: 1, minProtocol: "1.0", tokens: {}, components: { Box: { since: 1, description } } } as never, {});
    const docs = out.split("\n").filter((l) => l.startsWith("///"));
    const written = docs.slice(docs.indexOf("/// ```text"), docs.indexOf("/// Component `Box`, since catalog version 1."));
    expect(written.map((l) => l.slice(4))).toEqual([
      ...["```text", "bare()", "```"],
      ...["```text", "rust()", "```"],
      ...["~~~text", "tilde()", "~~~"],
      ...["```jsx", "<Card />", "```"],
      ...["> \\```", "- indented()", "1. \\~~~", "- [ ] \\```", "\\<!--"],
      ...["````text", "```", "still inside", "````"],
      ...["```text", "never closed", "```"],
      "",
    ]);
  });

  it("keeps a catalog's name from starting a code block, or leaving the module's doc comment", () => {
    const catalog = { name: "x\npub fn injected() {}", version: 1, minProtocol: "1.0", tokens: { space: { "```": 1 } }, components: {} };
    const out = generateRust(catalog as never, {});
    expect(out).not.toMatch(/^pub fn injected/m);
    expect(out).not.toMatch(/\/\/\/ ````/);
  });

  it("generates the committed example components (stable output)", () => {
    expect(generateRust(example, {})).toBe(read("examples/server-rust/src/components.rs"));
  });

  it("generates the Rust SDK's test components from the shop test catalog", () => {
    const shop = JSON.parse(read("sdks/rust/tests/fixtures/shop.catalog.json")) as CatalogJson;
    expect(generateRust(shop, {})).toBe(read("sdks/rust/tests/support/shop.rs"));
  });

  it("is deterministic and independent of the order of components, tokens, and actions", () => {
    const a = generateRust(example, {});
    expect(generateRust(example, {})).toBe(a);
    expect(generateRust(shuffled(example), {})).toBe(a);
  });

  it("generates typed builders, token enums, inline enums, and app actions", () => {
    // A frozen catalog (the example app's before it composed @viewdat/std), so the assertions don't move with the example.
    const code = generateRust(JSON.parse(read("packages/cli/test/fixtures/shop-v3.catalog.json")) as CatalogJson, {});
    for (const line of [
      "pub struct Text(viewdat::Element);",
      "    pub fn new(text: impl Into<viewdat::Prop<String>>) -> Self {",
      "    pub fn variant(mut self, value: impl Into<viewdat::Prop<TextStyle>>) -> Self {",
      "    pub const SINCE: u32 = 3;",
      "pub enum Space {",
      '            Self::Md => "md",',
      "pub enum StackDirection {",
      "    pub fn on_end_reached(mut self, action: impl Into<viewdat::Action>) -> Self {",
      "    pub fn header(mut self, node: impl Into<viewdat::Node>) -> Self {",
      "    pub fn children<N: Into<viewdat::Node>>(mut self, nodes: impl IntoIterator<Item = N>) -> Self {",
      "pub struct ToastShow(viewdat::AppAction);",
      "impl Default for Stack {",
      "impl From<Badge> for viewdat::Node {",
    ]) {
      expect(code).toContain(line);
    }
    // Text accepts no children, so it has no child adders.
    const text = code.slice(code.indexOf("pub struct Text("), code.indexOf("impl From<Text> for viewdat::Element"));
    expect(text).not.toContain("pub fn child(");
  });

  it("types breakpoint maps", () => {
    const code = generateRust(example, {});
    expect(code).toContain("pub fn gap(mut self, value: impl Into<viewdat::Prop<viewdat::Responsive<Space, Breakpoint>>>) -> Self {");
    expect(code).toContain("pub fn direction(mut self, value: impl Into<viewdat::Prop<viewdat::Responsive<StackDirection, Breakpoint>>>) -> Self {");
  });

  it("escapes keywords and resolves name collisions", () => {
    const code = generateRust(tricky, {});
    expect(code).toContain("pub enum TextToken {"); // the component keeps `Text`
    expect(code).toContain("pub enum OptionToken {"); // `Option` is reserved
    expect(code).toContain("pub struct OptionComponent(viewdat::Element);");
    expect(code).toContain("pub struct TextStyleAction(viewdat::AppAction);"); // `TextStyle` is a component
    expect(code).toContain("pub enum TextKind {");
    expect(code).toContain("r#type: impl Into<viewdat::Prop<String>>,");
    expect(code).toContain("this_arg: impl Into<viewdat::Prop<f64>>");
    expect(code).toContain("    pub fn self_(mut self");
    expect(code).toContain("    pub fn id_prop(mut self");
    expect(code).toContain("    pub fn header_slot(mut self"); // the prop `header` came first
    expect(code).toContain("    pub fn once_param(mut self");
    expect(code).toContain("    V2xl,");
    expect(code).toContain("    Self2,"); // `Self` can't be a variant name
    expect(code).toContain("    FadeIn2,");
    expect(code).toContain("pub enum EmptyGroup {}");
  });

  it("gives two required props that map to one Rust name arguments of their own", () => {
    const props = { type: "object", properties: { storeId: { type: "string" }, store_id: { type: "string" }, this: { type: "string" } } };
    const out = generateRust(
      {
        name: "c",
        version: 1,
        components: { Shop: { since: 1, props: { ...props, required: ["storeId", "store_id", "this"] } } },
        tokens: {},
      } as unknown as CatalogJson,
      {},
    );
    const args = [...out.matchAll(/(\w+): impl Into<viewdat::Prop<String>>/g)].map((m) => m[1]);
    expect(args).toEqual(["store_id", "store_id_arg", "this_arg"]);
    expect(out).toContain('this.0.set_prop("store_id", store_id_arg.into().into_value());');
  });

  it("aliases another SDK path to `viewdat`", () => {
    const code = generateRust(tricky, { sdk: "crate::sdk" });
    expect(code).toContain("\nuse crate::sdk as viewdat;\n");
    expect(code.replace("\nuse crate::sdk as viewdat;\n", "")).toBe(generateRust(tricky, {}).replace(/\n(?=\n\/\/ ── Tokens)/, "\n"));
  });

  it.skipIf(!hasRustfmt)("is left alone by rustfmt", () => {
    rustfmtCheck(generateRust(example, {}));
    rustfmtCheck(generateRust(tricky, {}));
    rustfmtCheck(generateRust(tricky, { sdk: "crate::a::rather::long::path::to_the_sdk" }));
  });

  it("runs from the CLI", async () => {
    let out = "";
    const code = await main(["gen", join(root, "examples/catalog/catalog.json"), "--lang", "rust"], {
      out: (s) => void (out += s),
      err: () => {},
    });
    expect(code).toBe(0);
    expect(out).toBe(read("examples/server-rust/src/components.rs"));
  });
});
