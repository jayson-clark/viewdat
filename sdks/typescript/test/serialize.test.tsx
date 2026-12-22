/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { components, env, literal, navigate, node, refresh, sequence, ops, server, state, type SourceDocument } from "@viewdat/server";
import { Encoder } from "../src/encode.js";
import { canonicalize } from "./helpers.js";
import { jcs } from "../src/jcs.js";
import { themed } from "./http-fixtures.js";
import { shop } from "./shop.js";

const dir = join(import.meta.dirname, "../../../spec/conformance/fixtures/serialize");
/** Fixtures by name: the file's, or `file#index` for each fixture of a file that holds several. */
const fixtures = Object.fromEntries(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      const name = f.replace(/\.json$/, "");
      const data = JSON.parse(readFileSync(join(dir, f), "utf8"));
      return Array.isArray(data) ? data.map((fx, i) => [`${name}#${i}`, fx]) : [[name, data]];
    }),
);

const { Stack, Text, Button, TextField, SearchField, LikeButton, Post, action } = components(shop);

/** Each fixture's structure, built from its description with the builders (JSX where it reads best). */
const builders: Record<string, () => { value: unknown; as: "Node" | "Document" | "Batch" | "Op" | "Action" }> = {
  "env-and-theme#0": () => ({ as: "Node", value: <Stack visible={env("breakpoint", { eq: "md" })} /> }),
  "env-and-theme#1": () => ({ as: "Node", value: <Text text={env("colorScheme")} visible={env("reducedMotion")} /> }),
  "env-and-theme#2": () => ({ as: "Node", value: <Stack visible={env("breakpoint", { eq: "sm", not: true })} /> }),
  "env-and-theme#3": () => ({
    as: "Node",
    value: <Button label="Go" onPress={server("x.go", { args: { bp: env("breakpoint"), landscape: env("orientation", { eq: "landscape" }) } })} />,
  }),
  "env-and-theme#4": () => ({ as: "Document", value: { path: "/x", root: <Text text="x" />, theme: "brand@7" } }),
  "env-and-theme#5": () => ({ as: "Op", value: ops.theme("brand@7") }),
  "env-and-theme#6": () => ({ as: "Op", value: ops.theme(null) }),
  "env-min#0": () => ({ as: "Node", value: <Stack visible={env("breakpoint", { min: "md" })} /> }),
  "env-min#1": () => ({ as: "Node", value: <Stack visible={env("breakpoint", { min: "lg", not: true })} /> }),
  "env-and-theme#7": () => ({ as: "Batch", value: { ops: [ops.theme("seasonal.2026"), ops.meta({ title: "x" })] } }),
  "omit-animate-false": () => ({ as: "Op", value: ops.remove("row-1", { animate: false }) }),
  "omit-concurrency-key-equal-to-event": () => ({ as: "Action", value: server("cart.remove", { concurrencyKey: "cart.remove" }) }),
  "omit-navigate-replace-false": () => ({ as: "Op", value: navigate("/orders", { replace: false }) }),
  "omit-once-false": () => ({ as: "Action", value: server("impression", { once: false }) }),
  "omit-refresh-keep-empty": () => ({ as: "Action", value: refresh({ keep: [] }) }),
  "keep-empty-args": () => ({ as: "Action", value: server("cart.clear", { args: {} }) }),
  "keep-update-visible-true": () => ({ as: "Op", value: ops.update("promo", { visible: true }) }),
  "empty-document": () => ({
    as: "Document",
    value: { path: "/regions/announcement", root: null, state: { seen: false }, channels: ["announcements/site-42"] },
  }),
  "root-op": () => ({ as: "Op", value: ops.root(<Text id="flash" text="Sale" />, { animate: true }) }),
  "root-op-null": () => ({ as: "Op", value: ops.root(null) }),
  "concurrency-key-row": () => ({
    as: "Node",
    value: (
      <Button
        id="remove-B"
        label="Remove"
        onPress={server("cart.remove", { args: { sku: "B" }, send: "none", concurrency: "drop", concurrencyKey: "remove-B" })}
      />
    ),
  }),
  "defaults-omitted": () => ({
    as: "Node",
    value: (
      <Stack visible={true}>
        <Button label="Orders" onPress={navigate("/orders", { presentation: "push", replace: false })} />
        <Button label="Pay" onPress={server("pay.submit", { send: "none", concurrency: "queue" })} />
        <Text text="Pro only" visible={state("plan", { eq: "pro" })} fallback={<Text text="" />} />
      </Stack>
    ),
  }),
  "document-with-state-and-meta": () => ({
    as: "Document",
    value: {
      path: "/cart",
      root: (
        <Stack id="root" gap="md">
          <TextField value={state("promo")} placeholder="Promo code" />
        </Stack>
      ),
      state: { promo: "" },
      meta: { title: "Cart" },
      channels: [],
      options: {},
    } satisfies SourceDocument,
  }),
  "event-response-batch": () => ({
    as: "Batch",
    value: {
      ops: [
        ops.remove("item-A", { ifExists: true }),
        ops.insert("feed", <Post id="p9" />, { slot: "children", at: "end" }),
        ops.insert("feed", [<Text text="New" />], { slot: "header", at: "start" }),
        ops.replace("total", <Text text="$8" />),
        ops.setState({ applying: false }),
        action("toast.show", { text: "Removed" }),
      ],
    },
  }),
  "literal-and-negation": () => ({
    as: "Node",
    value: <Text text={literal({ $state: "not a ref" })} visible={state("hidden", { not: true })} />,
  }),
  "optimistic-like": () => ({
    as: "Node",
    value: (
      <LikeButton
        id="like-42"
        liked={state("liked-42")}
        onPress={server("post.setLike", {
          args: { id: 42 },
          send: ["liked-42"],
          concurrency: "latest",
          optimistic: [ops.setState({ "liked-42": state("liked-42", { not: true }) })],
        })}
      />
    ),
  }),
  "optimistic-remove-row": () => ({
    as: "Node",
    value: (
      <Button
        id="remove-A"
        label="Remove"
        onPress={server("cart.remove", {
          args: { sku: "A" },
          concurrency: "drop",
          concurrencyKey: "remove-A",
          optimistic: [ops.remove("item-A", { animate: true }), ops.update("cart-badge", { props: { count: 1 } })],
        })}
      />
    ),
  }),
  "search-field": () => ({
    as: "Node",
    value: (
      <SearchField
        value={state("q")}
        onChange={server("search", { send: ["q"], debounce: 250, concurrency: "latest" })}
        onSubmit={navigate("/search", { presentation: "sheet" })}
      />
    ),
  }),
  "server-event-button": () => ({
    as: "Node",
    // Function form (no JSX), as Python and Rust SDKs build it.
    value: Button({
      id: "remove-A",
      label: "Remove",
      busy: state("removing-A"),
      onPress: server("cart.remove", { args: { sku: "A" }, pending: "removing-A", concurrency: "drop" }),
    }),
  }),
};

