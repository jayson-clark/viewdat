/** @jsxImportSource @viewdat/server */
// Compile-time checks of the catalog-typed builders. Vitest doesn't type-check,
// so these run as ordinary tests; `tsc` over this file is what verifies the
// expect-error lines.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { action as catalogAction, component, defineCatalog, token } from "@viewdat/catalog";
import { components, createApp, event, ops, sequence, server, state, type ComponentProps } from "@viewdat/server";

// Components are declared outside defineCatalog: inline `component()` calls
// currently lose their events/slots/children types to `any` (a @viewdat/catalog
// inference issue), which makes those checks lenient.
const Stack = component({ since: 1, props: z.object({ gap: token("space").optional() }), children: true });
const Text = component({ since: 1, props: z.object({ text: z.string(), lines: z.number().optional().meta({ since: 7 }) }) });
const Button = component({ since: 1, props: z.object({ label: z.string() }), events: { press: 1, longPress: 9 } });
const List = component({ since: 1, children: true, slots: { header: 2, empty: 2 }, events: { endReached: 4 } });
const TextField = component({ since: 1, props: z.object({ value: z.string() }), events: { change: 1 } });
const shop = defineCatalog({
  name: "shop",
  version: 9,
  tokens: { space: ["sm", "md"] },
  components: { Stack, Text, Button, List, TextField },
  actions: { "toast.show": catalogAction({ since: 2, params: z.object({ text: z.string(), tone: z.string().optional() }) }) },
});
const ui = components(shop);
const { action } = ui;

describe("typed builders", () => {
  it("accept valid usage and reject invalid usage at compile time", () => {
    const { Stack, Text, Button, List, TextField } = ui;
    const ok = [
      <Stack gap="md">
        <Text text="hi" lines={state("n")} />
        <Button label="Go" onPress={server("go")} onLongPress={server("more")} visible={state("show")} />
        <List slots={{ header: <Text text="h" />, empty: [<Text text="e" />] }} onEndReached={server("more")}>
          {[1, 2].map((i) => (
            <Text key={i} text={`${i}`} />
          ))}
        </List>
        <TextField value={state("q")} onChange={server("search", { send: ["q"] })} />
      </Stack>,
      Button({ label: "fn form", onPress: server("x") }),
    ];
    const bad = [
      // @ts-expect-error: text is required
      <Text />,
      // @ts-expect-error: text must be a string
      <Text text={1} />,
      // @ts-expect-error: Text has no events
      <Text text="x" onPress={server("x")} />,
      // biome-ignore format: @ts-expect-error must stay on the line with the error
      // @ts-expect-error: Button doesn't accept children
      <Button label="x"><Text text="y" /></Button>,
      // @ts-expect-error: List has no "footerz" slot
      <List slots={{ footerz: <Text text="x" /> }} />,
      // @ts-expect-error: unknown prop
      <Text text="x" colour="red" />,
    ];
    // @ts-expect-error: params are typed per app action
    action("toast.show", { txt: "x" });
    action("toast.show", { text: "Saved", tone: "primary" });

    const app = createApp({ catalog: shop, auth: () => ({ id: "u" }) });
    app.view("/p/:slug/:tab", (ctx, { slug, tab }) => ({ root: <Text text={`${slug}/${tab}/${ctx.user.id}`} /> }));
    app.view("/q/:id", {
      render: () => ({ root: <Text text="q" /> }),
      events: {
        "p.go": event({
          args: z.object({ n: z.number() }),
          state: z.object({ draft: z.string() }),
          handler: (ctx, { n }) => {
            const d: string = ctx.state.draft;
            const u: string = ctx.user.id;
            const slug: string = ctx.params.id;
            // @ts-expect-error: args are typed from the schema
            const s: string = n;
            return [ops.setState({ d, u, slug, s })];
          },
        }),
        "p.plain": (ctx, args) => [ops.setState({ v: args.anything ?? ctx.state.draft ?? null })],
      },
    });
    app.event("x.y", { args: z.object({ id: z.string() }), handler: (ctx, { id }) => [ops.setState({ id, u: ctx.user.id })] });

    type BP = ComponentProps<typeof shop, "Button">;
    const p: BP = { label: "x", onPress: server("x") };
    expect(ok).toHaveLength(2);
    expect(bad).toHaveLength(6);
    expect(p.label).toBe("x");
  });
});

describe("app actions", () => {
  it("keeps params and options apart; the catalog reserves `do` and `once` as param names", () => {
    expect(() =>
      defineCatalog({
        name: "o",
        version: 1,
        tokens: {},
        components: { Text },
        actions: { "log.event": catalogAction({ since: 1, params: z.object({ once: z.string() }) }) },
      }),
    ).toThrow(/"once" is reserved/);
  });

  it("takes options after the params", () => {
    const { action } = ui;
    expect(action("toast.show", { text: "x" }, { once: true })).toEqual({ do: "toast.show", text: "x", once: true });
    expect(action("toast.show", { text: "x" })).toEqual({ do: "toast.show", text: "x" });
  });

  it("sequence takes actions, then optional options", () => {
    const a = server("a");
    const b = server("b");
    expect(sequence(a, b)).toEqual({ do: "sequence", actions: [a, b] });
    expect(sequence(a, b, { once: true })).toEqual({ do: "sequence", actions: [a, b], once: true });
  });
});
