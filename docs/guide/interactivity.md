# Interactivity: State, Actions, Server Events, and Ops

This guide explains how a Viewdat view responds to users. The normative details are in [the protocol](../../spec/protocol.md).

## The three layers

| Layer | Where it runs | Examples | Latency |
|---|---|---|---|
| **Local built-ins** | Client, fixed set | `setState`, `toggleState`, `apply`, `navigate` | Instant |
| **App actions** | Client, code compiled into the app | `toast.show`, `haptics.impact`, `share.open`, `purchase.start` | Instant |
| **Server events** | Your server | `cart.remove`, `auth.login`, `search.query` | One round trip, or instant with an `optimistic` preview |

Rule of thumb: **anything that needs a decision goes to the server.** The client only does what the document already spelled out.

## State

Each view has a flat state map, initialized by the document:

```json
{ "state": { "email": "", "showAdvanced": false, "plan": "free" } }
```

It's used in four ways:

1. **Inputs write it** through bindable props: `TextField.value = { "$state": "email" }`.
2. **App actions write it**, for values only the device has (a location, a picked photo), by dispatching `setState` into a key the document names ([client guide](client.md#app-actions-that-produce-values)).
3. **Props read it**: `{ "$state": "showAdvanced" }`, `{ "$state": "plan", "eq": "pro" }`, `{ "$state": "busy", "not": true }`.
4. **Server events send it**, but only the keys listed in `send`, e.g. `send: ["email", "password"]`. The default is to send nothing.

That's the whole client-side "logic": lookups with optional equality and negation, never computation. Values that need computing (`count + 1`, `"Hi " + name`, `price > 100`) are computed by the server, or by an app action's code, and delivered either in the tree or *into state*.

### State as a server-written store

State isn't only for user input. The server can write to it, and every node reading a key updates together:

```jsonc
// document: one source of truth for the count
{ "state": { "cartCount": 2 } }
// header badge, tab bar badge, and checkout button label all read it
{ "type": "Badge", "props": { "count": { "$state": "cartCount" } } }
{ "type": "Button", "props": { "label": { "$state": "checkoutLabel" } } }
```

After an add-to-cart event, one op updates all of them:

```json
{ "op": "setState", "values": { "cartCount": 3, "checkoutLabel": "Checkout (3)" } }
```

Prefer this over targeting several nodes whenever the same value appears in more than one place, or when a value drives `visible` conditions. Keep in mind that state is visible to the user and sent only when an event lists it.

## How a server event works

```
 Client                                              Server
   │  user taps "Remove" (item A)                       │
   │  dispatch { do:"server", event:"cart.remove",      │
   │             args:{sku:"A"}, pending:"removing-A",  │
   │             concurrency:"drop",                    │
   │             concurrencyKey:"remove-A" }            │
   │  state.removing-A = true  (spinner shows)          │
   │                                                    │
   │  POST /cart                                        │
   │  { event:"cart.remove", args:{sku:"A"},            │
   │    state:{promo:"SAVE10", ...} }  ───────────────▶ │  authorize, delete, recompute
   │                                                    │
   │  ◀─────────────── { ops: [                         │
   │      { op:"remove",  id:"item-A", ifExists:true }, │
   │      { op:"replace", id:"cart-total", node:... },  │
   │      { op:"update",  id:"cart-badge", props:{count:1} },
   │      { op:"run", action:{do:"toast.show", text:"Removed"} } ] }
   │                                                    │
   │  apply batch atomically → one render               │
   │  state.removing-A = false                          │
   │  toast shows                                       │
```

Key points:

- **`concurrencyKey` scopes concurrency to this row.** Without it, `drop` on every Remove button would share one scope (the event name), and tapping Remove on item B while A is in flight would be ignored.
- **`args` were decided by the server** when it rendered the button (`sku: "A"`). The client just echoes them back. They're still untrusted, so the server re-checks them ([security](security.md)).
- **The server is stateless.** It doesn't remember what it sent. It rebuilds whatever sections changed from your database and returns them as ops.
- **The client never decides what changes.** It applies exactly what the server said.

## Why ops, and only ops

After the first load, every change is a batch of ops. There is no "send the whole view again" mode:

- **Efficiency:** a 30-byte `update` beats a 30 KB document.
- **UX:** untouched nodes keep their scroll position, focus, keyboard, animations, and in-progress input.
- **One mechanism** for user events, live channels, progressive loading, and editors.

`replace` on the root is still a legal op, because that's just what `replace` means, but it's the expensive end of the spectrum. `refresh` exists only to recover from broken state.

**What if the client is stale?** A stateless server can't know whether this client still shows `item-A`; another device may already have removed it. Mark ops whose target might legitimately be gone with `ifExists: true`, and they are skipped instead of failing the batch. Without it, a missing target discards the batch and triggers a recovery refresh. That refresh keeps whatever the user typed into bound inputs, and the scroll position of the nodes the new tree still has, but resets server-written state ([protocol §6.10](../../spec/protocol.md#610-refresh)).

**How do I know which ops to send without server state?** Use the **sections pattern** ([server guide](server.md#the-sections-pattern)). Build each view from functions that each render one section with a stable id. A handler re-runs the sections its change affected and returns `replace` ops for them. You never diff anything. You just know which parts of the UI depend on what you changed.

## Worked examples

### Remove from cart: server event plus several targeted ops

Shown above. `remove` the row, `replace` the total section, `update` the badge, and `run` a toast. When the handler can render the cart section before and after the change, `diff(before, after)` produces the `remove`, `update`, and `move` ops for it, so you don't write them by hand ([server guide](server.md#diffing-instead-of-replacing)).

### Forms

A form is bound inputs, one `server` event that sends them, and errors kept in state. Name the keys after the form: `signup.email` for a field, `signup.error.email` for its error, `signup.submitting` for the busy flag.

```jsonc
{ "type": "Stack", "id": "signup", "children": [
  { "type": "TextField", "props": { "label": "Email", "keyboard": "email",
      "value": { "$state": "signup.email" }, "error": { "$state": "signup.error.email" } } },
  { "type": "TextField", "props": { "label": "Password", "secure": true,
      "value": { "$state": "signup.password" }, "error": { "$state": "signup.error.password" } } },
  { "type": "Button", "props": { "label": "Create account", "busy": { "$state": "signup.submitting" } },
    "on": { "press": { "do": "server", "event": "auth.signup", "send": ["signup.email", "signup.password"],
                       "pending": "signup.submitting", "concurrency": "drop" } } }
] }
```

- **Don't seed the keys.** A field bound to a key that isn't set shows its empty value, and an `error` bound to one shows no error ([protocol §5.1](../../spec/protocol.md#51-bindable-props)). `document.state` needs only values the server wants to fill in.
- **`send` lists the fields.** The handler gets exactly those keys in `ctx.state`, validated against its state schema.
- **`pending` and `drop`.** The button is busy while the request runs, and a second tap is ignored rather than sent again. A retry after a network failure carries the same idempotency key, so the handler doesn't run twice ([server guide](server.md#retried-events)).

**Errors are a successful response**, because they are UI: one `setState` that sets each field's error and clears the others, so an error from the last attempt never lingers. `formErrors` builds it:

```ts
"auth.signup": event({
  state: z.object({ "signup.email": z.string().optional(), "signup.password": z.string().optional() }),
  handler: async (ctx) => {
    const errors = await validateSignup(ctx.state);   // e.g. { email: "That email is already registered." }
    if (errors) return [ops.formErrors("signup", ["email", "password"], errors)];
    await createAccount(ctx.state);
    return [ops.replace("signup", <Text text="Check your email to finish signing up." />)];
  },
}),
```

```python
return [ops.form_errors("signup", ["email", "password"], errors)]
```

```rust
ops![ops::form_errors("signup", ["email", "password"]).error("email", "That email is already registered.")]
```

Its output is an ordinary op: `{ "op": "setState", "values": { "signup.error.email": "That email is already registered.", "signup.error.password": null } }`.

**On success**, replace the form with a thank-you (as above), or navigate: `{ "op": "run", "action": { "do": "navigate", "to": "/welcome", "replace": true } }`. The validation rules live only on the server and behave identically on web, iOS, and Android.

### Search as you type

```json
{ "type": "SearchField", "props": { "value": { "$state": "q" } },
  "on": { "change": { "do": "server", "event": "search", "send": ["q"], "debounce": 250, "concurrency": "latest" } } }
```

`latest` cancels stale requests, so results never arrive out of order. The response replaces `results`.

### Infinite scroll

```json
{ "type": "List", "id": "feed", "on": { "endReached": { "do": "server", "event": "feed.more", "args": { "cursor": "c_20" }, "concurrency": "drop" } } }
```

The response appends 20 items and moves the cursor forward:

```json
{ "ops": [
  { "op": "insert", "parent": "feed", "nodes": [ "...20 Post nodes..." ] },
  { "op": "update", "id": "feed", "on": { "endReached": { "do": "server", "event": "feed.more", "args": { "cursor": "c_40" }, "concurrency": "drop" } } }
] }
```

### Long feeds: windowing

An infinite feed that only ever appends grows without bound: memory, reconciliation cost, and eventually the client's live tree limit ([protocol §11](../../spec/protocol.md#11-limits-recommended-defaults)). The server keeps the tree bounded by **windowing**, using ids it can work out without remembering anything:

- Render the feed in **pages**, each a node with a predictable id (`page-0`, `page-1`, ...) holding about 20 rows.
- When appending page *N*, also swap page *N − 5* for a placeholder of the same id, so at most 5 real pages exist at once:

```json
{ "ops": [
  { "op": "insert", "parent": "feed", "nodes": [ { "type": "Stack", "id": "page-7", "children": [ "...20 Post nodes..." ] } ] },
  { "op": "replace", "id": "page-2", "ifExists": true, "node": { "type": "PagePlaceholder", "props": { "estimatedHeight": 2400 },
      "on": { "appear": { "do": "server", "event": "feed.page", "args": { "page": 2 }, "once": true } } } },
  { "op": "update", "id": "feed", "on": { "endReached": { "do": "server", "event": "feed.more", "args": { "page": 8 }, "concurrency": "drop" } } }
] }
```

**The SDK helper.** You don't write those three ops by hand. In TypeScript, `feedWindow` (from `@viewdat/server`) returns them, in this order, for the page you just loaded:

```ts
// in the feed view's `events`:
"feed.more": event({ args: z.object({ page: z.number().int().min(0) }), handler: (ctx, { page: n }) => [
  ops.setState(likeState([n])),                      // anything else the page needs goes first
  ...feedWindow({
    list: "feed",                                    // the list node's id
    page: n,                                         // the page just loaded; ids are derived from it (page-7)
    node: Page(n),                                   // its node, carrying the id page-<n>
    maxPages: 5,                                       // real pages kept: page n - 5 becomes its placeholder
    placeholder: Placeholder,                        // (page) => the placeholder node, with the same id and an `appear` handler
    next: more(n + 1),                               // the list's next endReached action; omit it after the last page (the handler is removed)
  }),
] }),
```

It keeps no state: everything comes from the page number. Python has `feed_window(list_id=..., page=..., node=..., max_pages=..., placeholder=..., end_reached=...)` and Rust `feed_window(list, page, node, max_pages, placeholder).next(..).ops()` ([server guide](server.md#windowing)).

- When the user scrolls back up, the placeholder's `appear` fires and `feed.page` replaces it with the real page again (and can collapse a page at the far end the same way).
- `PagePlaceholder` is an ordinary catalog component. It reserves space so the scroll position doesn't jump: it uses the server's estimate, and registries can do better by remembering the last measured height for that id.

**Recipe: keep the scroll position.** `usePlaceholderHeight(node)` (from `@viewdat/react`, re-exported by the platform packages) remembers the last height recorded for a node id. The real page records its height as it lays out, and the placeholder, which has the same id, reserves exactly that:

```tsx
// registry (web)
Stack: (p) => (p.node.id?.startsWith("page-") ? <PageStack {...p} /> : <StackView {...p} />),
PagePlaceholder: ({ props, events, node }) => {
  const ref = useRef<HTMLDivElement>(null);
  useAppear(ref, events.appear);
  const { height } = usePlaceholderHeight(node);        // undefined until that page has been seen
  return <div ref={ref} style={{ height: height ?? props.estimatedHeight }} aria-hidden />;
},

function PageStack(p: StackProps) {
  const ref = useRef<HTMLDivElement>(null);
  const { record } = usePlaceholderHeight(p.node);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => record(ref.current!.offsetHeight));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, [record]);
  return <StackView {...p} innerRef={ref} />;
}
```

On React Native, record from `onLayout` (`e.nativeEvent.layout.height`) instead. Heights are kept in memory, for at most 500 ids per client.

The live tree then stays at roughly 5 pages of rows, however far the user scrolls.

### Optimistic updates

A `server` action can carry `optimistic` ops: a preview of what the event will do, applied the moment the user acts and removed when the response arrives ([protocol §7.3.2](../../spec/protocol.md#732-optimistic-ops)). The server writes the preview when it renders the action, so the client still never decides what an event does.

```jsonc
// Remove a cart row instantly; the response replaces the total
{ "do": "server", "event": "cart.remove", "args": { "sku": "A" }, "concurrency": "drop", "concurrencyKey": "remove-A",
  "optimistic": [
    { "op": "remove", "id": "item-A", "animate": true },
    { "op": "update", "id": "cart-badge", "props": { "count": 1 } }
  ] }
```

The row disappears with no round trip. When the response arrives, the preview is removed and the response is applied in the same render, so the user never sees the old row flash back. If the request fails, the preview is removed in the render that applies the error response's ops, and then `onError` runs: the row is back with no restore logic.

The client keeps the **confirmed view** (what the server and the user made it) apart from the pending previews, and shows the previews over it in dispatch order:

- **Other updates don't clobber a preview.** A channel push or another event's response is applied to the confirmed view, and the pending previews are reapplied over it. A preview op whose target has gone is skipped, and a preview that can no longer apply at all is dropped (`optimistic_conflict` diagnostic).
- **What the user does next wins.** If the user edits a state key a preview set, the key leaves the preview, so the preview ending doesn't undo the edit.
- **The response is the truth.** Since the preview is removed, **the response must carry the confirmed result**: the ops that make the confirmed view match. A handler that already returns the ops for its change (the sections pattern) needs nothing extra.

Use it when the result is predictable at render time: removing, reordering, toggling, a temporary "sending" row. When it isn't (a computed total, a server-chosen id), let the response bring it, or preview only the part you can predict.

### Optimistic like button

```json
{ "type": "LikeButton", "id": "like-42", "props": { "liked": { "$state": "liked-42" } },
  "on": { "press": {
    "do": "server", "event": "post.setLike", "args": { "id": 42 }, "send": ["liked-42"], "concurrency": "latest",
    "optimistic": [ { "op": "setState", "values": { "liked-42": { "$state": "liked-42", "not": true } } } ] } } }
```

The heart flips instantly. Three details make it safe under rapid taps:

- **The preview is applied before `send` is read,** so the request carries the value the heart now shows: the desired value, not "toggle". The handler sets the like to exactly that value and answers with `setState` for `liked-42` and an `update` of the count, so repeated or reordered requests can't double-toggle.
- **`latest`** cancels a request still in flight when the user taps again, and a cancelled request's preview is removed. The new tap's preview was resolved against the old preview's value, so the heart shows the right thing throughout.
- **Failure needs no `onError`.** The preview is removed and the heart shows the last confirmed value.

### Show/hide with no round trip

```jsonc
{ "type": "Switch", "props": { "value": { "$state": "showAdvanced" }, "label": "Advanced options" } },
{ "type": "Stack", "visible": { "$state": "showAdvanced" }, "children": [ /* advanced fields */ ] }
```

### A device value in state: scan, then look up

```jsonc
{ "type": "Text", "props": { "text": { "$state": "scanned" } } },
{ "type": "Button", "props": { "label": "Scan" },
  "on": { "press": { "do": "sequence", "actions": [
    { "do": "barcode.scan", "into": "scanned" },
    { "do": "server", "event": "product.lookup", "send": ["scanned"] }
  ] } } }
```

The `barcode.scan` handler writes the code into `scanned` with `ctx.dispatch({ do: "setState", ... })`. The text shows it right away, and the server event that follows sends it. If the user cancels the scan, the handler throws and the lookup never runs.

### Tabs with precomputed content, local only

```json
{ "type": "Tabs", "props": { "selected": { "$state": "tab" } },
  "slots": { "panels": [
    { "type": "Stack", "visible": { "$state": "tab", "eq": "overview" }, "children": [] },
    { "type": "Stack", "visible": { "$state": "tab", "eq": "specs" }, "children": [] }
  ] } }
```

If the tab content is expensive, leave the panels empty and send `server` on change instead, which `replace`s the panel.

### Local `apply`: open a sheet the server pre-built

```json
{ "do": "apply", "ops": [ { "op": "insert", "parent": "overlay", "nodes": [ { "type": "Sheet", "id": "size-guide", "children": [] } ] } ] }
```

This is useful when the content is known at render time but shouldn't take up space in the tree until it's needed.

### Multi-step checkout

Each step's "Continue" button sends a server event. The server validates and returns either error ops or `replace` of the `step` section, with `meta` updating the title. Or it returns `navigate` if the steps are separate views, so the back button works naturally.

### Lazy loading and impressions with `appear`

Components can declare an `appear` event that fires when they scroll into view. With `once`, it fires a single time per node instance:

```json
{ "type": "Skeleton", "id": "reviews",
  "on": { "appear": { "do": "server", "event": "product.reviews", "args": { "id": 42 }, "once": true } } }
```

The response `replace`s `reviews` with the real content. For impression analytics, use `{ "do": "analytics.impression", "item": "promo-7", "once": true }`, an app action.

### Modal and sheet presentation

```json
{ "do": "navigate", "to": "/products/42/size-guide", "presentation": "sheet" }
```

The sheet is a normal Viewdat view with its own path, document, state, and events. `back` dismisses it.

### Animated list changes

```json
{ "op": "remove", "id": "item-A", "animate": true }
{ "op": "insert", "parent": "chat", "nodes": [{ "type": "Message", "id": "m-88" }], "animate": "slide" }
```

Animation hints never change the resulting tree. The clients animate them when the app [opts in](client.md#animation).

### Live order status: channel

The document subscribes to `order/881`. When the courier moves, your backend publishes `{ op: "update", id: "order-status", props: { text: "Out for delivery" } }` on that channel. See [streaming](../../spec/streaming.md).

## Concurrency and ordering cheat sheet

| Situation | Setting |
|---|---|
| Submit buttons, pay, delete | `concurrency: "drop"` + `pending` |
| Per-row buttons sending the same event (remove, archive, like) | the above, plus a per-row `concurrencyKey` (e.g. `"remove-A"`) so rows don't block each other |
| Search, filters, autocomplete | `debounce` + `concurrency: "latest"` |
| Counters, sequential edits | `concurrency: "queue"` (default) |
| Independent fire-and-forget (analytics through the server) | `concurrency: "parallel"` |