describe("serialize conformance fixtures", () => {
  it("has a builder for every fixture", () => {
    expect(Object.keys(builders).sort()).toEqual(Object.keys(fixtures).sort());
  });

  for (const [name, fixture] of Object.entries(fixtures)) {
    it(`${name}: ${fixture.description}`, () => {
      const { value, as } = builders[name]!();
      expect(as).toBe(fixture.as ?? "Node");
      const out = canonicalize(value as never, as as never);
      expect(jcs(out)).toBe(jcs(fixture.expect));
    });

    it(`${name}: identical through the catalog-checking encoder`, () => {
      const { value, as } = builders[name]!();
      // The literal fixture puts an object in Text.text, which full validation rightly rejects.
      const e = new Encoder({ catalog: name.startsWith("env-") ? themed : shop, mode: "development", validate: name !== "literal-and-negation" });
      const out =
        as === "Op"
          ? e.ops([value as never])[0]
          : as === "Action"
            ? e.action(value as never)
            : as === "Document"
              ? e.document(value as SourceDocument)
              : as === "Batch"
                ? { ops: e.ops((value as { ops: never[] }).ops) }
                : e.node(value as never);
      expect(jcs(out)).toBe(jcs(fixture.expect));
    });
  }
});

describe("jcs", () => {
  it("sorts keys by UTF-16 code units and formats numbers like ES", () => {
    expect(jcs({ b: 1, a: [1e21, 0.1, -0, "é "], "€": 1, "😀": 2, A: null })).toBe('{"A":null,"a":[1e+21,0.1,0,"é "],"b":1,"€":1,"😀":2}');
    expect(jcs({ x: undefined, y: [undefined] })).toBe('{"y":[null]}');
    expect(() => jcs(NaN)).toThrow();
  });
});

