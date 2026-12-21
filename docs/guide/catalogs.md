# Catalogs

The catalog is the single source of truth for what a Viewdat UI can contain. From it you get:

- **Client:** typed registries that fail to compile if a platform is missing a component, plus runtime prop validation in development.
- **Server (TS):** typed JSX/builders and a check that the client's catalog version supports each component.
- **Server (other languages):** generated typed builders and the same check.
- **Tools:** editors and docs generate property panels and reference pages from it.
- **CI:** `viewdat compat` blocks breaking changes.

Normative format: [catalog-format.md](../../spec/catalog-format.md).

## Defining a catalog

```ts
// packages/ui-catalog/src/catalog.ts
import { defineCatalog, component, action, token } from "@viewdat/catalog";
import { z } from "zod";

export const catalog = defineCatalog({
  name: "shop",
  version: 1,

  tokens: {
    space: ["none", "xs", "sm", "md", "lg", "xl"],
    tone: ["neutral", "primary", "success", "warning", "danger", "info"],
    textStyle: ["caption", "body", "label", "title", "display"],
    align: ["start", "center", "end", "stretch"],
    transition: ["fade", "slide", "scale"],     // names usable in op `animate` hints
    a11yRole: ["button", "link", "header", "image", "text", "search"],
  },

  components: {
    Stack: component({
      props: z.object({
        direction: z.enum(["vertical", "horizontal"]).optional(),
        gap: token("space").optional(),
        padding: token("space").optional(),
        align: token("align").optional(),
      }),
      children: true,
    }),

    Text: component({
      props: z.object({
        text: z.string(),
        variant: token("textStyle").optional(),
        tone: token("tone").optional(),
        lines: z.number().int().positive().optional(),
      }),
    }),

    Button: component({
      props: z.object({
        label: z.string(),
        tone: token("tone").optional(),
        busy: z.boolean().optional(),
        disabled: z.boolean().optional(),
      }),
      events: ["press", "longPress"],
      a11y: true,                             // adds the standard accessibility props
      meta: { category: "Actions" },
    }),

    TextField: component({
      bindable: ["value"],
      props: z.object({
        value: z.string(),
        label: z.string().optional(),
        placeholder: z.string().optional(),
        secure: z.boolean().optional(),
      }),
      events: ["change", "submit"],
    }),

    List: component({
      props: z.object({ gap: token("space").optional() }),
      children: { types: ["ListItem", "Divider"] },
      slots: ["header", "empty"],
      events: ["endReached"],
    }),
    ListItem: component({ children: true }),
    Divider: component({}),
  },

  actions: {
    "toast.show": action({ params: z.object({ text: z.string(), tone: token("tone").optional() }) }),
    "haptics.impact": action({ params: z.object({ style: z.enum(["light", "medium", "heavy"]) }) }),
  },
});
```

Notes:

