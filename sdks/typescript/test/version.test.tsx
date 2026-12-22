/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { components, ops, sequence, server, state, type Logger } from "@viewdat/server";
import { Encoder } from "../src/encode.js";
import { shop } from "./shop.js";

const { Stack, Text, Button, List, Carousel, Badge, action } = components(shop);

function encoder(version: number, mode: "development" | "production" = "production") {
  const lines: string[] = [];
  const logger: Logger = { warn: (m) => lines.push(m), error: (m) => lines.push(m) };
  return { e: new Encoder({ catalog: shop, version, mode, logger }), lines };
}

describe("catalog-version checks (catalog-format §3)", () => {
  const tree = () => (
    <Stack id="root" gap="md">
      <Carousel id="new">
        <Text text="inside" />
      </Carousel>
      <Carousel id="new-fb" fallback={<Text text="Update the app" lines={2} />}>
        <Text text="inside" />
      </Carousel>
      <Text id="t" text="hi" lines={2} tone="info" />
      <Button id="b" label="Go" busy={state("busy")} onPress={server("go")} onLongPress={server("more")} />
      <List id="l" slots={{ header: <Text text="h" />, footer: <Text text="f" /> }} />
      <Button
        id="h"
        label="Like"
        onPress={sequence(action("haptics.impact", { style: "light" }), action("toast.show", { text: "Liked", tone: "info" }), server("like"))}
      />
      <Button id="h2" label="Buzz" onPress={action("haptics.impact", { style: "heavy" })} />
    </Stack>
  );

  it("passes everything through at the server's version", () => {
    const { e, lines } = encoder(15);
    const doc = e.document({ path: "/", root: tree() });
    expect(JSON.stringify(doc)).toContain('"Carousel"');
    expect(lines).toEqual([]);
  });

  it("strips what is too new in production, in one pass, and logs once", () => {
    const { e, lines } = encoder(5);
    const doc = e.document({ path: "/", root: tree() });
    expect(doc.root).toEqual({
      type: "Stack",
      id: "root",
      props: { gap: "md" },
      children: [
        // Carousel without a fallback is removed; with one it stays (unchecked) and its fallback is checked.
        {
          type: "Carousel",
          id: "new-fb",
          children: [{ type: "Text", props: { text: "inside" } }],
          fallback: { type: "Text", props: { text: "Update the app" } },
        },
        { type: "Text", id: "t", props: { text: "hi" } },
        { type: "Button", id: "b", props: { label: "Go" }, on: { press: { do: "server", event: "go" } } },
        { type: "List", id: "l", slots: { header: [{ type: "Text", props: { text: "h" } }] } },
        {
          type: "Button",
          id: "h",
          props: { label: "Like" },
          on: {
            press: {
              do: "sequence",
              actions: [
                { do: "toast.show", text: "Liked" },
                { do: "server", event: "like" },
              ],
            },
          },
        },
        { type: "Button", id: "h2", props: { label: "Buzz" } },
      ],
    });
    expect(lines).toHaveLength(1);
    const log = lines[0]!;
    for (const what of [
      "component Carousel needs shop@15",
      "prop Text.lines needs shop@7",
      "token tone.info needs shop@12",
      "prop Button.busy needs shop@6",
      "event Button.longPress needs shop@9",
      "slot List.footer needs shop@13",
      "app action haptics.impact needs shop@14",
    ]) {
      expect(log).toContain(what);
    }
    expect(log).toContain("(client has shop@5)");
    expect(log).toMatch(/and has no valid fallback at root\.children\[0\]/);
  });

  it("throws in development with a descriptive error", () => {
    const { e } = encoder(5, "development");
    expect(() => e.document({ path: "/", root: tree() })).toThrow(
      /component Carousel needs shop@15 and has no valid fallback \(client has shop@5\) at root\.children\[0\]/,
    );
    const e2 = encoder(13, "development").e;
    expect(() => e2.node(<Button label="x" onPress={action("haptics.impact", { style: "light" })} />)).toThrow(/haptics\.impact needs shop@14/);
    expect(() => e2.node(<Text text="x" tone={"purple" as never} />)).toThrow(/"purple" is not a tone token/);
  });

  it("removes a node whose fallback is itself invalid, and keeps nested valid fallbacks", () => {
    const { e } = encoder(5);
    expect(e.node(<Carousel fallback={<Carousel />} />)).toBeNull();
    expect(e.node(<Carousel fallback={<Carousel fallback={<Text text="x" />} />} />)).toEqual({
      type: "Carousel",
      fallback: { type: "Carousel", fallback: { type: "Text", props: { text: "x" } } },
    });
  });

  it("checks ops: dropped nodes drop their op, run ops, update handlers, and transitions", () => {
    const { e, lines } = encoder(13);
    const out = e.ops([
      ops.replace(<Carousel id="c" />),
      ops.insert("feed", [<Carousel />, <Text text="ok" />], { animate: "scale" }),
      ops.insert("feed", <Carousel />),
      action("haptics.impact", { style: "light" }),
      ops.update("b", { props: { label: "x" }, on: { press: action("haptics.impact", { style: "light" }), longPress: null } }),
      ops.remove("x", { animate: "fade" }),
    ]);
    expect(out).toEqual([
      { op: "insert", parent: "feed", nodes: [{ type: "Text", props: { text: "ok" } }], animate: true },
      { op: "update", id: "b", props: { label: "x" }, on: { longPress: null } },
      { op: "remove", id: "x", animate: "fade" },
    ]);
    expect(lines).toHaveLength(1);
  });

  it("validates props with Zod in development", () => {
    const { e } = encoder(15, "development");
    expect(() => e.node(<Badge count={1.5} />)).toThrow(/Badge\.count/);
    expect(() => e.node({ type: "Text", props: {} })).toThrow(/Text\.text is required/);
    expect(() => e.node({ type: "Text", props: { text: "x" }, children: [{ type: "Text", props: { text: "y" } }] })).toThrow(/does not accept children/);
    expect(() => e.node({ type: "Text", props: { text: "x", colour: "red" } })).toThrow(/unknown prop Text\.colour/);
    expect(() =>
      e.node(
        <Stack>
          <Text id="a" text="1" />
          <Text id="a" text="2" />
        </Stack>,
      ),
    ).toThrow(/duplicate id "a"/);
    expect(() => e.node(<Button label="x" onPress={action("toast.show", { text: 3 as never })} />)).toThrow(/toast\.show\.text/);
    // References are the client's to resolve: they are not validated.
    expect(e.node(<Badge count={state("n")} />)).toEqual({ type: "Badge", props: { count: { $state: "n" } } });
  });

  it("refuses unexpanded section references and server actions in run", () => {
    const { e } = encoder(15);
    expect(() => e.node({ section: "x" })).toThrow(/unexpanded section reference "x"/);
    expect(() => e.ops([{ op: "run", action: { do: "server", event: "x" } }])).toThrow(/run can't dispatch a server action/);
    expect(() => e.ops([{ op: "run", action: { do: "sequence", actions: [{ do: "back" }, { do: "server", event: "x" }] } }])).toThrow(
      /run can't dispatch a server action/,
    );
  });

  it("answers 426 when the document root itself is too new", () => {
    const { e } = encoder(5);
    expect(() => e.document({ path: "/", root: <Carousel /> })).toThrow(expect.objectContaining({ status: 426, code: "upgrade_required" }));
  });
});
