# Viewdat Protocol: Section References

**Status:** Stable · Applies to **server SDKs** (clients never see section references)

A **section reference** is a placeholder in a stored or authored document that names a server-side function. Before a document or op is sent to a client, the server SDK **expands** every reference by calling that function and putting its output in place.

This is how documents that live as data (editor-built pages, CMS content, hand-written JSON) get dynamic content without a binding or template language. Layout is data, and anything dynamic is code.

## 1. Shape

```jsonc
{
  "section": "recommendedProducts",       // REQUIRED; a registered section name
  "params": { "limit": 8 },               // optional; JSON, validated by the section's schema
  "id": "home-recs",                      // optional; becomes the output's id if it has none
  "fallback": { "type": "Text", "props": { "text": "" } }   // optional; wire Node used if expansion fails
}
```

A section reference may appear anywhere a Node may appear in a **source document** (`root`, `children`, `slots`, `fallback`) and in source ops (`replace.node`, `insert.nodes`). It has no `type` field. That's how it is told apart from a Node.

**Sealing.** A `server` action in a source document or a source op MAY carry `"seal": true`. Expansion turns its `args` into a `sealed` for the client's request ([protocol §7.3.1](protocol.md#731-sealed-args)) and removes `seal`: it never reaches the wire. Like a section reference, it exists only in sources.