- Anything you add in a later version carries a `since` ([below](#versioning-and-compatibility)).
- `catalog.json` holds standard JSON Schema, so generic validators and codegen work on it.
- `bindable` lists the props that can be bound two-way to state.
- Schemas must be JSON-Schema-representable: no transforms, refinements, or functions. `defineCatalog` throws at build time if one isn't.

## Composing catalogs

An app can build its catalog on a shared one, such as an optional standard catalog or a design system package, and add its own components. Composition happens when the catalog is defined, so the wire protocol still carries one flat catalog:

```ts
import { defineCatalog } from "@viewdat/catalog";
import { stdCatalog } from "@acme/design-system";

export const catalog = defineCatalog({
  name: "shop",
  version: 1,
  include: [{ catalog: stdCatalog, adopted: { 1: 1 } }],   // design system version 1 is in shop version 1
  tokens: { tone: ["neutral", "danger"] },
  components: { ProductCard: component({ props: z.object({ sku: z.string() }) }) },
});
```

- **Names.** Included components and actions keep their names. Two sources claiming one name is a definition error. Registries are type-checked for the included components too.
- **Versions.** `adopted` maps versions of the included catalog to the app version that first had them. When shop 5 takes up design system 2, it becomes `{ 1: 1, 2: 5 }`. Items newer than every adopted version are left out. Clients and servers only ever see the app's own version.
- **Tokens.** Groups merge by name. The app's groups are authoritative: a value the included catalog needs that the app's group lacks is an error, and a group only the included catalog has is added.
- **Checking.** `viewdat check ./src/catalog.ts` checks one catalog, includes and all, and exits 1 on a violation.
- **Parts.** Each included catalog is a *part* of the app's, and `catalog.json` keeps its history: `"parts": { "acme-menu": { "5": 12, "7": 14 } }` says shop 12 took in acme-menu 5, and shop 14 took in acme-menu 7. Parts of parts are listed too. The history only grows: `viewdat compat` reports a changed entry.
- **A part included twice.** A vendor's catalog usually includes std as well. Include std yourself, and the app's std supplies those components; at each of your versions it must be no older than the std any vendor part carries, so their server never sends a std component your app lacks. A part that reaches you through two others, and not directly, is an error.

### Parts and other servers

Most apps talk to one server, whatever they include. Parts matter when a server whose catalog is one of your parts answers too, such as a vendor's: it knows its own catalog, not yours, so it is told the part version your app contains. `partVersion(catalog, "acme-menu", 13)` gives it (`5` above; `undefined` when shop 13 doesn't have the part), and so do Python `catalog.part_version("acme-menu", 13)` and Rust `catalog.part_version("acme-menu", Some(13))`. A server composing the vendor's views into its own sends `Viewdat-Catalog: acme-menu@5` on the client's behalf, and `createClient({ catalog, part: "acme-menu" })` makes a client that talks to the vendor's server directly announce the same.

## Implementing a registry per platform

```tsx
// apps/web/viewdat/registry.tsx
import { createRegistry } from "@viewdat/react";
import { catalog } from "./catalog"; // catalog.client.json through catalogFromJson, so the bundle has no zod (client guide: Setup)

export const registry = createRegistry(catalog, {
  Stack: ({ props, children }) => <div className={stack(props)}>{children}</div>,
  Text: ({ props }) => <p className={text(props)}>{props.text}</p>,
  Button: ({ props, events }) => (
    <button className={button(props)} disabled={props.disabled || props.busy} onClick={events.press}>
      {props.busy ? <Spinner /> : props.label}
    </button>
  ),
  TextField: ({ props, bind, events }) => (
    <input value={props.value ?? ""} onChange={(e) => bind.value?.(e.target.value)} onKeyDown={(e) => e.key === "Enter" && events.submit?.()} />
  ),
  List: ({ children, slots }) => (children.length ? <ul>{slots.header}{children}</ul> : slots.empty),
});
// ❌ Type error if any catalog component is missing, or props are misused.
```

React Native has the same shape with native primitives. Component implementations receive:

| Field | Type | Notes |
|---|---|---|
| `props` | Typed, references resolved | A bindable prop can be absent: the state it is bound to may be unset or cleared |
| `bind` | `{ [bindableProp]?: (value) => void }` | Present only for bindable props bound to state by a plain `{ $state }` reference |
| `events` | `{ [event]?: () => void }` | `undefined` if the node has no action for that event, so components can render a non-interactive variant |
| `links` | `{ [event]?: string }` | The URL of an event whose action is a `navigate` to a path or an allowed `openUrl`, so a web component can render a real `<a href={links.press}>` |
| `children` | `ReactNode[]` | |
| `slots` | `{ [slot]: ReactNode[] }` | |
| `node` | `{ id?, type }` | For analytics or test ids. Don't use it for logic. |

A component whose props hold actions of their own, such as links inside rich text, dispatches them with `useViewDispatch()`.

## Tokens and styling

The protocol carries **semantic tokens**, not styles. `tone: "danger"` means red on iOS, a Material error color on Android, and your CSS variable on web. Each platform owns a theme that maps tokens to values:

```ts
export const theme = defineTheme(catalog, {
  space: { none: 0, xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
  tone: { neutral: "#1c1c1e", primary: "#0a84ff", success: "#30d158", warning: "#ff9f0a", danger: "#ff453a" },
  // ...
});
```

Benefits: tiny payloads, native look per platform, dark mode and accessibility (dynamic type, contrast) handled entirely on the client, and the server can't produce off-brand UI.

A theme's values can have dark-mode variants, and the server can override the parts of a theme that the app allows ([server themes](client.md#server-themes)). Components read the result with `useTheme()`.

**Breakpoints.** A `breakpoint` token group lists the app's breakpoints, narrowest first. Each client sets their widths with `createClient({ breakpoints })`, so they aren't part of a theme. You can insert a new breakpoint anywhere later, but the existing ones keep their order. To let a prop vary by breakpoint, wrap its schema in `breakpointMap(schema)`: it then takes a plain value or a map such as `{ "base": "column", "md": "row" }`. Documents can also read the current breakpoint ([environment](client.md#environment)).

**Raw values:** if an app really needs values its tokens don't name, it declares that in its own catalog. For the standard catalog, that is `defineStd({ raw: ["space", "radius", "color", "font"] })` in place of `std`: its props then take a number of px, a hex color (or one per color scheme), and a text's own font, next to tokens ([std](https://github.com/jayson-clark/viewdat/tree/main/packages/std#raw-values)). A visual site builder, whose users are the brand owners, is the case it is for. For your own components, give a prop the schema you want, e.g. `backgroundColor: z.string()`. Either way it is the app's choice, visible in the contract, and not part of the protocol.

## Accessibility

Accessibility is part of the contract, so servers can provide it and every platform honors it:

- `a11y: true` on a component adds the standard optional props `a11yLabel`, `a11yHint`, `a11yRole` (a token from the catalog's `a11yRole` group, e.g. `button`, `header`, `link`, `image`), and `a11yHidden`. Interactive and image components should always enable it.
- Registries map these to each platform's attributes with `a11yProps(props)` from the platform package. On the web, `a11yProps(props, { headingLevel })` sets the level of a `header`.
- Text scaling, contrast, reduced motion, and focus order are client concerns. Themes and components handle them, and the server never sends font sizes.
- Servers localize `a11yLabel` like any other text ([locale headers](../../spec/http.md#2-headers)).
- An app action such as `a11y.announce` (declared in the catalog) lets servers announce changes, e.g. "Item removed," via `run` ops.

## Appear events

Components that can scroll into view should declare an `appear` event (and optionally `disappear`). Each platform package exports `useAppear(ref, events.appear, events.disappear)`, so registries implement it consistently (React Native needs [a little setup](client.md#appear-events-on-react-native) in scroll containers). Servers combine it with `once: true` for lazy loading and impressions ([examples](interactivity.md#lazy-loading-and-impressions-with-appear)).

## Versioning and compatibility

App binaries live for years, so the catalog only grows (rules in [catalog-format §3](../../spec/catalog-format.md#3-compatibility-rules)).

Everything in a catalog has a `since`: the version that added it. It defaults to 1, so only later additions spell it out:

```ts
version: 2,
tokens: { tone: { neutral: 1, danger: 1, info: 2 } },                          // value → since (a plain list: all 1)
components: {
  Carousel: component({ since: 2, children: true }),
  Button: component({
    props: z.object({ label: z.string(), busy: z.boolean().optional().meta({ since: 2 }) }),
    events: { press: 1, longPress: 2 },                                        // slots work the same way
  }),
},
```

**Prefer tokens for anything enum-like that will grow.** A new token value carries its own `since`, so servers can't send it to older apps. Widening a prop's inline `z.enum` is possible but has to be expressed as versioned `anyOf` branches.

**Workflow:**

1. Bump `version`, and add the component or prop with that version as its `since`.
2. Implement it on every platform. The registry types enforce this.
3. CI: `viewdat export src/catalog.ts --out catalog.json`, then `viewdat compat catalog.prev.json catalog.json`. Export the clients' part too: `viewdat export src/catalog.ts --client --out catalog.client.json` ([client guide](client.md#setup)).
4. Ship the app. New builds send `Viewdat-Catalog: shop@2`.
5. Servers use the new thing for clients at version 2 or later, and either branch or provide a `fallback` for older ones:

```tsx
ctx.client.supports("Carousel")
  ? <Carousel items={items} />
  : <List>{items.map(ItemRow)}</List>

// or, per node:
<Carousel items={items} fallback={<List>{items.map(ItemRow)}</List>} />
```

In development, SDKs validate every outgoing document and batch against the **client's** catalog version and throw on anything too new without a fallback. In production they log and strip.

**Retiring things:** mark them `deprecated` to stop new server usage. They stay in the catalog and registries until analytics show no clients below the replacement's `since`. After that, a new major catalog name (e.g. `shop2`) can drop them.
