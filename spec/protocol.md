# Viewdat Protocol: Wire Format

**Status:** Stable · **Protocol version:** 1.0 (changes follow the minor-version rules in [§8](#8-versioning))

The key words MUST, MUST NOT, SHOULD, and MAY are used as described in RFC 2119. The machine-readable form of this spec is [`schema/protocol.schema.json`](schema/protocol.schema.json). If the two disagree, this document wins and the schema is a bug.

---

## 1. Conventions

- The protocol is a **JSON data model**: every payload is a JSON value. The required wire encoding is UTF-8 JSON, which this document uses throughout. Other lossless encodings of the same data model MAY be negotiated ([HTTP §8](http.md#8-compression-and-encodings)).
- Keys beginning with `$` inside **values** are reserved for protocol references (§4). Node and op field names never begin with `$`, except the development-only node field `$src` (§3.3).
- "Deep equality" means JSON structural equality. Object key order is ignored, and numbers are compared by value.
- Identifiers (`id`, state keys, event names, channel names) are non-empty strings of at most 256 characters.
- **Canonical encoding.** Server SDKs leave out what carries no information. That keeps payloads small and makes SDK output byte-for-byte comparable in conformance tests ([serialize fixtures](conformance/README.md#serialize-server-sdk-output)).
  - They MUST omit an optional field whose value equals its default. For example: `send: "none"`, `concurrency: "queue"`, `concurrencyKey` equal to the action's event name, `slot: "children"`, `at: "end"`, `visible: true` on a node, `ifExists: false`, `animate: false`, `once: false`, `replace: false` on `navigate`, and `keep: []` on `refresh`.
  - They MUST omit empty `props`, `children`, `slots`, `on`, and `state`. On a document they also omit an empty `meta`, an empty `channels`, `options` whose fields all have their defaults (`false`), and a `theme` that isn't set.
  - Three things are **kept**: `theme: null` on a `theme` op (there `null` means "back to the client default"), `visible: true` on an `update` op (there an absent `visible` means "leave unchanged"), and an empty `args: {}` on a `server` action, which is written as the author gave it.
  - Clients MUST treat an omitted field and its default identically.

## 2. Document

A **document** describes one view. A **view** is the unit a server serves: a path that maps to a document, with its own state, events, subscriptions, and `ETag`. "Screen" means only a view shown as a navigation route of the host app (the `navigate` action shows a view as a screen). A client receives exactly one document per view load, and every later change arrives as ops (§6). A document may have no tree (`root: null`), and the view is then **empty** (§2.1).

```jsonc
{
  "viewdat": "1.0",                 // protocol version (major.minor)
  "path": "/cart",                 // canonical path of this view
  "root": { /* Node */ },          // or null: the view is empty (§2.1)
  "state": { "promo": "", "applying": false },     // optional initial state
  "channels": ["cart/u_123"],      // optional channels to subscribe to (see streaming.md)
  "meta": { "title": "Your cart" },                // optional, app-defined
  "theme": "brand@7",               // optional theme id (§15)
  "options": { "refreshOnFocus": false, "offline": false }   // optional client behavior hints
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `viewdat` | string | yes | The server's protocol version, `MAJOR.MINOR` ([§8](#8-versioning)). A client MUST reject an unknown major version. |
| `path` | string | yes | Canonical path. Events for this view are posted here. |
| `root` | Node \| null | yes | `null`: the view is empty (§2.1). |
| `state` | object | no | Initial state map (§5). Defaults to `{}`. Values are plain JSON: they MUST NOT contain state references, because there is no state to resolve them against yet. `$literal` is allowed and unwrapped. |
| `channels` | string[] | no | Channels the client should subscribe to while the view is mounted. |
| `deferred` | string[] | no | Only on the first line of a progressive (NDJSON) response: ids of placeholders still to come ([streaming §1.2](streaming.md#12-deferred-ids-and-completion)). Servers MUST NOT send it in a plain JSON document. |
| `meta` | object | no | Free-form, app-defined (title, analytics view name, ...). Changed with the `meta` op. The official clients reserve a few keys, which apps shouldn't use for anything else: `title`, `head` (web), and `prefetch`, paths to prefetch in the background. |
| `theme` | string | no | The id of the server theme this view uses ([§15](#15-themes)): 1 to 128 characters from `A-Za-z0-9._@-`. Absent: the client's default theme. Changed with the `theme` op (§6.12). |
| `options.refreshOnFocus` | boolean | no | If true, the client refreshes (§6.10) when the view becomes visible again after being hidden. |
| `options.offline` | boolean or `"first"` | no | If true, the client MAY persist this document and its latest state, and show it when the view is opened without connectivity ([offline](#10-offline)). `"first"` is `true`, and the client SHOULD also open the saved copy at once when online, then revalidate it (§10); a client that predates `"first"` treats any value but `false` as `true`. Default `false`: personalized or sensitive views are never persisted unless the server opts in. |

### 2.1 Empty views

A document whose `root` is `null` is **empty**: it has no tree, so it renders nothing and takes no space. In every other way it is a document: it has its `state`, `channels`, `meta`, `theme`, `options`, and `ETag`, and batches apply to it. The official client reports an empty view with the status `"empty"`.

```jsonc
{ "viewdat": "1.0", "path": "/regions/announcement", "root": null, "channels": ["announcements/site-42"] }
```

- **Filling and emptying.** The `root` op (§6.13) sets the whole tree: a node fills an empty view, and `null` empties a view again. A region with nothing to show yet subscribes to a channel, and a channel batch with a `root` op makes it appear. A refresh (§6.10) whose new document is empty empties the view in the same way, and its carry-over rules apply unchanged (an empty tree binds no keys).
- **Ops on an empty view.** Ops that name a node (`replace`, `update`, `insert`, `remove`, `move`) find no target. They are `missing_target`, skipped with `ifExists`, and skipped in channel and progressive batches ([streaming §2.4](streaming.md#24-mapping-batches-to-views)), as for any missing id. Every other op applies as usual.
- **`204 No Content`** is the short form of an empty document that has nothing else: `root: null` and no `state`, `channels`, `meta`, `theme`, or `options` (every field at its default). A server answers `204` for exactly that document and `200` with the document for any other ([HTTP §3.2](http.md#32-empty-views)). A client treats a `204` as that document, with the request's path.
- An empty view is not an error and not a `404`: the view exists, and the server says it has nothing to show.
- **Offline.** A `204` carries no data, so a client that persists documents ([§10](#10-offline)) persists it without the `options.offline` opt-in, with its `ETag`, so that opening the view offline shows nothing instead of an older persisted document, and a later conditional load can be answered `304` ([HTTP §3.1](http.md#31-conditional-loads)). An empty document with anything else is persisted like any document: only with `options.offline: true`.

## 3. Node

```jsonc
{
  "type": "Button",                         // component name from the catalog
  "id": "apply-btn",                        // optional; unique within the document
  "props": { "label": "Apply", "busy": { "$state": "applying" } },
  "children": [ /* Node */ ],
  "slots": { "trailing": [ /* Node */ ] },
  "on": { "press": { "do": "server", "event": "cart.applyPromo" } },
  "visible": { "$state": "showPromo" },
  "fallback": { "type": "Text", "props": { "text": "Update the app to see this." } }
}
```

| Field | Type | Notes |
|---|---|---|
| `type` | string | REQUIRED. A component name from the catalog. |
| `id` | string | Unique within the document. REQUIRED for any node that ops target. Clients use `id` as the reconciliation key when present. |
| `props` | object<string, Value> | Validated against the component's prop schema after references are resolved. A prop whose value resolves to `null` (for example a reference to an unset key) is treated as absent: components never receive `null` props. |
| `children` | Node[] | The default slot. Allowed only if the catalog says the component accepts children. |
| `slots` | object<string, Node[]> | Named slots declared by the component (e.g. `header`, `trailing`). |
| `on` | object<string, Action> | Maps component event names (declared in the catalog) to actions. |
| `visible` | boolean \| StateRef \| EnvRef | If it resolves to a falsy value (§4.1: `false`, `null` or unset, `0`, `""`), the node and its subtree are not rendered, but they stay in the tree and remain targetable. Default `true`. A node hidden by an `$env` reference on `breakpoint` MAY stay mounted (§4.4). |
| `fallback` | Node | Rendered instead of this node if the client does not know `type`. MAY nest. |
| `$src` | object | Development only: where a section expansion came from ([§3.3](#33-source-mapping)). Never in production output. Clients ignore it. |

### 3.1 Unknown types

If a client's registry has no implementation for `type`:

1. If `fallback` is present, render it in place.
2. Otherwise render nothing, and in development emit a diagnostic.

The node stays in the tree either way, so ops can still target it.

### 3.2 Identity

- `id`s MUST be unique across the whole document, including slots and fallbacks. A batch that would create a duplicate is invalid (§6.1).
- Nodes without an `id` are addressable only through their ancestors. They are keyed by position for reconciliation.
- Servers SHOULD give an `id` to every node that is a list item, holds focus or scroll position, or is likely to be updated.

### 3.3 Source mapping

```jsonc
{ "type": "Stack", "id": "home-recs", "$src": { "section": "recommendedProducts", "ref": "home-recs", "path": "root.children.2" } }
```

In development mode, and in the whole-document preview ([sections §6.3](sections.md#63-whole-document-preview)), a server SDK adds `$src` to the root node of a section's expansion, so an editor can tell which source reference produced which part of the output. The rules for when and how it is written are in [sections §3.1](sections.md#31-source-mapping).

| Member | Meaning |
|---|---|
| `section` | The name of the section that produced the node. |
| `ref` | The `id` of the section reference, when it had one (optional). |
| `path` | Where the reference is, as a dotted path: the object keys and array indexes from the source document (or, for a nested reference, from the output of the section containing it) down to the reference. A string, possibly empty. |

- **`$src` appears only in the two cases above.** A production view never contains it, and SDKs drop it from every source node ([sections §3.1](sections.md#31-source-mapping)).
- **Clients ignore `$src`.** It takes no part in rendering, reconciliation, or limits, and an `update` op can't set it. A client MAY keep it on its tree.

## 4. Values and references

A **Value** is any JSON value, with three reserved object shapes: state references (§4.1), literals (§4.2), and environment references (§4.4).

### 4.1 State reference

```jsonc
{ "$state": "plan" }                        // → current value of state["plan"], or null if unset
{ "$state": "plan", "eq": "pro" }           // → true iff deepEqual(state["plan"], "pro")
{ "$state": "notifications", "not": true }  // → !truthy(state["notifications"])
{ "$state": "plan", "eq": "pro", "not": true } // → !(state["plan"] == "pro")
```

- `eq` (any JSON) turns the reference into a boolean: deep equality with the state value.
- `not: true` negates. Without `eq` it negates the value's truthiness (`false`, `null`, `0`, `""` are falsy, everything else is truthy).
- References are **not composable**. `eq` and `not` are the whole vocabulary. Anything more complex belongs on the server ([why](../docs/guide/design.md#the-reference-ceiling)).
- References MAY appear anywhere a Value is allowed: props (at any depth), `visible`, action parameters, and `setState` values.
- When a reference is resolved depends on where it appears (§4.3).

### 4.2 Literal escape

```jsonc
{ "$literal": { "$state": "this is just data" } }
```

`$literal` wraps a value that must be delivered verbatim, with no reference resolution inside it. It is needed only when real data contains a `$`-prefixed key.

Any other object with a `$`-prefixed key is invalid.

### 4.3 When references are resolved

There is one rule, with two cases:

1. **Node fields are live.** References in a node's `props` and `visible` stay references in the tree. The client resolves them every time it renders and MUST re-resolve them whenever the state keys (or, for `$env` references, the environment facts, §4.4) they read change.
2. **Everything else is resolved at the moment of use.** References in an action's parameters are resolved when *that action* is dispatched. References in a `setState` op's `values` are resolved when *that op* is applied. The result is plain JSON. State never stores a reference.

Nested actions and ops are carried **unresolved** until their own turn comes:

| Container | Carried unresolved | Resolved when |
|---|---|---|
| `sequence.actions` | each action | that step is dispatched, after earlier steps finished |
| `server.onError` | the action | the failure is handled |
| `apply.ops` | each op | the op is applied: nodes keep live references (case 1), `setState` values are resolved (case 2) |
| `server.optimistic` | each op | the action is dispatched (§7.3.2): nodes keep live references, `setState` values are resolved once |
| `run.action` (op) | the action | the `run` op executes |

So a `setState` early in a `sequence` is visible to later steps, and nodes inserted by `apply` keep tracking state.

### 4.4 Environment reference

```jsonc
{ "$env": "breakpoint" }                         // → the current breakpoint, e.g. "md"
{ "$env": "breakpoint", "eq": "md" }             // → true iff the current breakpoint is "md"
{ "$env": "colorScheme", "eq": "dark" }          // → true in dark mode
{ "$env": "reducedMotion", "not": true }         // → true when the user has not asked for reduced motion
{ "$env": "breakpoint", "eq": "sm", "not": true } // → true on every breakpoint except "sm"
{ "$env": "breakpoint", "min": "md" }            // → true on "md" and every wider breakpoint
{ "$env": "breakpoint", "min": "lg", "not": true } // → true on every breakpoint narrower than "lg"
```

An **environment reference** reads a fact about the device the client runs on. It works like a state reference (§4.1): `eq` (any JSON) turns it into a boolean by deep equality, `not: true` negates (without `eq`, the value's truthiness), the two may be combined, and references are **not composable**. It MAY appear wherever a Value may, and it is resolved as §4.3 says: live in node fields, and at the moment of use everywhere else. A `setState` value or an action parameter therefore stores or sends the plain fact as it was then. Breakpoints add one comparison, `min` (below).

The key is one of a closed set:

| Key | Value | The fact |
|---|---|---|
| `breakpoint` | a value of the catalog's `breakpoint` token group (for example `"sm"`, `"md"`, `"lg"`) | The width class of the view's surroundings: the viewport on the web, the window on a device. |
| `orientation` | `"portrait"` \| `"landscape"` | `"landscape"` when the window is wider than it is tall, otherwise `"portrait"`. |
| `colorScheme` | `"light"` \| `"dark"` | The scheme the app is rendering in. |
| `reducedMotion` | boolean | The user has asked the system for reduced motion. |

- **Breakpoints.** The catalog declares the values of its `breakpoint` token group and their **order**, narrowest first ([catalog-format §2](catalog-format.md#catalog)). The client's configuration gives each value a **minimum width** in px (not part of the protocol), and the widths MUST increase in the catalog's order. The current breakpoint is the one with the largest minimum width that is at most the width, or the one with the smallest minimum width when the width is below all of them. A client with no configured widths has no breakpoint (`null`). A catalog that uses `$env` with `breakpoint` MUST declare a `breakpoint` token group.
- **`min`** (a breakpoint name) is allowed only on `breakpoint`, and not together with `eq`. It turns the reference into a boolean: `true` when the current breakpoint is `min` or comes after it in the catalog's order, `false` when it comes before. It resolves to `null` when the client has no breakpoint, or when `min` names a value its catalog doesn't have. `not: true` negates the result's truthiness, so `{ "min": "lg", "not": true }` means "narrower than `lg`" (and is `true` when the client has no breakpoint). There is no `max` and no range ([why](../docs/guide/design.md#env-references-instead-of-responsive-values)).
- **Live.** Clients MUST re-resolve the references that read a fact when the fact changes (a resize across a breakpoint, a rotation, a scheme change).
- **No value.** A fact the client can't determine resolves to `null`.
- **Unknown keys are invalid.** An `$env` with a key outside the table, with other members than `$env`, `eq`, `not`, and `min`, with `min` on a key other than `breakpoint`, or with both `eq` and `min`, is not valid (the schema rejects it). A client that meets one resolves it as `null`.
- **Client only.** Only the client sets these facts. A server can't write them: they are not state, a `setState` can't target them, and a state key named `breakpoint` is unrelated to `$env`.
- **Server checks.** In development mode a server SDK validates the `$env` references in its output. It fails the response with `500 invalid_output` ([HTTP §6](http.md#6-errors)) for:
  - a key outside the table;
  - a `breakpoint` reference when the catalog declares no `breakpoint` group;
  - an `eq` that is not in the key's domain (a string in the `breakpoint` group, `"portrait"` or `"landscape"`, `"light"` or `"dark"`, a boolean);
  - a `min` that isn't a value of the `breakpoint` group, is on another key, or comes with `eq`.

  A breakpoint name in `eq` or `min` that is newer than the client's catalog version fails the development response with `500 catalog_incompatible`, like any too-new token value. Production does not check, and sends the reference as it is: the client resolves a name it doesn't know to `null`. The catalog check ([catalog-format §3](catalog-format.md#3-compatibility-rules)) otherwise treats an `$env` reference like a state reference: a prop that holds one is sent as it is.
- **Hidden by breakpoint.** When a node's `visible` (§3) is an `$env` reference on `breakpoint`, a client MAY keep the node mounted but hidden, and then MUST NOT fire its `appear` events while it is hidden. This lets a web server renderer emit every breakpoint's variant and leave the choice to CSS.

## 5. State

- Each mounted view has one **state map**: a flat object of `key → JSON value`.
- It is initialized from `document.state` and changed by the `setState`/`toggleState` actions, the `setState` op, and bindable component props (§5.1).
- State keys are flat strings. Dots carry no meaning, but `form.email` is a fine convention.
- State is per view instance. It survives every op. It is replaced by a refresh (§6.10) and discarded when the view unmounts.
- State is not tied to nodes. Removing a node does not remove the keys it used.

### 5.1 Bindable props

A component may declare props as **bindable** in the catalog (e.g. `TextField.value`). When a bindable prop's value is a plain state reference (`{ "$state": "k" }` with no `eq`/`not`), the component receives both the resolved value and a setter. (An `$env` reference is never a binding: the component receives the resolved value and no setter.) Calling the setter writes `state["k"]`. This is how inputs work:

```json
{ "type": "TextField", "props": { "value": { "$state": "email" } } }
```

A binding to a key that isn't set is valid: the prop resolves to `null`, so the component receives no value (§3) and MUST show its empty value (an empty text field, an unchecked box, no selection), and the first write sets the key. Servers therefore don't need to put bound keys in `document.state`.

Binding updates MUST be applied before any action triggered by the same user interaction is dispatched. A `change` handler that sends a server event therefore sees the new value.

## 6. Ops

An **op** is one atomic change. Ops arrive in **batches**:

```json
{ "ops": [ { "op": "remove", "id": "item-A" }, { "op": "replace", "id": "total", "node": { "type": "Text", "id": "total", "props": { "text": "$12.00" } } } ] }
```

### 6.1 Batch semantics

- Ops in a batch are applied **in order** and **atomically**: the UI renders once, after the whole batch.
- If any op is invalid (target id missing, duplicate id created, unknown op), the client MUST discard the entire batch, report a diagnostic, and perform a recovery `refresh` (§6.10). Partial application is never visible.
- An op marked `ifExists` whose target is missing is skipped rather than invalid (§6.1.2).
- Each op is validated against the tree as left by the ops before it in the same batch. An id freed by an earlier op (by `remove`, or by a `replace` whose subtree contained it) may be reused by a later one.
- Side-effect ops (`run`, `subscribe`, `unsubscribe`) are executed after the tree and state changes in the same batch have been applied, in the order they appear.

A rejected batch is reported with one of these codes (also used by the [conformance fixtures](conformance/README.md)):

| Code | Cause |
|---|---|
| `missing_target` | An `id`, `parent`, or `before`/`after` sibling is not in the tree (and the op isn't skipped by `ifExists` or channel tolerance). |
| `duplicate_id` | The batch would create a second node with an existing id, including two nodes with the same id inside one batch. |
| `invalid_position` | A `before`/`after` sibling exists but isn't in the destination slot, or is the node being moved. |
| `remove_root` | `remove` targets the root. |
| `move_into_self` | `move` would put a node inside its own subtree (moving the root always does). |
| `unknown_slot` | `insert`/`move` names a slot the parent's component doesn't declare (§6.4). |
| `invalid_op` | An unknown op, a malformed op or node, a `replace` whose node has a different id (§6.2), a section reference (§9), or `run` with `do: "server"` (§6.9). |
| `limit_exceeded` | A payload or live tree limit (§11). The error MAY carry a `limit` field naming which one: `payloadBytes`, `nodes`, `depth`, `ops`, or `liveTreeNodes`. |

### 6.1.1 Animation hints

`replace`, `insert`, `remove`, `move`, and `root` accept an optional `animate` field:

- `true`: animate with the platform's default transition.
- a string: the name of a transition from the catalog's `transition` token group (e.g. `"fade"`, `"slide"`).
- absent or `false`: apply immediately.

Hints are advisory. Clients SHOULD honor them (React Native layout animations, the web View Transitions API, or component-level transitions) and MUST still apply the op if they can't animate. Animation never delays later ops: a batch's tree state is final as soon as it's applied.

### 6.1.2 Optional targets (`ifExists`)

`replace`, `update`, `remove`, and `move` accept `"ifExists": true`. If the op's `id` is not in the tree when the op is reached, the op is skipped and the rest of the batch continues. It is not an error and triggers no refresh.

```json
{ "op": "remove", "id": "item-A", "ifExists": true }
```

- `ifExists` covers only the op's own `id`. A missing `parent` or `before`/`after` sibling is still invalid.
- The default is strict. Servers use `ifExists` where the target may already be gone for reasons outside this request: the same change made on another device, or an earlier channel batch. That keeps an expected race from becoming a full refresh.
- Channel batches already tolerate missing targets ([streaming §2.4](streaming.md#24-mapping-batches-to-views)), so `ifExists` makes no difference there.

### 6.2 `replace`

```json
{ "op": "replace", "id": "total", "node": { "type": "Text", "props": { "text": "$12.00" } } }
```

Replaces the node with `id` and its whole subtree. `node.id` MUST equal `id` or be absent (the replacement then takes `id`). A different id is `invalid_op`. Ids inside the replaced subtree are freed, so the new subtree may reuse them. Targeting the root is allowed.

### 6.3 `update`

```json
{ "op": "update", "id": "apply-btn", "props": { "label": "Applied", "busy": null }, "on": { "press": null }, "visible": true }
```

Shallow-merges into an existing node without touching its children or slots.
- `props`: each key is set; `null` removes the key.
- `on`: each event is set; `null` removes the handler.
- `visible`: replaced if present.

### 6.4 `insert`

```json
{ "op": "insert", "parent": "feed", "slot": "children", "at": "end", "nodes": [ { "type": "Post", "id": "post-91" } ] }
```

| Field | Default | Values |
|---|---|---|
| `parent` | (required) | id of the parent node |
| `slot` | `"children"` | `"children"` or a declared slot name |
| `at` | `"end"` | `"start"`, `"end"`, `{ "before": id }`, `{ "after": id }` |
| `nodes` | (required) | Node[] (at least one) |

- `before`/`after` MUST reference a sibling in the same slot. A sibling that doesn't exist is `missing_target`; one that exists elsewhere is `invalid_position`.
- The slot must exist on the parent's component: `children` only if the catalog says the component accepts children, and any other name only if it is a declared slot. Otherwise the op is `unknown_slot`. A client without catalog information for the parent's type (an unknown type rendered through `fallback`) skips this check.
- `insert` has no `ifExists`: a missing `parent` is always invalid, except in channel batches ([streaming §2.4](streaming.md#24-mapping-batches-to-views)).

### 6.5 `remove`

```json
{ "op": "remove", "id": "item-A" }
```

Removes the node and its subtree. Removing the root is invalid: the `root` op (§6.13) with `null` empties the view.

### 6.6 `move`

```json
{ "op": "move", "id": "task-7", "parent": "done-list", "slot": "children", "at": "start" }
```

Moves an existing node, preserving its subtree and any component-local UI state (focus, scroll). Fields are the same as `insert`, and the position is computed after the node has been taken out of its old place. A node cannot move into its own subtree (`move_into_self`), and `at` can't name the node being moved (`invalid_position`).

### 6.7 `setState`

```json
{ "op": "setState", "values": { "applying": false, "promo": "" } }
```

Shallow-merges into the state map. A value of `null` deletes the key. References in `values` are resolved against the state *before* this op, at the time it's applied (§4.3), so `{ "prev": { "$state": "liked" } }` copies a key.

### 6.8 `meta`

```json
{ "op": "meta", "values": { "title": "Cart (2)" } }
```

Shallow-merges into `document.meta`. `null` deletes the key.

### 6.9 `run`

```json
{ "op": "run", "action": { "do": "toast.show", "text": "Promo applied" } }
{ "op": "run", "action": { "do": "navigate", "to": "/orders/881", "replace": true } }
```

Dispatches an action (§7) on the client. This is how a server navigates, refreshes the view, or triggers app actions (toasts, haptics, analytics) after an event. `run` MUST NOT be used with `do: "server"`, or with a `sequence` that has one in it, at any depth. A server can't make the client call it back. A client receiving one treats the batch as invalid (`invalid_op`).

### 6.10 Refresh

```json
{ "do": "refresh" }
{ "do": "refresh", "keep": ["draft", "promo"] }
{ "do": "refresh", "within": 30000 }
```

`refresh` is an action (§7.2); a server sends it with `run`. The client re-requests the current view and replaces the document. This is the protocol's **recovery** mechanism: for out-of-sync clients, invalid batches, stream gaps, and session changes. It is not an update strategy. Servers SHOULD prefer targeted ops.

**State after a refresh.** The new document's `state` becomes the state map, except for carried-over keys, which keep the client's current value:

- **Explicit refresh** (the `refresh` action): the keys listed in `keep`. With no `keep`, nothing carries over.
- **Recovery refresh** (started by the client itself, for example after an invalid batch, a channel `seq` gap, a `409`, or `refreshOnFocus`): every **bound key**, meaning a key that a bindable prop (§5.1) binds to in both the old tree and the new document. Those keys hold what the user typed, so a recovery the user didn't ask for never discards their input. Keys written only by the server (counts, labels, flags) are never carried over, so they can't go stale.

- **After the signed-in user changed**, nothing carries over, whatever the kind: a client that knows who is signed in MUST NOT show, save, or send what the previous user's view held. It discards the view (its tree, state, and events still in flight) and loads it again, hidden views included. A visitor who signs in isn't a change of user: what they typed is kept.

A carried-over key that is absent from the new document's `state` is still carried over. The value carried is the confirmed one, without any preview (§7.3.2), which the refresh discards. A `pending` key (§7.3) of a dispatch that is still outstanding is `true` after any refresh except one after a change of user, whatever the new document says, and becomes `false` when the dispatch settles as usual. State is the only thing a refresh guarantees to carry. A client SHOULD keep what it rendered for a node the new tree still has, so scroll positions and component-local UI state survive: a node with the same `id` and `type`, or an id-less node with the same `type` at the same position among the id-less children of a kept node (the root is kept when its `type` is unchanged). It doesn't compare more than that; a changed node is rendered as changed.

**Spreading refreshes.** `within` (ms, at most 300,000) asks the client to perform the refresh at a uniformly random time between 0 and `within`, and to perform it right away if the view becomes visible first. Servers SHOULD set it when broadcasting a refresh to many clients ([streaming §2.5](streaming.md#25-reconnects-and-recovery-storms)). Without `within`, the refresh is immediate.

### 6.11 `subscribe` / `unsubscribe`

```json
{ "op": "subscribe", "channel": "order/881" }
```

Adds or removes a channel for the current view ([streaming](streaming.md)). The view's subscription list (initially `document.channels`) changes accordingly. Subscribing to a channel already in the list, or unsubscribing from one that isn't, is a no-op.

### 6.12 `theme`

```json
{ "op": "theme", "theme": "brand@7" }
{ "op": "theme", "theme": null }
```

Sets the view's theme id (`document.theme`, §2) to `theme`, a string of the form in §2. `null` removes it, so the view uses the client's default theme again. A `theme` that is neither is `invalid_op`. The op changes only which theme the view names: the client then loads and applies that theme as [§15](#15-themes) says. A refresh (§6.10) replaces the theme id with the new document's (none included). `theme` is not allowed in `optimistic` (§7.3.2), because it can't be taken back.

### 6.13 `root`

```json
{ "op": "root", "node": { "type": "Banner", "id": "flash", "props": { "text": "Flash sale: 2 hours left" } } }
{ "op": "root", "node": null }
```

Sets the view's whole tree to `node`, or empties the view with `null` (§2.1). Every id in the old tree is freed, so the new tree may reuse them. `node` is REQUIRED and is a Node or `null`; anything else is `invalid_op`. The op names no target, so it is never `missing_target` and takes no `ifExists`. It accepts `animate` (§6.1.1), and it is allowed in `optimistic` (§7.3.2).

`replace` on the root's id replaces the tree too, but only `root` can fill an empty view or empty a filled one.

## 7. Actions

An **action** is an object with a `do` field naming the action. Its other fields are parameters, and every parameter is a Value, so it MAY contain state references. They are resolved when this action is dispatched. Nested actions and ops inside parameters are carried unresolved until their own turn (§4.3).

```json
{ "do": "navigate", "to": "/products/42" }
```

**Common fields** (allowed on every action, not passed to handlers):

| Field | Meaning |
|---|---|
| `once` | `true`: this action fires at most once per node instance, meaning per mount of that node. A `replace` of the node creates a new instance; `update` and `move` keep it. An action that an `update` changed is a new action. Use it for impressions and lazy loading on `appear` events. |

### 7.1 Kinds

- **Built-in actions** (§7.2) have bare names and are implemented by every client.
- **App actions** have namespaced names containing at least one `.` (e.g. `toast.show`, `haptics.impact`). They are declared in the catalog with a parameter schema and implemented in app code on each platform.
- A client receiving an unknown action MUST do nothing and emit a diagnostic. If the action is in a `sequence`, the sequence stops.

### 7.2 Built-in actions

| `do` | Parameters | Behavior |
|---|---|---|
| `navigate` | `to`: path, `replace?`: bool, `presentation?`: `"push"` \| `"modal"` \| `"sheet"` | Show a view of this app. `to` is an in-app path starting with a single `/`: an absolute URL or a protocol-relative one (`//host`) is invalid (`invalid_action`), and external URLs go through `openUrl`. The client loads the target document. `presentation` defaults to `push`. `modal` and `sheet` present over the current view. Navigation adapters map them to platform equivalents and fall back to `push` where unsupported. `replace` swaps the current view instead of stacking. |
| `back` | none | Pop the current view, or dismiss it if it was presented as `modal`/`sheet`. |
| `openUrl` | `url`: string | Open externally (browser, system handler), if the URL allowlist permits it (§7.5). The only way to leave the app. |
| `setState` | `values`: object<string, Value> | Merge into state. `null` deletes. Values may be references (copy one key to another). |
| `toggleState` | `key`: string | `state[key] = !truthy(state[key])` |
| `apply` | `ops`: Op[] | Apply a batch of ops locally, with no network. Same atomic rules as §6.1. The ops are not resolved at dispatch (§4.3). |
| `sequence` | `actions`: Action[] | Run in order. Each waits for the previous one to finish and is resolved only when its turn comes (§4.3). If one fails, is cancelled (§7.3), is dropped by `concurrency: "drop"`, or is unknown, the rest are skipped. |
| `refresh` | `keep?`: string[], `within?`: ms | An explicit refresh, carrying over the listed state keys, optionally at a random time (§6.10). |
| `server` | see §7.3 | Send a server event. |

### 7.3 `server`

```jsonc
{
  "do": "server",
  "event": "cart.remove",              // REQUIRED; routed by the view's server
  "args": { "sku": "A" },               // optional; Values, resolved at dispatch
  "send": ["promo"],                    // optional; which state keys to include (default: none)
  "pending": "removing-A",              // optional; state key set true while in flight, false after
  "concurrency": "drop",                // optional; "queue" (default) | "latest" | "drop" | "parallel"
  "concurrencyKey": "remove-A",         // optional; narrows the concurrency scope (default: the event name)
  "debounce": 300,                      // optional; ms
  "sectionId": "home-recs",             // optional; id of the section reference that rendered this action (set by SDKs)
  "sealed": "k1.eyJl...In0.MjvU...sccc",   // optional; tamper-proof args sent in place of `args` (§7.3.1)
  "optimistic": [ { "op": "remove", "id": "item-A" } ],   // optional; a preview shown until the response arrives (§7.3.2)
  "onError": { "do": "toast.show", "text": "Could not remove item" } // optional
}
```

- **Delivery:** the client posts `{ event, args, state, sectionId?, sealed? }` to the current view's path ([HTTP](http.md#4-events)). The response is a batch of ops, applied per §6.1.
- **`send`:** an array of state keys, `"none"` (default), or `"all"`. Explicit lists are strongly preferred: handlers receive exactly the data they declared, and nothing unrelated (like a half-typed password) leaves the device. `"all"` exists for prototyping and devtools.
- **Snapshot at dispatch.** `args` are resolved, and the `send` state keys are read, when the action is dispatched, even if `queue` or `debounce` delays the request. Each request carries exactly what the user saw when they acted.
- **`optimistic`** (optional): ops the client applies at dispatch to show the event's expected result before the server answers, and removes when the request settles ([§7.3.2](#732-optimistic-ops)).
- **`pending`:** set to `true` when the action is dispatched (including while it waits in a queue or a debounce), and to `false` after the response batch is applied or the request fails. The `false` write happens after the batch, so a batch that sets the same key wins only if it sets it to something other than `false`. It is skipped while a later dispatch that set the same key is still outstanding, so a queued request keeps the indicator on. A `drop`ped dispatch doesn't touch `pending`.
- **`concurrency`** applies among dispatches with the same **scope**: the same view, the same `event`, and the same `concurrencyKey`. `concurrencyKey` defaults to the event name, so without it every dispatch of an event on a view shares one scope.
  - `queue` (default): send in order, each once the previous response is applied or its request failed. Side effects and `onError` of earlier ones don't hold it up. Batches apply in send order.
  - `latest`: cancel in-flight requests and send the new one. Use it for search-as-you-type.
  - `drop`: ignore the new dispatch while one is in flight. Use it for double-tap protection.
  - `parallel`: send immediately, and apply batches in arrival order.
- **`concurrencyKey`:** a string that splits one event into separate scopes. Per-row buttons that send the same event set a per-row key, so tapping Remove on item B isn't dropped while item A's request is in flight:
  ```json
  { "do": "server", "event": "cart.remove", "args": { "sku": "B" }, "concurrency": "drop", "concurrencyKey": "remove-B" }
  ```
- **Cancellation** (by `latest`, or a debounced dispatch superseded by a newer one) is not a failure. The cancelled request's response is discarded, its `onError` does not run, and its `pending` key is left to the dispatch that replaced it. If the cancelled action is a step of a `sequence`, the rest of that sequence is skipped, because the newer dispatch owns the outcome. Cancellation is client-side only. The server may still have processed the cancelled request, so handlers used with `latest` SHOULD be idempotent or last-write-wins.
- **`debounce`:** wait until no dispatch in the same scope has happened for N ms, then send the latest one. N is an integer from 0 to 10,000.
- **`sectionId`:** the `id` of the section reference whose output contains this action ([sections §5](sections.md#5-global-events)). SDKs set it automatically. Clients send it as-is and never interpret it.
- **`sealed`** (optional): the action's `args`, sealed by the server against tampering and sent in place of `args`, for handlers that must trust them. Clients send it back unchanged, in place of `args`, and never interpret it ([§7.3.1](#731-sealed-args)).
- **Failure** means a transport error, a non-2xx response, or an invalid batch. The client runs `onError` if present. If the error response contains ops, they are applied first ([HTTP §6](http.md#6-errors)).
- **`onError` context:** `onError` runs with `ctx.error = { code, status? }`, available to app actions. `code` is `offline` (no connectivity, §10), `network` (transport failure, or no response in time: clients SHOULD limit how long an event may take, so one lost response can't hold up its queue), `invalid_response` (a 2xx response whose body isn't a valid batch), the server's error `code` from the response body, or `http_<status>` when the error body has no code. `status` is the HTTP status when there was a response, and absent otherwise.

### 7.3.1 Sealed args

Event `args` come from the client, so a handler normally validates them like any untrusted input. Some actions carry data that only the server may choose (a price, a target account, an amount to refund) and that the view itself must not be able to alter. For such an action the server **seals** the args: it sends `sealed` instead of `args`, the client echoes it unchanged in the event request, and a handler registered as **sealed** accepts the event only when `sealed` is genuine, then runs with the args inside it. Sealing is opt-in per action and per handler.

**Sealed args are not encrypted.** The payload is only base64url-encoded: anyone who holds the document can read the args. The seal makes them tamper-proof, not secret, so never put a secret in them.

**Format.** `sealed` is `"<kid>.<payload>.<mac>"`:

- `kid` is the id of the key: 1 to 32 characters from `A-Za-z0-9_-`.
- `payload` is the unpadded base64url encoding (RFC 4648 §5) of the UTF-8 JSON `{"e": <event>, "a": <args>, "p": <path>}`. An SDK serializes it however it likes (key order, spacing, number formatting): a verifier reads the payload as JSON after the MAC has matched and never re-serializes it. `e` is the action's `event`, `a` is its `args` (`{}` when it has none), and `p` is the **routed path** (below). The client never resolves sealed args, so `a` may hold any JSON, but no references. Args that aren't JSON (a non-finite number such as `NaN` or `Infinity`, or a value the language can't write as JSON) can't be sealed: encoding fails with `500 internal` for a client that is sent `sealed`, and the SDK never seals them as `null`. (A language whose JSON value type already turned them into `null` before the SDK saw them, such as Rust's `serde_json::Value`, can't detect it.)
- `mac` is the unpadded base64url encoding of `HMAC-SHA256(secret, "<kid>.<payload>")`, 43 characters. `secret` is the key's secret as UTF-8 bytes, and the message is the ASCII bytes of the text before the last dot.

Worked example. The key is `k1` with secret `viewdat-test-secret-0123456789abcdef0123456789`, and the action is `{ "do": "server", "event": "cart.remove", "args": { "sku": "A", "qty": 2 } }` in the document at `/cart`:

```
payload JSON  {"e":"cart.remove","a":{"sku":"A","qty":2},"p":"/cart"}
payload       eyJlIjoiY2FydC5yZW1vdmUiLCJhIjp7InNrdSI6IkEiLCJxdHkiOjJ9LCJwIjoiL2NhcnQifQ
sealed        k1.eyJlIjoiY2FydC5yZW1vdmUiLCJhIjp7InNrdSI6IkEiLCJxdHkiOjJ9LCJwIjoiL2NhcnQifQ.EPUN2Mt9rCDDXLSfmDor3Gaw2Oe2lFrG-lh97WGXA-c
```

The action on the wire is then `{ "do": "server", "event": "cart.remove", "sealed": "k1.eyJl…" }`, with no `args`.

**The routed path.** `p` is the path the router matched, in one form so that frameworks agree: relative to the app's mount or base path (the part of the URL under `{baseUrl}`, [HTTP §1](http.md#1-base-url)), starting with `/`, with the query string removed and then percent-decoded once as UTF-8 (`/caf%C3%A9` is `/café`, and `%252F` is `%2F`). For a document, the SDK computes it from the document's `path` the same way, so a document may spell the path `/café` or `/caf%C3%A9`. For the ops of an **event response**, it is the routed path of that event request. A path that doesn't start with `/` or doesn't decode (an invalid percent sequence such as `/50%`, or bytes that aren't UTF-8) can't be sealed: encoding fails with `500 internal`, and a request for it fails verification.

> **Framework differences.** Some frameworks expose the decoded path (ASGI's `scope["path"]`) and others the raw one (Node's `URL.pathname` and `req.url`, Rust's `Uri::path()`), with or without the mount path. Seal and verify with the decoded, mount-relative form.

**Keys.** An app configures an ordered set of keys, `{ kid: secret }`. The **first** key seals, and **every** key opens, so a key can be rotated during rolling deploys: add the new key **second** and deploy, so that every instance opens it; make it **first** and deploy, so that instances seal with it; then remove the old key once documents sealed with it are gone. A secret is at least 32 bytes (UTF-8) of high-entropy text (for example the base64 of 32 random bytes), counted in bytes by every SDK. A `kid` that doesn't match the format above, a duplicate `kid`, and a secret that is too short (under 32 bytes) are startup errors. Registering a handler as sealed without any keys is a startup error, and `seal` on an action without keys is a `500 internal` encoding failure (never a silently unsealed action).

**Encoding (server).**

1. An SDK seals a `server` action only when the author asked for it (in the SDK's builder, and in a source document as `seal: true` on the action, [sections §1](sections.md#1-shape)).
2. `seal` is a source-only field: it MUST NOT appear on the wire. The protocol schema forbids it, and clients reject an action that carries it. A sealed action has `sealed` and no `args`.
3. Actions are sealed wherever they appear in the output: in a node's `on`, in the steps of a `sequence`, in an `onError`, and in the ops of an event response (sealed with that event request's routed path).
4. A published channel batch has no view path to bind. A sealed action there is an encoding failure: reported as `render_failed` of the section being expanded ([sections §3](sections.md#3-expansion-rules)), or, when the action isn't inside any section, a failure of the `publish` call itself (it throws or rejects in every SDK, and nothing is published). The `fallback` of a section reference counts as part of what holds the reference, so it is checked at the same time, whether or not it is ever shown. A deferred part ([streaming §1.3](streaming.md#13-deferred-parts-in-the-sdks)) in a section's output is checked once it has rendered: a sealed action there is `render_failed` of that part, so the part's own `fallback` applies, which is checked when it is used.
5. **Previews.** In a section preview ([sections §6.2](sections.md#62-endpoints)) no event is ever posted, so a sealed action is encoded with its plain `args`. This is the only place that happens.

**Verification (server).** A handler registered as sealed rejects an event as follows, after the request is parsed and routed ([HTTP §4](http.md#4-events)) and before its `args` are validated against the handler's schema:

1. If `sealed` is missing (a plain `args` request included), is malformed (not `kid.payload.mac`), has an unknown `kid`, doesn't match the recomputed `mac` (compared in constant time), or has a valid MAC over a payload that isn't JSON, isn't an object, lacks `e` or `p` (or has one that isn't a string), has an `a` that isn't an object, or whose `e` isn't the request's `event` or whose `p` isn't the routed path of the request: `400 invalid_seal`. All of them look the same to the caller. (In the body, `sealed` only has to be a string: another type is `400 invalid_request` like any wrongly typed field, [HTTP §4](http.md#4-events).)
2. Otherwise the handler runs with `a` as its args, validated as usual. The request's own `args`, if any, are ignored.

**A `sealed` sent to a handler that isn't registered sealed** is `400 invalid_seal`, in every mode: running the handler with its args missing would hide the mistake.

Verification uses the request's `event` and routed path, never `sectionId` or `state`. There is no expiry, no nonce, and no user binding, so a seal proves that the server chose these args for this event on this path, and not who asked or when. Use `Viewdat-Idempotency-Key` deduplication ([HTTP §5](http.md#5-idempotency-and-retries)) when an event must not run twice.

### 7.3.2 Optimistic ops

`optimistic` lists ops that show what the event is expected to do, applied the moment the user acts. They are a **preview**: the server's response is the truth, and the preview is removed when the request settles, in the same render that applies the response. The server writes them when it renders the action, usually with the same section functions its handler uses, so the client still never decides what an event does.

```jsonc
// Remove a cart row at once; the response replaces the total and confirms
{ "do": "server", "event": "cart.remove", "args": { "sku": "A" }, "concurrencyKey": "remove-A",
  "optimistic": [ { "op": "remove", "id": "item-A", "animate": true } ] }

// A like button: flip it now, send the value it now shows
{ "do": "server", "event": "post.setLike", "args": { "id": 42 }, "send": ["liked-42"], "concurrency": "latest",
  "optimistic": [ { "op": "setState", "values": { "liked-42": { "$state": "liked-42", "not": true } } } ] }
```

- **Ops:** `replace`, `update`, `insert`, `remove`, `move`, `root`, and `setState`. Other ops can't be taken back, so they aren't allowed. Section references are not allowed in them (§9).
- **Applied at dispatch,** after the offline and `drop` checks (an offline or `drop`ped dispatch shows no preview), and before `args` are resolved and `send` keys are read, so the request can send a value the preview set. A dispatch waiting in a queue or a debounce shows its preview while it waits. Previews are applied in dispatch order, each over the ones before it.
- **Resolved once.** `setState` values are resolved when the preview is applied (§4.3), and keep that value when the preview is reapplied. Nodes keep live references.
- **Tolerant.** An op whose target or sibling is missing is skipped, as in a channel batch ([streaming §2.4](streaming.md#24-mapping-batches-to-views)), because the view may have changed since the action was rendered. A preview that is still invalid (a duplicate id, an op that isn't allowed, a limit) is not applied: the client reports `invalid_optimistic` (§12) and sends the event anyway.
- **The confirmed view.** The client keeps the view as the server and the user made it, and shows it with every pending preview applied over it. A batch (an event response, a channel or progressive batch, a local `apply`) is applied to the confirmed view, and the pending previews are then reapplied over the result, in one render. A preview that no longer applies is discarded with an `optimistic_conflict` diagnostic (§12).
- **State the user writes wins.** A local write (a bindable prop, a `setState` or `toggleState` action, a `pending` key, an app action) to a key a pending preview holds takes the key out of every preview, so a preview ending never reverts what the user did since. A batch that sets a key a preview holds changes the confirmed value, which shows when the preview ends.
- **Ending.** When the request succeeds, the preview is removed and the response batch applied, in one render. When it fails, the preview is removed in the same render that applies the error response's ops, if any, and then `onError` runs. A cancelled request (§7.3) removes its preview. A refresh (§6.10) discards every preview: the new document is the confirmed view.

A preview shows only what the server could predict when it rendered the action. What it couldn't (a computed total, a server-chosen id) comes in the response. A preview may insert a temporary node, such as a message being sent: it disappears in the same render that applies the response, which inserts the real one.

### 7.4 Completion

An action "finishes" when its effect has completed. For `server`, that is when the batch has been applied or the request has failed. For `navigate`, it is when navigation has started. App actions may be async, and they finish when their promise settles.

### 7.5 URL allowlist

A server, or content it relays, decides which URLs `openUrl` opens, so a client MUST check every such URL against an **allowlist** before opening it. The check is made centrally in the client, after references are resolved, and covers every URL the client would hand to the platform (browser, `Linking`, system handler). A relative URL is resolved against the client's base URL first, and the platform is handed the resolved URL, the one that was checked.

- **Default:** the schemes `https:`, `mailto:`, and `tel:`. In development (§13), also `http:` URLs whose host is `localhost`, `127.0.0.1`, or `[::1]`.
- **Configuration:** the app replaces the default (in the official client, `createClient({ allowUrls })`). An entry is a scheme (`"https:"`), matching every URL with it, or a URL (`"https://example.com/help/"`), matching the same scheme and host (and port, when the entry names one) at or under its path. The host, port, and path compared MUST be the ones a browser opening the URL would use; a URL the client's own parser may read another way is refused. A function MAY decide instead.
- **A blocked URL** does nothing: no platform call. The client reports a `url_blocked` diagnostic (§12), and the action fails, so the rest of a `sequence` is skipped. `javascript:`, `data:`, `file:`, and `blob:` URLs are never allowed by the default, and an app SHOULD NOT allow them.
- Nothing reaches the platform except through `openUrl`, so nothing bypasses the allowlist.

## 8. Versioning

- **Protocol:** `MAJOR.MINOR`, currently **1.0**. Minor versions only *add* optional fields, ops, or built-in actions. The client advertises its version ([HTTP](http.md#2-headers)), and servers MUST NOT send constructs newer than the client's minor version. A client MUST reject documents with a different major version and accepts any minor of its major.
- **When a construct needs a new minor version.** It depends on who decides to send it:
  - A construct the client **asks for** needs no new version. The client opts in with something the server can see, and a client that doesn't know the construct never asks. A progressive document's `deferred` field is this kind: it is sent only to a client that sent `Accept: application/vnd.viewdat+ndjson` ([streaming §1](streaming.md#1-progressive-documents)).
  - A construct the server would send **unasked** needs a new minor version, because only the version header tells the server what the client understands: a field a client has never heard of could fail its validation.
- **The version of a response** is the server's own current version, in a document's `viewdat` and in the `Viewdat-Protocol` response header, whatever the client advertised. The client's version gates the constructs a server would send unasked and the handlers that need a newer minor (`426 upgrade_required`). A request without `Viewdat-Protocol` counts as 1.0, and minors compare as integers (`1.10` is above `1.9`).
- Minor versions after 1.0 are listed here, with what each one adds.
- **Catalog:** versioned separately and per app ([catalog format](catalog-format.md)). This is how servers avoid sending components a client doesn't have.

## 9. Section references are server-only

Stored or authored documents may contain **section references** (`{ "section": "...", "params": {...} }`). They are expanded by the server before sending ([sections](sections.md)). A section reference MUST NOT appear in anything sent to a client. Clients treat one as an invalid document or batch (`invalid_op`), unless the application has explicitly enabled **source mode** for a locally held document (editors, see below).

**Source mode** (`<ViewdatView document={doc} sectionRefs={{ render }} />`): an application rendering a document it holds locally (never one received from a server) MAY allow section references and supply a renderer for them, such as an editor showing a fetched preview. Ops applied in source mode may insert, move, and remove references like nodes. References are leaves: they have no children and can't be op targets except by `id`.

## 10. Offline

- A client MUST NOT queue server events for later delivery. An event dispatched without connectivity fails immediately, with error code `offline` passed to `onError`.
- Documents with `options.offline: true` MAY be persisted with their latest state, in which the `pending` keys (§7.3) of outstanding dispatches are `false`. Opening such a view offline renders the persisted copy, and the client reports it as stale to the app (so it can show a banner). On reconnect the client `refresh`es it.
- A persisted document with `options.offline: "first"` opens from its copy whenever there is one, online too, so the view shows at once. The client then loads it again at once (with `If-None-Match` when the copy has an `etag`, §10.1), and a changed document replaces the copy by a recovery refresh (§6.10), which carries bound state over. The copy isn't stale: the view is `ready` while it revalidates. Servers use it for views that are the same for everyone or change slowly, where showing the last copy for a moment is better than waiting.
- A client that persists a document also persists the theme resource it names ([§15](#15-themes)), so the view renders with its theme offline.
- Local actions (`setState`, `toggleState`, `apply`, app actions) work offline as usual.

Apps that need offline writes should implement them as app actions with their own durable queue.

### 10.1 Snapshots

A **snapshot** is a view's document as it travels or is stored outside a load: embedded in a server-rendered page, persisted by a client, or bundled with an app. Every one has the same JSON shape (`Snapshot` in the JSON Schema):

| Member | Required | Meaning |
|---|---|---|
| `path` | yes | The view path the document was loaded at. |
| `document` | yes | The document, or `null` for an empty view (§2.1). |
| `etag` | no | The `ETag` it was served with. Present only while neither ops nor state writes (bound input included) have changed the document since, so a client MAY revalidate it with `If-None-Match` ([http §3.1](http.md#31-conditional-loads)). |
| `catalog` | no | `name@version` of the catalog it was rendered for. |
| `locale` | no | The locale it was rendered for. |
| `theme` | no | The theme resource `document.theme` names (§15), so the view opens with its theme without a fetch. A store that keeps themes separately (§10) MAY leave it out. |

A client MUST ignore a snapshot whose `catalog` isn't its own catalog's `name@version`, or whose `locale` isn't its locale. `catalog` may be absent only where the source guarantees it: a page the app's own server rendered for its own client. A client ignores members it doesn't know.

## 11. Limits (recommended defaults)

Clients SHOULD enforce configurable limits. There are two kinds, and they're enforced differently:

**Payload limits** apply to each document or batch as received. A violation makes that document or batch invalid (§6.1) with code `limit_exceeded`. Node counts include every node in the payload (slots and fallbacks too), and depth counts the root of the payload as depth 1:

| Limit | `limit` name | Default |
|---|---|---|
| Payload size (decoded) | `payloadBytes` | 1 MiB |
| Nodes per document or per batch | `nodes` | 10,000 |
| Tree depth | `depth` | 64 |
| Ops per batch | `ops` | 1,000 |

**Live tree limits** apply to the view's tree as it grows through ops, for example an infinite feed:

| Limit | `limit` name | Default | When exceeded |
|---|---|---|---|
| Soft limit | (none) | 10,000 nodes | A diagnostic (`tree_large`) reported once per view. Nothing else changes. |
| Hard limit | `liveTreeNodes` | 50,000 nodes | The batch that would exceed it is invalid (`limit_exceeded`), which triggers a recovery refresh. |

The hard limit protects memory. It isn't something a well-behaved view should reach: long lists should be **windowed** by the server, removing rows far from the viewport and restoring them on demand ([pattern](../docs/guide/interactivity.md#long-feeds-windowing)).

## 12. Diagnostics

Clients report problems to developers through **diagnostics**: a `code`, a message, and optional detail, delivered to the app's diagnostic hook (and the console in development). Diagnostics are for developers, not behavior: a client MUST NOT change how it behaves based on whether anyone listens, and apps MUST NOT parse them for control flow. Clients MAY report codes beyond this table.

| Code | Meaning |
|---|---|
| `invalid_batch` | A batch (from an event response, a channel, or a local `apply`) was rejected (§6.1); the client starts a recovery refresh. |
| `unknown_action` | An action names an app action the client's app doesn't implement (§7.1). |
| `invalid_action` | An action has invalid parameters and was not run (a `navigate` to a URL, for instance, §7.2). |
| `invalid_optimistic` | A `server` action's `optimistic` ops couldn't be applied; the event was sent without a preview (§7.3.2). |
| `optimistic_conflict` | A pending preview no longer applied over the confirmed view after a batch, and was discarded (§7.3.2). |
| `invalid_action_params` | An app action's params failed the catalog's schema for that action. |
| `action_failed` | An app action threw or its promise rejected. |
| `event_rejected` | The server answered an event with `400`: the client sent something the server rejected. |
| `recovery_refresh` | The client began a recovery refresh (§6.10), with the cause. |
| `schema_violation` | Development builds only: an incoming document, batch, or channel message does not match the protocol JSON Schema. Advisory; the client's behavior is unchanged. Detail carries the JSON-pointer paths and messages. |
| `view_error` | A view failed to load or its document was invalid; the view shows its error UI. |
| `refresh_failed` | A refresh failed, and the view keeps showing the document it had. |
| `prefetch_failed` | A document couldn't be prefetched; the view loads as usual when it is opened. |
| `persist_failed` | An offline copy of a view couldn't be read or saved (§10). |
| `unknown_type` | A node's `type` is not in the client's registry (§3.1). |
| `invalid_props` | A node's props failed the component's schema and were rendered best-effort or dropped. |
| `render_error` | A component threw while rendering (for example on a prop of the wrong type); its node shows its `fallback`, or nothing, as one of an unknown type does (§3.1). |
| `no_event_handler` | A `server` action ran in an embedded document with no `onEvent` handler to receive it. |
| `no_navigation` | A `navigate`, `back`, or `openUrl` action ran in a host with no navigation. |
| `refresh_unsupported` | A `refresh` ran in an embedded document, which has no server to reload from. |
| `tree_large` | The live tree passed the soft limit (§11); reported once per view. |
| `appear_unsupported` | A node uses `appear`/`disappear` events but the platform provides no visibility implementation. |
| `url_blocked` | `openUrl` or a theme font file named a URL the allowlist doesn't permit (§7.5, §15.3); nothing was opened or loaded. |
| `invalid_response` | An event response was a 2xx whose body isn't a valid batch (not JSON, or not `{ "ops": [...] }`); the action fails with this code (§7.3). |
| `progressive_error` | A progressive response sent a line that isn't valid JSON or a batch, or broke mid-stream ([streaming §1.2](streaming.md#12-deferred-ids-and-completion)). |
| `progressive_incomplete` | A progressive load ended with deferred ids unresolved; detail lists them ([streaming §1.2](streaming.md#12-deferred-ids-and-completion)). |
| `channel_stream_error` | The channel stream sent something malformed (a message that isn't valid JSON, a batch, or a hello) ([streaming §2.2](streaming.md#22-connection)). |
| `channel_stream_disconnected` | The channel connection dropped or was refused, and the client will reconnect with backoff ([streaming §2.5](streaming.md#25-reconnects-and-recovery-storms)). |
| `channel_stream_unauthorized` | The stream connect was rejected with `401`/`403`; the client waits for the next change of its channel set ([streaming §2.2](streaming.md#22-connection)). |
| `channel_stream_unsupported` | The server has no stream endpoint (`404`), or the client has no streaming transport; channels are off ([streaming §4](streaming.md#4-optional-streaming)). |
| `stream_buffer_limit` | A platform that buffers whole responses (React Native XHR) reached its cap and ended a streamed response: a progressive load ends there, and the channel stream reconnects. |
| `channel_forbidden` | A channel was rejected as `forbidden` and dropped ([streaming §2.2](streaming.md#22-connection)). |
| `channel_error` | A channel was rejected with another code (for example `too_many_channels`, [streaming §2.8](streaming.md#28-limits)), or the client can't request it ([streaming §2.2.1](streaming.md#221-changing-the-channel-set)), and dropped. |
| `theme_failed` | A theme resource couldn't be fetched or isn't a valid theme (§15.3). The view renders with the built-in theme. |
| `theme_override_ignored` | A server theme set values the app doesn't allow it to override; they were ignored (§15.3). Reported once per theme id. |
| `font_unsupported` | A theme names fonts, and the platform has no way to load them (§15.3). |
| `font_failed` | A font file of a theme failed to load; the platform's font is used for it (§15.3). |
| `nested_view_refused` | A nested view (std's `Region`) wasn't loaded: its path isn't a view path, it is inside itself, or it is more than four views deep. |
| `hydration_mismatch` | Web, development builds only: a server-rendered document hydrates under a setup (`initialEnv`, breakpoints, themes, `allowUrls`, registry, route or region) other than the one the server recorded, so its markup may not match. |
| `listener_error` | A listener that the app registered with the client threw. |
| `menu_ignored` | Items or icons of the server's app menu break the app's rules and were dropped. |
| `provider_prop_changed` | Development builds only: a prop that the client library reads once was changed after the start, which has no effect. |

## 13. Development and production modes

Server SDKs and clients run in one of two **modes**. The mode changes how much they check and how much they reveal. It never changes the wire format.

| | Development | Production |
|---|---|---|
| Purpose | Find bugs early, on a developer's machine or in CI. | Serve users. |
| Output problems (too-new for the client's catalog, invalid props, a failing section without a fallback) | The response fails with `500` and a descriptive message ([HTTP §6](http.md#6-errors)). | Stripped or removed, logged, and the rest is sent ([catalog-format §3](catalog-format.md#3-compatibility-rules), [sections §3](sections.md#3-expansion-rules)). |
| Error `message` in responses | Always sent. | Sent only when the status is below 500. A `5xx` carries only `code`, and the details go to the server log ([HTTP §6](http.md#6-errors)). |
| Validation | Full schema validation of output and incoming payloads. | What correctness needs (args, limits). Full validation MAY be sampled. |
| Client | Diagnostics also go to the console; `http:` on localhost passes the URL allowlist (§7.5). | Diagnostics go only to the app's hook. |

- **Selecting the mode (server SDKs).** The environment variable `VIEWDAT_MODE` is `development` or `production`. Surrounding whitespace is trimmed and the rest is matched exactly; an empty value counts as unset, and any other value is a startup error. An app MAY also set the mode in code, which wins over the variable.
- **Unset means production**, in every SDK, so a forgotten variable never exposes development behavior to users. The TypeScript SDK also selects development when `NODE_ENV=development`.
- Every SDK logs the resolved mode, and where it came from, once when the app is created.
- **Clients** take their mode from the build (for example `process.env.NODE_ENV` in bundled JavaScript), so development checks can be compiled out.

## 14. User identity

Several rules depend on *which user* a request is for: the owner of a stream connection ([streaming §2.2](streaming.md#22-connection)), the `user` dimension of `varies` ([streaming §2.1.1](streaming.md#211-published-batches-are-expanded-per-subscriber), [HTTP §7](http.md#7-caching)), and version-function ETags ([HTTP §3.1](http.md#31-conditional-loads)). They all use the user's **identity**, a string derived from the user the app's authentication produced:

1. The app's `identity(user)` function, when it configures one.
2. Otherwise the user's `id`, else its `sub` (a property, or a key of a mapping), as a string.
3. Otherwise the user itself, when it is a string or an integer.
4. Otherwise the request fails with `500 internal`, and the server logs a configuration error that names the `identity` option. This happens in every mode: an identity that changes between requests (a memory address, a serialized token with a timestamp) would break ownership checks and could share one user's cached output with another.

A request without authentication (an app with no `auth` hook, or one that returned no user) is **anonymous**, with identity `""`. A visitor who isn't signed in MUST be anonymous, not a user with a made-up shared id: everyone with one identity counts as one user. Anonymous requests match only each other.

- Identity is resolved **lazily**, only where something uses it: stream admission, the `user` variant of a channel expansion, and a version-function ETag that includes the user. An app whose `auth` returns a user without an identity therefore works until one of those needs it, and that request then fails with rule 4.
- An identity is a non-empty string. `""` is reserved for anonymous requests, so an `identity()` or `id` that yields `""` is a configuration error (rule 4).
- Integer ids (rules 2 and 3) MUST be safe integers (|n| < 2^53), so every SDK derives the same string.

## 15. Themes

A **theme** is a set of design-token values and fonts that a server picks for a view, so an app can change how it looks (a brand, a season, an experiment) without shipping a client. The server names a theme by id. The client fetches the theme from the server ([HTTP §10](http.md#10-theme-endpoint)) and applies as much of it as the app allows. Themes are visual only: they never change which nodes exist.

### 15.1 Choosing a theme

- A document names its theme in `theme` (§2), and the `theme` op changes it (§6.12). An id is 1 to 128 characters from `A-Za-z0-9._@-`.
- A view's **theme id** is `document.theme` when present, otherwise the client's **default theme id** (an option of the client, `createClient({ theme })` in the official one), otherwise none. With none, the app's built-in theme applies.
- When the theme id changes (a different document `theme` on a refresh, a `theme` op), the client switches to the new theme once it has it ([§15.3](#153-client-behavior)).
- Ids are **immutable**. A theme whose content changes gets a new id (`brand@8`), so clients and caches may keep a theme forever by id.

### 15.2 The theme resource

```jsonc
{
  "tokens": { "tone": { "primary": "#1D4ED8", "neutral": "#6B7280" }, "radius": { "md": 12 } },
  "dark":   { "tone": { "primary": "#93C5FD" } },
  "fonts":  { "display": { "family": "Fraunces", "files": { "400": "https://cdn.example.com/fraunces-400.woff2", "700": "https://cdn.example.com/fraunces-700.woff2", "400italic": "https://cdn.example.com/fraunces-400i.woff2" } } }
}
```

| Member | Meaning |
|---|---|
| `tokens` | `{ group: { value: <any JSON> } }`: values for the catalog's token groups, used in light mode and as the default. The `breakpoint` group is not among them: breakpoint widths are client configuration (§4.4). |
| `dark` | The same shape: overrides used while the color scheme is `dark`. A value it lacks keeps its `tokens` value. |
| `fonts` | `{ name: { "family": string, "files": { "<weight>[italic]": url } } }`. `name` is free-form (the app's components refer to it). `family` is the font family name. Each key of `files` is a weight, `100` to `900` in hundreds, optionally followed by `italic` (`"400"`, `"700italic"`), and at least one file is required. Each url is an absolute `https:` URL. |

All members are optional, and an empty `{}` is a valid theme. Token values are app-defined JSON that the app's own components interpret, as they do the values of its built-in theme. The resource is JSON, in canonical encoding: a server omits an empty `tokens`, `dark`, or `fonts`.

**Validation (server SDK).** In development mode an SDK checks a theme before serving it and fails the request with `500 invalid_output` ([HTTP §10](http.md#10-theme-endpoint)) when a group in `tokens` or `dark` isn't a token group of the catalog or is `breakpoint`, a value in it isn't a value of that group (whatever its `since`), or a font url isn't an absolute `https:` URL. Production does not check.

### 15.3 Client behavior

- **Fetch.** When a view's theme id is not in the client's cache, the client fetches it (`GET {baseUrl}/_viewdat/themes/{id}`). Themes are cached in memory by id and kept for the life of the client ([§10](#10-offline) covers offline).
- **Loading.** A view whose **document** names an uncached theme stays in its loading state until the theme arrives or **2 seconds** pass. After 2 seconds it renders with the built-in theme and switches when the theme arrives. A view that is already showing (a refresh, a `theme` op) keeps its current theme until the new one arrives, and then switches.
- **Failure.** A fetch that fails, a `404 unknown_theme`, or a body that isn't a valid theme (§15.2) is reported as `theme_failed`. The view renders with the built-in theme. A failure is not cached: the next time a document or op names the id, the client tries again.
- **What a server theme may change.** The app decides which token groups, or single tokens of a group, a server theme may override (the same for `tokens` and `dark`), and whether it may set fonts (in the official client, `defineTheme(..., { serverOverridable })`). By default nothing is overridable, and a server theme is ignored altogether. `breakpoint` is never overridable. Anything the app doesn't allow is ignored, and the client reports `theme_override_ignored` once per theme id. What is allowed overlays the built-in theme, and `dark` values apply while the color scheme is `dark`.
- **Fonts.** Each font file URL is checked against the URL allowlist ([§7.5](#75-url-allowlist)) before it is loaded, and a URL it refuses isn't loaded (`url_blocked`). A client that can't load fonts reports `font_unsupported` once per theme id and keeps the platform's fonts. A font file that fails to load is reported as `font_failed`, and text in that font keeps the fallback. A client loads a font only when the app allows fonts to be overridden.
- **Text sizes** in a server theme are base sizes. An app that scales type with the user's settings scales them too.