describe("builders", () => {
  it("node() builds the same thing as JSX", () => {
    const a = node("Stack", {
      id: "s",
      props: { gap: "md" },
      children: [node("Text", { props: { text: "a" } }), null, false, [node("Text", { props: { text: "b" } })]],
    });
    const b = (
      <Stack id="s" gap="md">
        <Text text="a" />
        {null}
        {false}
        {[<Text text="b" />]}
      </Stack>
    );
    expect(a).toEqual(b);
  });

  it("maps slots, fragments, and event props", () => {
    const { List } = components(shop);
    const n = (
      <List id="l" slots={{ header: <Text text="h" />, empty: [] }} onEndReached={server("feed.more")}>
        {/* biome-ignore lint/complexity/noUselessFragments: the test is about fragments */}
        <>
          <Text text="1" />
          <Text text="2" />
        </>
      </List>
    );
    expect(n).toEqual({
      type: "List",
      id: "l",
      slots: { header: [{ type: "Text", props: { text: "h" } }] },
      on: { endReached: { do: "server", event: "feed.more" } },
      children: [
        { type: "Text", props: { text: "1" } },
        { type: "Text", props: { text: "2" } },
      ],
    });
  });

  it("ops.replace takes the id from the node, or an explicit id", () => {
    expect(ops.replace(<Text id="t" text="x" />)).toEqual({ op: "replace", id: "t", node: { type: "Text", id: "t", props: { text: "x" } } });
    expect(ops.replace({ section: "recs", id: "home-recs" })).toEqual({ op: "replace", id: "home-recs", node: { section: "recs", id: "home-recs" } });
    expect(() => ops.replace(<Text text="x" />)).toThrow(/no id/);
    expect(() => canonicalize({ ops: [server("x")] }, "Batch")).toThrow(/server action/);
  });

  it("canonicalizes op and action defaults", () => {
    const batch = canonicalize(
      {
        ops: [
          ops.move("a", "b", { slot: "children", at: "end", animate: false, ifExists: false }),
          navigate("/x", { replace: false, presentation: "push" }),
          refresh({ keep: [] }),
          ops.update("u", { props: {}, visible: true }),
          sequence(navigate("/y"), action("toast.show", { text: "hi" }, { once: false }), { once: true }),
        ],
      },
      "Batch",
    );
    expect(batch).toEqual({
      ops: [
        { op: "move", id: "a", parent: "b" },
        { op: "run", action: { do: "navigate", to: "/x" } },
        { op: "run", action: { do: "refresh" } },
        { op: "update", id: "u", visible: true },
        {
          op: "run",
          action: {
            do: "sequence",
            actions: [
              { do: "navigate", to: "/y" },
              { do: "toast.show", text: "hi" },
            ],
            once: true,
          },
        },
      ],
    });
  });

  it("sequence takes actions, not an array (the removed list form), and options only as a trailing plain object", () => {
    const a = navigate("/a");
    expect(() => sequence([a, a] as never)).toThrow(TypeError);
    expect(() => sequence(a, [a] as never)).toThrow(/spread/);
    expect(() => sequence([] as never)).toThrow(TypeError);
    expect(sequence(a, { once: true })).toEqual({ do: "sequence", actions: [a], once: true });
    expect(sequence()).toEqual({ do: "sequence", actions: [] });
  });

  it("rejects text children", () => {
    expect(() => node("Stack", { children: ["hello" as never] })).toThrow(/text children/);
  });
});
