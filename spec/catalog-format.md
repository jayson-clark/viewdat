# Viewdat Protocol: Catalog Format

**Status:** Stable (changes follow the minor-version rules in [protocol §8](protocol.md#8-versioning))

A **catalog** is the contract between an app's clients and its servers. It declares which components and app actions exist, what their props and parameters look like, which design tokens are valid, and *since which catalog version* each exists.

Catalogs are usually written in TypeScript ([guide](../docs/guide/catalogs.md)) and exported to `catalog.json`. Servers in any language consume `catalog.json` for codegen and validation. Machine-readable schema: [`schema/catalog.schema.json`](schema/catalog.schema.json).

## 1. Shape

```jsonc
{
  "name": "shop",
  "version": 14,                    // integer; bump on every addition
  "minProtocol": "1.0",              // minimum protocol version the catalog requires
  "tokens": {                       // token value → catalog version that added it
    "space": { "none": 1, "xs": 1, "sm": 1, "md": 1, "lg": 1, "xl": 1 },
    "tone": { "neutral": 1, "primary": 1, "success": 1, "warning": 1, "danger": 1, "info": 12 },
    "textStyle": { "caption": 1, "body": 1, "label": 1, "title": 1, "display": 1 },
    "breakpoint": { "sm": 1, "md": 1, "lg": 1, "xl": 9 }
  },
  "breakpoints": ["sm", "md", "lg", "xl"],   // the breakpoint group's values, narrowest first
  "$defs": {                        // generated from `tokens`; plain JSON Schema for validators
    "tokens.space": { "enum": ["none", "xs", "sm", "md", "lg", "xl"] },
    "tokens.tone": { "enum": ["neutral", "primary", "success", "warning", "danger", "info"] },
    "tokens.textStyle": { "enum": ["caption", "body", "label", "title", "display"] },
    "tokens.breakpoint": { "enum": ["sm", "md", "lg", "xl"] }
  },
  "components": {
    "Button": {
      "since": 1,
      "description": "Primary call to action.",
      "props": {                    // JSON Schema (2020-12) for the props object
        "type": "object",
        "properties": {
          "label": { "type": "string" },
          "tone": { "$ref": "#/$defs/tokens.tone" },
          "busy": { "type": "boolean", "x-viewdat-since": 6 },
          "icon": { "type": "string" }
        },
        "required": ["label"],
        "additionalProperties": false
      },
      "bindable": [],
      "events": { "press": { "since": 1 }, "longPress": { "since": 9 } },
      "children": false,
      "slots": {},
      "meta": { "category": "Actions", "icon": "rectangle" }
    },
    "List": {
      "since": 1,
      "props": { "type": "object", "properties": { "gap": { "$ref": "#/$defs/tokens.space" } } },
      "events": { "endReached": { "since": 4 } },
      "children": { "types": ["ListItem", "Divider"] },
      "slots": { "header": { "since": 2 }, "empty": { "since": 2 } }
    },
    "ListItem": { "since": 1, "props": { "type": "object" }, "children": true },
    "Divider": { "since": 1, "props": { "type": "object" } }
  },
  "actions": {
    "toast.show": {
      "since": 2,
      "params": {
        "type": "object",
        "properties": { "text": { "type": "string" }, "tone": { "$ref": "#/$defs/tokens.tone" } },
        "required": ["text"]
      }
    }
  }
}
```

## 2. Fields

### Catalog

| Field | Notes |
|---|---|
| `name` | A lowercase letter, then lowercase letters, digits, and `-` (`^[a-z][a-z0-9-]*$`). Sent by clients in `Viewdat-Catalog: {name}@{version}`. |
| `version` | Positive integer. MUST increase whenever anything is added. |
| `minProtocol` | The **minimum** protocol version the catalog requires (`major.minor`). A catalog that uses a feature added in a later minor version states that version here, and merging catalogs takes the highest. Any other catalog says `1.0`. It is not the version a server answers with ([protocol §8](protocol.md#8-versioning)). |
| `tokens` | Map of token group name to `{ value: since }`: each allowed string value and the catalog version that added it. Group names are identifiers (`^[A-Za-z][A-Za-z0-9]*$`). The group named `transition`, if present, lists the transition names that ops' `animate` may use ([protocol §6.1.1](protocol.md#611-animation-hints)), versioned like any token. Without it, any string is passed through. The group named `breakpoint`, if present, lists the width classes that `$env` references on `breakpoint` may name ([protocol §4.4](protocol.md#44-environment-reference)). Server themes ([protocol §15](protocol.md#15-themes)) set values of token groups, and only of groups and values the catalog declares. |
| `breakpoints` | The values of the `breakpoint` token group in order, narrowest first: each value exactly once. REQUIRED when the catalog has a `breakpoint` group, and absent otherwise. `$env` references compare positions in it ([protocol §4.4](protocol.md#44-environment-reference)), and a client's breakpoint widths MUST increase in this order. A new breakpoint may be inserted anywhere, but the ones already listed keep their relative order. |
| `$defs` | Generated from `tokens` by `viewdat export`: one `"tokens.<group>": { "enum": [...] }` per group, listing every value. Prop and param schemas reference token groups as `{ "$ref": "#/$defs/tokens.<group>" }`. It MUST agree with `tokens`, and `viewdat check` verifies that. |
| `components` | Map of component name (`PascalCase`: `^[A-Z][A-Za-z0-9]*$`) to component definition. |
| `actions` | Map of app action name (`namespace.name`: `^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$`) to action definition. Names without a `.` are reserved for built-ins. |
| `parts` | The catalogs included in this one ([§4](#4-multiple-catalogs)): part name → `{ "partVersion": catalogVersion }`, the version of this catalog that adopted each part version. Absent when nothing is included. |

A client needs neither the schemas nor `$defs`, so tools MAY write a reduced file for its bundle, marked `"client": true`. It isn't a catalog.json: servers and tools MUST refuse it.

### Component

| Field | Notes |
|---|---|
| `since` | Catalog version that introduced it. |
| `deprecated` | Optional `{ "since": N, "use": "OtherComponent" }`. `use` MUST name a component of the catalog (for an action, an action). Servers get warnings, and clients keep rendering it. |
| `description` | Optional docs, surfaced in codegen and editors. |
| `props` | JSON Schema for the resolved props object. `x-viewdat-since` on a property marks when it was added. `x-viewdat-breakpoints: true` on a property marks a **breakpoint map** prop (below). |
| `bindable` | Prop names that accept a two-way state binding ([protocol §5.1](protocol.md#51-bindable-props)). |
| `events` | Map of event name to `{ since }`. These are the keys allowed in a node's `on`. |
| `children` | `false` (none), `true` (any), or `{ "types": [...] }` (restricted to these components of the catalog). |
| `slots` | Map of slot name to `{ since, types? }`. |
| `meta` | Free-form, for tools like editors and docs. Ignored by runtimes. |

### App action

| Field | Notes |
|---|---|
| `since` | Catalog version that introduced it. |
| `params` | JSON Schema for the action's parameters (all fields except `do`). |
| `description`, `deprecated`, `meta` | As for components. |

### Breakpoint maps

A prop marked `x-viewdat-breakpoints: true` takes either a plain value or a **breakpoint map**: an object with a required `base` and an optional key per value of the `breakpoint` group, each holding a plain value. A level applies from its breakpoint up until a wider level sets another value, and `base` applies below every breakpoint. Responsive layout stays the component's concern ([why](../docs/guide/design.md#env-references-instead-of-responsive-values)): the map is an ordinary prop value that the component resolves (and, on the web, can turn into media queries). The exported schema is:

```jsonc
"gap": {
  "x-viewdat-breakpoints": true,
  "anyOf": [
    { "$ref": "#/$defs/tokens.space" },                       // the plain value
    {
      "type": "object",
      "properties": { "base": { "$ref": "#/$defs/tokens.space" } },
      "required": ["base"],
      "propertyNames": { "anyOf": [ { "const": "base" }, { "$ref": "#/$defs/tokens.breakpoint" } ] },
      "additionalProperties": { "$ref": "#/$defs/tokens.space" }
    }
  ]
}
```

A catalog with a breakpoint map prop MUST declare a `breakpoint` group. The mark is allowed on component props only, not on app action params. Tools find these props by the mark (per-breakpoint editing, validation of map keys), and the catalog check treats each key as a token value of the `breakpoint` group (§3).

### Standard JSON Schema

The catalog document is a valid JSON Schema 2020-12 **resource**: every `$ref` in a prop or param schema points into the catalog's own `$defs`. Off-the-shelf validators and codegen tools work without Viewdat-specific resolution. Load `catalog.json` as a schema resource, then validate a component's props against the JSON pointer `#/components/<Name>/props`.

Values are allowed by the schema if they exist in *any* catalog version, so plain schema validation checks shape only. Version checks (`since`) are a separate step done by SDKs (§3).

## 3. Compatibility rules

Old app binaries live for years, so a catalog only ever grows.

**Allowed in a new version:**
- Adding a component, app action, event, slot, or token value, each with a `since` above the previous version.
- Adding an **optional** prop or parameter, marked with `x-viewdat-since`.
- Widening any other type (e.g. allowing an extra value in a prop's own `enum`), by rewriting it as an `anyOf` of branches with `x-viewdat-since` on the new branch. That's verbose, so props that will gain values over time should be token-typed.
- Deprecating anything.

**Not allowed (requires a new component or action name):**
- Removing or renaming anything, including a token value and the catalog itself.
- Lowering a `since`: servers would send the item to apps that don't have it.
- Adding a required prop or parameter to something that exists.
- Accepting children where none were accepted (add a slot), accepting fewer types of them, or changing whether an existing prop is bindable. None of these has a `since`, so servers couldn't tell which apps know about the change.
- Reordering the breakpoints already listed in `breakpoints`.
- Changing or removing an entry of `parts` (adopting a newer part version adds one).
- Making an optional prop required, or narrowing a type.
- Changing the meaning of an existing prop.

`viewdat compat old.json new.json` enforces these rules in CI, reporting the violation codes listed in the [conformance suite](conformance/README.md#catalog-compat-catalog-evolution-checker). It also checks the new catalog on its own: every `since` (and `x-viewdat-since`) at most `version`, `$defs` agreeing with `tokens`, and `breakpoints` listing exactly the values of the `breakpoint` group.

**Using a catalog version on the server.** Given the client's `Viewdat-Catalog: shop@N`, a server MUST NOT send a component, prop, event, slot, token value, or app action whose `since` is greater than `N` unless the node has a `fallback` that is valid at `N`. SDKs enforce this in development (by failing the response) and offer `ctx.client.supports("Carousel")` for branching. In production they strip what is too new, log it, and send the rest:

- A too-new component with a `fallback` valid at `N` is sent unchanged, including its own props, children, and handlers, which the client never renders: the client renders the fallback (protocol §3.1) and the node stays targetable. A fallback is valid if its own type exists at `N`, or if it is too new and has a valid fallback itself. Without a valid fallback the node is removed, and an op left without a node is dropped (an `insert` keeps the nodes that survive). A `root` op whose node is removed is dropped too; a `root` op whose node is `null` has nothing to remove and is kept.
- The `fallback` of a node whose type exists at `N` is never rendered by that client, so it is sent as is, unchecked.
- A too-new prop, event handler, or slot is removed from its node. A too-new token value removes the prop that uses it.
- In a breakpoint map prop, a key naming a breakpoint newer than `N`, or one that isn't a breakpoint of the catalog at all, is removed from the map, and the prop keeps the rest (`base` is always there). A too-new token value inside the map removes the prop, as anywhere else.
- A too-new app action is removed where it appears: an event handler is removed, a `sequence` step is dropped and the remaining steps still run, an `onError` is omitted, and a `run` op is dropped. A too-new app-action parameter, or one whose token value is too new, is removed from the action.
- The props of an `update` op aren't checked, because the op doesn't name a type. Its handlers' actions are.
- A prop holding a state reference is sent unchanged: the client resolves and checks it.
- A too-new `animate` transition name becomes `true` (the platform default).
- A document whose root is too new and has no valid fallback is answered with `426` ([HTTP §6](http.md#6-errors)).
- Names the catalog doesn't contain at all are treated like too-new ones.
- With no `Viewdat-Catalog` header, `N` is the server's own catalog version ([HTTP §2](http.md#2-headers)).

The `encode` conformance fixtures pin these rules down ([conformance](conformance/README.md#encode-catalog-version-encoding)).

## 4. Multiple catalogs

A client compiles exactly one catalog. Apps that combine packages (e.g. a design-system catalog plus an app-specific one, or a vendor's components) merge them at build time into a single named, versioned catalog (`defineCatalog({ include })`). The included catalogs are its **parts**: each keeps its own name and versions, and `adopted` maps the part versions the app took in to the app versions that took them in.

`parts` in catalog.json records that history for every part, including parts of parts, so that any version of the app maps to the part versions it contains: at app version `N`, the app has part version `max { p : parts[part][p] ≤ N }`, and no version of the part when there is none. Merging itself doesn't appear in the protocol, and the `Viewdat-Catalog` header names one catalog. The table is for talking to a server whose catalog is one of the parts:

- **A server composing another's views** ([sections §8](sections.md#8-remote-sections)) sends that server `Viewdat-Catalog: {part}@{version}` for the client's version, and loads nothing from it for a client without the part.
- **A client talking to a part's own server** (a vendor's widget) announces the part as its catalog, at the part version it contains.

A part included directly supplies its components, actions, and token values, also where another part includes it, and a part that two or more included catalogs carry, and that the app doesn't include directly, is an error (include it directly). At each app version, a part carried by another part MUST be no newer than the one the app includes directly, because that part's server may send what its own version has. `defineCatalog` checks these, and `viewdat compat` keeps `parts` append-only (§3).