Section references are **not** allowed inside an action's `apply.ops` or a `server` action's `optimistic` ops ([protocol §7.2](protocol.md#72-built-in-actions), [§7.3.2](protocol.md#732-optimistic-ops)). The client applies those ops locally, so there's no request in which to expand them. Server SDKs MUST reject a section reference there when encoding (in production as well as development). To show a section's output optimistically, render it on the server and put the resulting nodes in the op.

Section names use `camelCase` or dotted `namespace.name`.

## 2. Registering sections

```ts
app.section("recommendedProducts", {
  params: z.object({ limit: z.number().int().min(1).max(24).default(8) }),
  meta: { label: "Recommended products", category: "Commerce", icon: "sparkles" },
  render: async (ctx, { limit }) => ProductCarousel(await recs.for(ctx.user, limit)),
});
```

```python
@app.section("recommendedProducts", meta={"label": "Recommended products"})
async def recommended_products(ctx, params: RecParams):
    return product_carousel(await recs.for_user(ctx.user, params.limit))
```

A section's `render` returns **one Node**, or nothing (`null`, `None`) to show nothing, which is not a failure: the reference is left out and its `fallback` isn't used. A document whose root reference shows nothing is empty (protocol §2.1), and an op's reference that shows nothing takes away what was there: a `replace` becomes `{ "op": "remove", "id": ..., "ifExists": true }`, and a `root` op's node becomes `null`. It receives the same request context as views and events: user, client info, locale, time zone. When it's expanded for a channel subscriber, that context comes from the subscriber's stream connection ([streaming §2.1.1](streaming.md#211-published-batches-are-expanded-per-subscriber)).

A section MAY declare which parts of the context its output depends on, with `varies` (any of `"locale"`, `"timezone"`, `"catalog"`, `"platform"`, `"user"`; the default is all of them). SDKs use it to cache channel expansions. Declaring less than the output really depends on is a bug: subscribers would receive another variant's output. SDKs SHOULD catch it in development, as they do for views (`undeclared_varies`, [HTTP §7](http.md#7-caching)).

```ts
app.section("orderStatus", {
  params: z.object({ orderId: z.string() }),
  varies: ["locale", "timezone"],          // same for every user who can see this order
  render: async (ctx, { orderId }) => OrderStatus(await orders.get(orderId), ctx.client.locale),
});
```

### 2.1 Performance of channel sections

A section published on a channel is rendered by the stream tier once per subscriber **variant** ([streaming §2.1.1](streaming.md#211-published-batches-are-expanded-per-subscriber)), and `varies` decides how many variants there are. The default (`varies` everything, including `user`) is always correct, and it's also the most expensive: one publish to a channel with 5,000 subscribers means 5,000 renders. Two practices keep channel publishing cheap:

1. **Declare `varies` precisely.** Most channel sections vary on `locale` and `timezone` only. Include `user` only if the output really differs per user (and then consider whether that content belongs on a per-user channel).
2. **Render from params, not the database.** The publisher usually already holds the data it's announcing. Pass it in `params` (`{ section: "orderStatus", params: { status: "shipped", eta: "2026-12-01T15:00:00Z" } }`) so `render` is a pure function of params and context. Expansion then never queries your database, however many variants there are.

SDKs MUST count renders per publish and, in development, warn when one publish renders more than a configurable threshold (default 50). In production they expose it as a metric (`viewdat_channel_renders_per_publish`).

## 3. Expansion rules

1. SDKs expand references in documents returned by views, ops returned by events, batches published to channels, and progressive (deferred) output. Channel batches are expanded **once per subscriber variant**, by the server process holding each connection, not by the publisher ([streaming §2.1.1](streaming.md#211-published-batches-are-expanded-per-subscriber)).
2. Sibling references are expanded **concurrently**. The output order matches the source order.
3. Output may contain further references, which are expanded recursively up to a depth of **8**: a reference in the source is depth 1, a reference in its output depth 2, and so on. A reference at depth 9 is an expansion error (`section_depth_exceeded`).
4. **id:** if the reference has an `id` and the output root has none, the output inherits it. If both have ids, the output's id wins, and in development the SDK warns that the reference id was ignored. When the reference (or a defer) is the node of a `replace` op, the output root gets the op's `id` instead, whatever id it has itself (with the same warning): a client refuses a `replace` whose node has another id. A deferred part's output gets the defer's `id` in the same way ([streaming §1.3](streaming.md#13-deferred-parts-in-the-sdks)).
5. **Errors**, each with a code: unknown section (`unknown_section`), invalid params (`invalid_params`), render throws (`render_failed`), depth exceeded (`section_depth_exceeded`):
   - If `fallback` is present, it is used, and the error is logged.
   - Otherwise, in development the whole response fails with a descriptive error. In production the reference is removed (the node is omitted) and the error is logged.
6. Catalog-version validation ([catalog-format §3](catalog-format.md#3-compatibility-rules)) runs **after** expansion, on the final wire tree.
7. Expansion never reaches the client. A reference in a response is an SDK bug, and clients reject it ([protocol §9](protocol.md#9-section-references-are-server-only)).
8. In development mode, and in the whole-document preview, an expanded section's root node carries `$src` ([§3.1](#31-source-mapping)).

### 3.1 Source mapping

In **development mode**, and always in the **whole-document preview** ([§6.3](#63-whole-document-preview)), an SDK adds `$src` ([protocol §3.3](protocol.md#33-source-mapping)) to the root node of each section expansion it makes:

```json
{ "type": "Stack", "id": "home-recs", "children": [ ... ], "$src": { "section": "recommendedProducts", "ref": "home-recs", "path": "root.children.2" } }
```

- **`section`** is the name of the section whose output this is. **`ref`** is the `id` of the reference, and is left out when the reference had none (it is the reference's own `id`, even when the output has an id of its own, rule 4).
- **`path`** locates the reference: object keys and array indexes, joined by `.`.
  - For a reference in the **source document**, the path starts with the document's own members. A reference in `root` is `root`, the third child of the root is `root.children.2`, the first node of a slot named `footer` is `root.slots.footer.0`, and a reference in a node's `fallback` is `root.children.2.fallback`. Indexes are those of the **source**, so an earlier reference that was omitted or replaced by a fallback doesn't shift the ones after it.
  - For a **nested** reference, which is in the output of another section, the path is relative to the root of that output, without a leading `root`: `children.0`, `slots.footer.1`, or the empty string when the output of the section is itself a reference.
- **Where it is added.** Only for references found in a source **document**, and references nested in the output of those. It is not added for: production output (outside the preview), event-response ops, published channel batches, the output of a deferred part ([streaming §1.3](streaming.md#13-deferred-parts-in-the-sdks)), a section preview ([§6.2](#62-endpoints)), a section called with `ctx.section()` outside any source reference, or a `fallback` used because an expansion failed.
- **Overwriting.** Each expansion sets `$src` on its output root, replacing one that was already there. When the output of a section is itself a reference (path `""`), the node therefore ends up with the `$src` of the outer reference: the outermost expansion wins.
- **Dropped from sources.** A `$src` on a node of the source document, or of a section's output, is removed before anything else happens. Production output never contains a `$src`, whatever the stored sources hold.
- **No other effect.** `$src` does not change ids, sealing, the `sectionId` stamped on actions, or the order of anything. It is part of the response, so it is part of the ETag.

## 4. Re-rendering a section

Event handlers and channel publishers re-render a section by returning a reference in an op. The SDK expands it:

```ts
return [ops.replace({ section: "recommendedProducts", params: { limit: 8 }, id: "home-recs" })];
// or, equivalently, with the helper:
return [ops.replace(await ctx.section("recommendedProducts", { limit: 8 }, { id: "home-recs" }))];
```

The two are the same as long as the output has no id of its own. When it has one, the reference still replaces `home-recs` (rule 4), but the node that `ctx.section()` returned replaces the node with its own id. Give the id to `ops.replace` itself, or, for a section that shows a platform's view (§8), to a node of your own around it.

## 5. Global events

A section can appear on any view, including editor-built ones, so its events can't depend on the view's path. They are **global events**, registered by name alone with `app.event` (the name comes first) and routed on any path ([HTTP §4](http.md#4-events)). A global event isn't linked to any section.

```ts
app.event("recs.dismiss", {
  args: z.object({ sku: z.string() }),
  handler: async (ctx, { sku }) => {
    await recs.dismiss(ctx.user, sku);
    return [ops.remove(`${ctx.sectionId}-rec-${sku}`, { animate: true, ifExists: true })];
  },
});
```

Global event names MUST be namespaced (contain a `.`), and SDKs reject duplicate registrations at startup. View events are registered with their view and routed by `(path, event)` first.

**Ids inside sections:** a section can appear more than once on a view, so ids it generates SHOULD be derived from the reference's `id`, available during render as `ctx.sectionId`: for example `` `${ctx.sectionId}-rec-${sku}` ``. SDKs detect duplicate ids after expansion in development.

**Getting the section id back in an event.** The server is stateless, so a handler can't remember which instance of a section sent an event. The action carries it instead:

1. While expanding a reference, the SDK sets `sectionId` on every `server` action in the output that doesn't already have one, to the id of the reference being expanded (the innermost one, for nested references). A reference without an `id` sets nothing.
2. The client sends `sectionId` back unchanged in the event request ([HTTP §4](http.md#4-events)).
3. The SDK exposes it to the handler as `ctx.sectionId`, so a handler can address the ids its section generated.

`sectionId` is untrusted input like `args`. Handlers use it only to build ids for ops, never to make authorization decisions.

## 6. Section manifest (for editors)

**Status:** Normative. Everything here is optional and off by default: an app that never enables the endpoints, and a build that never exports a manifest, is unaffected.

SDKs can describe the registered sections as JSON, so editors can offer them in a palette, generate parameter forms, and render live previews.

### 6.1 The manifest

```json
{
  "sections": {
    "recommendedProducts": {
      "meta": { "category": "Commerce", "icon": "sparkles", "label": "Recommended products" },
      "params": { "properties": { "limit": { "default": 8, "maximum": 24, "minimum": 1, "type": "integer" } }, "type": "object" }
    }
  }
}
```

- The manifest is an object with one member, `sections`, which maps each registered section name to `{ "params": JSONSchema, "meta"?: object }`. A section with no `meta` has no `meta` member. Events (global or not) and `varies` aren't part of it: the manifest describes sections only.
- `params` is a JSON Schema (draft 2020-12) of `type: "object"` that describes the section's `params`, as produced by the SDK's own schema library (Zod, Pydantic, `schemars`). Beyond `type`, `properties`, `required`, `minimum`, `maximum`, `default`, `enum`, and `items`, it holds whatever keywords that library emits, so consumers MUST ignore keywords they don't know. A section that declares no params has `{ "type": "object" }`.
- `meta` is the free-form object given when the section was registered ([§2](#2-registering-sections)), unchanged.
- The manifest is written as **compact JSON with the keys of every object sorted** (section names included). The same SDK and section set therefore always give the same bytes, so an exported file diffs cleanly and can be checked into a repository. The bytes aren't guaranteed to be the same across SDKs, because the `params` schemas come from different libraries.

Two ways to get it, both returning the same document:

```
viewdat sections export --app <module>              # build time (TypeScript); SDKs offer an equivalent
GET {baseUrl}/_viewdat/sections                     # runtime
```

The build-time commands are SDK tooling, and their invocation isn't part of the protocol. The runtime endpoint is.

### 6.2 Endpoints

```
GET  {baseUrl}/_viewdat/sections
→ 200 { "sections": { ... } }

POST {baseUrl}/_viewdat/sections/{name}/preview
Content-Type: application/json
Viewdat-Protocol: 1.0

{ "params": { "limit": 4 } }
→ 200 { "node": { /* Node */ } }
```

**Off by default, and authorized.** An app enables both endpoints with the app's section endpoints option, which is the `authorize(ctx)` function itself (TypeScript `authorizePreview: authorize`, Python `authorize_preview=authorize`, Rust `.authorize_preview(authorize)`). Enabling them without one is a startup error, so there is no way to publish the endpoints unauthenticated by accident. Both are served by the request tier ([streaming §2.7](streaming.md#27-deployment)), and responses carry `Cache-Control: no-store`. The manifest's `Content-Type` is `application/json`, because it isn't a Viewdat document.

**Checks, in this order.** The first that fails answers, so nothing about a section is revealed before `authorize` has passed:

1. Endpoints disabled (the default): `404 not_found`, exactly like a path that doesn't exist, whatever the method and headers.
2. A method other than the one listed (`GET` for the manifest, `POST` for a preview): `405 method_not_allowed` with `Allow`.
3. The app's authentication: `401 unauthorized` when its `auth` hook fails.
4. `authorize(ctx)`, with the request context (user and client info): a denial is `403 forbidden`.
5. For a preview, the envelope of an event request: `Viewdat-Protocol` missing (`400 missing_protocol`), then a `Content-Type` that isn't `application/json` (`415`), then a body over the limit (`413`), then a body that isn't an object with an optional `params` object (`400 invalid_request`).
6. An unknown `{name}` (percent-decoded): `404 not_found`.
7. `params` (`{}` when absent) that fail the section's schema: `400 invalid_params`.

**Preview rendering.** A preview renders the section as if the reference `{ "section": name, "params": params }` appeared in a document served to this request. The **request's context** is used (user, locale, time zone, platform, catalog), and the output is expanded under the [expansion rules](#3-expansion-rules): nested references are expanded, with their fallbacks and depth limit. The reference has no `id`, so no `sectionId` is stamped on actions. A preview never seals: a `seal: true` action keeps its plain `args` ([protocol §7.3.1](protocol.md#731-sealed-args)). The response is `{ "node": <the expanded Node> }`, canonical like any document node.

If the previewed section itself fails (`render_failed`, `section_depth_exceeded`), there is no fallback to use, so the response is `500` with that code: always, in development and production alike (there is no node to omit). Like every error it follows the production message rules: the message is sent only in development ([HTTP §6](http.md#6-errors)). A nested reference that fails is handled by §3, as in any document. The catalog check ([catalog-format §3](catalog-format.md#3-compatibility-rules)) is made against the request's `Viewdat-Catalog`, like for any view.

### 6.3 Whole-document preview

```
POST {baseUrl}/_viewdat/preview
Content-Type: application/json
Viewdat-Protocol: 1.0

{ "document": { "path": "/home", "root": { "type": "Stack", "children": [ { "section": "recommendedProducts", "params": { "limit": 4 } } ] } } }
→ 200 { "document": { "viewdat": "1.0", "path": "/home", "root": { ... } } }
```

An editor that holds a **source document** (references and all) can ask the server to expand the whole of it at once, instead of previewing each section.

**Enabled as the section endpoints are** ([§6.2](#62-endpoints)): by the same option, with the same startup error when it has no `authorize`. It is served by the request tier, and responses carry `Cache-Control: no-store` and `Content-Type: application/json`.

**Checks, in this order:**

1. Endpoints disabled: `404 not_found`.
2. A method other than `POST`: `405 method_not_allowed`.
3. The app's authentication: `401 unauthorized`.
4. `authorize(ctx)`: `403 forbidden`.
5. The envelope: `Viewdat-Protocol` missing (`400 missing_protocol`), a `Content-Type` that isn't `application/json` (`415`), a body over the limit (`413`), then a body that isn't a JSON object with an object `document` and no other members (`400 invalid_request`).
6. A `document` that isn't a usable source document: `path` missing or not a string starting with `/`, or `root` missing, or neither `null` (an empty document, [protocol §2.1](protocol.md#21-empty-views)) nor an object that has a string `type` (a node) or a string `section` (a reference): `400 invalid_request`. Anything deeper (a malformed node, an unknown component) is the output's problem, as for any document.

**Rendering.** The document is expanded as if a view had returned it, with the **request's context** (user, locale, time zone, platform, catalog from the headers) and under the [expansion rules](#3-expansion-rules): nested references, fallbacks, and the depth limit all apply, and the mode decides what a failing reference without a fallback does (development: the response fails with that section's error, `500`, like a view load; production: the node is omitted). The catalog check ([catalog-format §3](catalog-format.md#3-compatibility-rules)) is made against the request's `Viewdat-Catalog`, as for a view (a different catalog name is `400 catalog_mismatch`). The following differ from a view load:

- **`$src` is always added** ([§3.1](#31-source-mapping)), in production as well.
- **Nothing is sealed**: a `seal: true` action keeps its plain `args`, as in a section preview ([protocol §7.3.1](protocol.md#731-sealed-args)).
- The response's `viewdat` is the server's protocol version, the document is in canonical encoding, and the document's other members (`state`, `channels`, `meta`, `options`, `theme`) are passed through. There is no `ETag`, and no `304`.
- There is no context override in the body: an editor sets the headers it wants to preview with.

## 7. Conformance

The `expand` fixture kind ([conformance](conformance/README.md)) provides a source document, stubbed section outputs, and the expected wire document, covering id inheritance, recursion, fallback, and ordering. The `http` fixtures cover `seal: true` and the endpoints of §6, including the whole-document preview. `expand` fixtures in development mode show `$src` (§3.1), and production fixtures show none.

## 8. Remote sections

**Status:** Normative for SDKs that offer it. Clients see nothing new: a remote section is ordinary output.

A **remote section** is a section whose output is a view of another Viewdat server, the **platform**, loaded by this server, the **host**, server to server. The visitor's client talks only to the host. The host registers each platform under a **namespace** (`^[a-z][a-z0-9-]*$`, e.g. `acme`) with the platform's base URL and the catalog part the platform's catalog is ([catalog-format §4](catalog-format.md#4-multiple-catalogs)).

A **platform path** is a path the host may append to the platform's base URL: it has at most 2,048 bytes; starts with a single `/`; holds no `#`, `\`, or control character; and no segment of it, after percent-decoding, is `.` or `..` (a query after `?` is not checked). Every path the host sends a request to is one, so the visitor's credentials for the platform (§8.5) never leave its base URL.

### 8.1 Loading

A section's `render` loads a platform view with the remote's `view(ctx, path)`, where `path` is a platform path, which sends `GET {platform base URL}{path}` with:

- `Viewdat-Protocol`, `Viewdat-Platform`, `Viewdat-App-Version`, `Viewdat-Locale`, and `Viewdat-Timezone` from the visitor's request, `Accept: application/vnd.viewdat+json` (never a progressive response), and the headers of the remote's `headers(ctx)` hook (identity, [§8.5](#85-identity)).
- `Viewdat-Catalog: {part}@{N}`, where `N` is the part version the visitor's catalog version contains. When it contains none, nothing is loaded, the section shows nothing, and the host's response varies on `catalog`.

The answer becomes the section's output:

- **`200`:** the document's `root`, rewritten (§8.2), becomes the output. The document's `path`, when present, must be a platform path: it is where the view's actions post (§8.3). Its `state` and `channels`, rewritten, join the host's response: a document's `state` (the host's own keys win) and `channels`, or, in ops (an event's answer, a published batch, a deferred part), a `setState` and one `subscribe` per channel after the section's op. Its `meta`, `theme`, and `options` are not used: the host's own apply.
- **`204`, or a document with a `null` root:** the section shows nothing ([§2](#2-registering-sections)).
- **Anything else** (a redirect, which is not followed; another status; a body that isn't a document; a document whose `path` isn't a platform path; a timeout, default 10 s): the render fails with `remote_failed`, and the reference's `fallback` applies ([§3](#3-expansion-rules)).

**Caching.** The host's response is no more shareable than the platform's answer: when that answer has `Cache-Control: no-store`, the host's response is `no-store`; when it is `private`, the host's response varies on `user`; the host's `max-age` is at most the platform's (`no-cache` or none counting as 0); and each header the answer's `Vary` names adds its dimension to the host's: `Viewdat-Locale`, `Viewdat-Timezone`, `Viewdat-Platform`, and `Viewdat-Catalog` theirs, `Authorization` and `Cookie` `user`. Any other header that the host sent with its request (one of its own, or `Viewdat-App-Version`; not `Viewdat-Protocol` or `Accept`) also adds `user`, and `Vary: *` makes the host's response `no-store`. When the platform's limit is 0, the host's response carries no `Cache-Control`, so it is revalidated as the platform's is. The same applies to a channel batch rendered for subscribers (streaming §2.2): one that shows a `no-store` or `private` answer is rendered for each subscriber, and visitors without a user on the host each count as one, since the platform may tell them apart. A view with a `version` function ([HTTP §3.1](http.md#31-conditional-loads)) that shows a remote section MUST fold the platform's content into its version, and a `304` its version answers carries no `Cache-Control`, since the platform's limits aren't known then. In a progressive response, the caching of a remote section inside a deferred part can't change the headers, which went out with the first line: such a view declares its caching itself.

### 8.2 Rewriting

The platform's ids, state keys, event names, and channels are its own, so the host puts them in the namespace `ns` before they reach the client, and takes them out on the way back. Rewriting with namespace `ns` and platform path `p` (the platform document's `path`) is:

| Where | Rewrite |
|---|---|
| Node `id` | `ns/id` |
| `{ "$state": k }` anywhere a Value is (props, `visible`, action args and params, `setState` values), and inside `$literal` too | `{ "$state": "ns/k" }` |
| An object with a string `do` anywhere a Value is (a link in rich text, an app action's callback), and inside `$literal` too; not inside a `server` action's `args`, which are data that goes back to the platform | rewritten as an action |
| Document `state`, `setState` op and action `values` | each key `k` → `ns/k`, each value rewritten as a Value (in a document's `state`, plain JSON or a `$literal`) |
| Document `channels`, `subscribe` / `unsubscribe` `channel` | `ns/channel` |
| `server` action | `event` → `ns/event`; `send` list keys and `pending` → `ns/key`; `sectionId` → `p`, or `p#sid` when the action had `sectionId: sid`; `optimistic` ops and `onError` rewritten; `sealed` unchanged |
| `toggleState` `key`, `refresh` `keep` keys | `ns/key` |
| `apply` `ops`, `sequence` `actions` | rewritten |
| `replace`, `update`, `remove`, `move` `id`; `insert` and `move` `parent` and `at.before` / `at.after` | `ns/id` |
| `update` `props`, `on`, `visible` | rewritten as above (a `null` stays `null`) |
| `meta`, `theme`, and `root` ops | dropped: the host owns the view (a platform composed this way gives its root an `id` and targets it) |
| `navigate`, `back`, `openUrl`, app actions | unchanged, apart from Values |

A literal's content is rewritten because it may still be read as a reference: a client resolves an action held in a prop when it renders the prop, which unwraps its literals, and again when it dispatches the action.

Only the members this protocol defines for a node or an op are kept (`$src` is removed): one the host doesn't know was never rewritten, and a member such as `do` on an op could make another reader take it for something else. A platform's output is wire output: anything in its tree that isn't a node (an object without a `type`, such as a section reference or a defer) is dropped, with a `replace` op that holds one, so platform output can never have the host render the host's own sections. A `seal` member of a `server` action (an instruction to the server that writes the action, never part of its output) is removed, so the host never seals for a platform. Everything else (`type`, `fallback`, slots, children, `once`, `concurrency`, `concurrencyKey`, `debounce`, `animate`, `ifExists`, `slot`) is kept, recursively. The `encode` rules of the host then apply to the result as to any output, against the host's catalog at the visitor's version.

**Malformed output is refused.** The table applies only to output shaped as the protocol says, so output that isn't MUST be refused rather than kept as it came:

- a node's `props`, `on`, or `slots` that isn't an object, or `children` or a slot that isn't a list; a handler that isn't an action (`null` only in an `update`);
- an action that isn't an object with a string `do`, or lacks the field its kind is about (`event`, `values`, `key`, `to`, `url`, `ops`, `actions`); in a Value, an object whose `do` is an object or a list, which could resolve to a string;
- a name (id, event, key, channel) that isn't a string; `channels` that isn't a list, or a channel that is empty or, as `ns/{channel}`, not a channel name (streaming §2.1); `ops`, `actions`, `optimistic`, `keep`, or `nodes` that isn't a list; `at` in another form than §6.4's;
- a member that is kept as it is with a value of another type than its own (`sealed`, `concurrency`, `concurrencyKey`, `sectionId`, `slot`: a string; `debounce`, `within`: a number; `once`, `ifExists`: a boolean), since a reference there would be resolved with the prop around it;
- outside `$literal`, an object with a `$` key that isn't a reference or a literal exactly as [protocol §4](protocol.md#4-values-and-references) defines them (`$literal` alone; `$state`, a string, with `eq` and `not`; `$env`, a string, with `eq`, `not`, and `min`), inside it a `$state` that isn't a string, and a `$` key in `props`, `on`, `slots`, or an action;
- an unknown op, a `run` op that sends an event (protocol §6.9), or an op `optimistic` doesn't allow;
- what a client would refuse the whole page for: a reference in a value of a document's `state`, as it came or once rewritten (a key of an action's `values` named `$literal` is an ordinary member once it is in the namespace, and what it held is then read; a state key named `$literal` or `__proto__` is a key like any other), or an id used twice in its tree;
- more than the limits below;
- a document or an op whose objects and lists nest more than 120 deep, or a string that isn't valid Unicode (a lone surrogate), when the host's language can't carry it.

A document or a `2xx` batch that holds any of these is `remote_failed` (so a section's `fallback` applies, and the rest of the page is unharmed), a forwarded batch (§8.4) is `400 invalid_request`, and in an error answer the malformed ops are left out. Rewriting copies only the members the JSON has: a `__proto__` key is never more than a member, whatever the language.

**Limits.** A client refuses a whole document or batch past its own limits ([protocol §11](protocol.md#11-limits-recommended-defaults)), and a page has one stream for all its channels, so a host MUST refuse platform output that doesn't leave it room:

| Limit | Holds for |
|---|---|
| 7,500 nodes, and 786,432 bytes of JSON once rewritten (a document counts as `{"root":…,"state":…,"channels":…}`, ops as their list) | all the platform documents loaded for one response together; the ops of one answer or batch |
| 50 different channels, and 4,096 bytes of their names percent-encoded | the same |
| 32 levels of nodes (children, slots, and fallbacks each count one), half of what a client takes | one document, or one node of an op |
| 1,000 ops | one answer or batch |

A document that would take a response past a limit is refused, and leaves the room it would have taken to the other sections. The rewriting itself MUST be bounded too: a platform path (at most 2,048 bytes) is copied into every action, so a small document could otherwise become a huge one.

**Ids.** Ids are namespaced per platform, not per placement, so the same platform view shown twice in one response would give duplicate ids. The output of a section (or a deferred part) that holds an id `ns/…` which other output of the response already shows is refused with `remote_failed`, so its `fallback` applies. What counts is what is shown: an answer that was loaded and not used, or whose section then failed, takes no ids, and an output that replaces a node (rule 4), or inherits its reference's id, is counted with the id it gets. Two cases have no fallback of their own, or no fixed order:

- **Nodes the host wrote itself**, with a platform's view among them (what `ctx.section()` returned, put in a document or an op by a view or a handler). They take their ids before any reference is expanded, and one that comes a second time is removed from its node, with an error in the log. The ops of a batch count in their order: an op that removes or replaces a node frees the ids in it for the ops after it.
- **Deferred parts** take their ids after the whole document has, however fast they are. A part may use the ids of the placeholder it replaces, and no other part may until that part is sent. A part that isn't shown (its placeholder was left out, or the client's version can't show it) takes none. In a plain JSON response the parts are put in the document as any section is, so they take their ids like one.

To show a view twice, register the platform a second time under another namespace.

The output's own id wins over the reference's ([§3](#3-expansion-rules), rule 4), so a host that updates a remote section by id gives that id to a node of its own around it.

### 8.3 Events

An event whose name starts with `ns/` for a registered remote is the platform's. After the host authenticates the visitor (HTTP §4's order), it forwards the event instead of handling it:

1. **Where.** The request's `sectionId` is `p` or `p#sid`, where `p` is a platform path; otherwise, or without a `sectionId`, the event is `400 invalid_request`. When the visitor's catalog version contains no version of the platform's part (§8.1), the event is `400 unknown_event`. The host posts to `{platform base URL}{p}`.
2. **What.** `{ "event": <the name without "ns/">, "args" or "sealed" (unchanged), "state": <the sent keys that start with "ns/", without it>, "sectionId": sid (when present) }`, with the headers of §8.1, `Content-Type: application/json`, and the visitor's `Viewdat-Idempotency-Key`, so the platform deduplicates retries.
3. **The answer.** A `2xx` batch is rewritten with `p` and answered as the host's own. A non-2xx answer is answered with its error body's code and message (`http_{status}` and a generic message without one), its `ops` rewritten (none of them when together they are past a limit of §8.2), and a status that says nothing about the host itself: `400`, `404`, `409`, `422`, `429`, and `503` as they are, any other `4xx` as `422`, and the rest as `502`. A client takes a `403` or a `426` to be about its session with the host or its own version, which a platform has no say in. A `401` refuses the host's credentials, not the visitor's, and is `502 remote_failed`. No answer, a redirect, a body that isn't JSON, or a `2xx` that isn't a batch is `502 remote_failed`.

A sealed action is passed through unopened: the seal binds the platform's event and path, which is where the host posts it ([protocol §7.3.1](protocol.md#731-sealed-args)). The host never runs its own handlers or idempotency store for a forwarded event.

### 8.4 Channels

A platform's channel batches reach the host's visitors through the host's own stream connection. The platform **forwards** each batch it publishes on a channel the host takes, by posting it to the host:

```
POST {host base URL}/_viewdat/remote/{ns}/publish
Content-Type: application/json
Viewdat-Signature: t=1766000000,k=k1,v1=<base64url HMAC-SHA256 of "{t}.{body}">

{ "channel": "menu:store-5", "ops": [ ... ], "path": "/menu/store-5" }
```

- The platform expands the batch's section references once, with a context that has no user, and encodes it for its own catalog version. `path` (optional, default `/`) is the platform path its actions post to.
- The host reads the body within its request body limit (`413 payload_too_large` past it), checks the signature with the remote's keys (any of them, by `k`) and that `t` is within 300 seconds of its clock, else `401 invalid_signature`; checks the body is `{ channel, ops, path? }` with `path`, when present, a platform path and `ns/{channel}` a channel name, else `400 invalid_request`; rewrites the ops with `ns` and `path` (§8.2); publishes them on its own channel `ns/{channel}`; and answers `204`. Its stream tier then encodes them per subscriber, as for any batch.
- The keys follow the rule for seal keys ([protocol §7.3.1](protocol.md#731-sealed-args)): a `kid` is 1 to 32 characters from `A-Za-z0-9_-`, a secret is at least 32 bytes (UTF-8) of high-entropy text, and a remote's `kid`s are all different. Anything else is a startup error, on the platform and on the host: with an empty secret, anybody could sign a batch. A remote without keys takes no batches.
- The signature doesn't stop a captured batch from being posted again within the window. Batches a platform forwards are best made safe to apply twice (`update`, `replace`, `setState`, `remove` with `ifExists`), as reconnects may also deliver them more than once.
- The platform posts the batches of one channel to a host one at a time, in the order it published them, so a later one never arrives first. A batch that can't be posted within its timeout, the time it waited included, is dropped and logged.
- Subscribing to `ns/{channel}` is authorized by the host's channel rules like any channel: a remote's channels are refused until the host registers a pattern for them.

### 8.5 Identity

Viewdat defines no token format. The remote's `headers(ctx)` hook adds what the platform's `auth` reads, typically a short-lived token the host mints for the visitor with the platform as its audience. The platform authorizes forwarded requests as it does any request, and its `varies` and caching decide what the host's response may share (§8.1).
