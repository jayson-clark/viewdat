# Design

Why Viewdat works the way it does. Each section states a choice, the reasons for it, and the alternatives it was weighed against. The [protocol](../../spec/protocol.md) is the normative description; this page is the reasoning behind it.

## The server is the template engine

The protocol has no template constructs: no conditionals, loops, let-bindings, expressions, or function calls. Servers produce fully resolved trees in their own language.

- Servers already have a real programming language. `if`, `map`, functions, types, tests, and debuggers all beat any JSON encoding of them.
- Viewdat supports servers in any language. A template language would need a faithful implementation in every one, or would force a TypeScript runtime on non-TS backends.
- Expression languages always grow (operators, then functions, then scoping, then error semantics) into an untyped, untestable programming language.
- It keeps the client provably free of evaluation, which is the core of [App Store compliance](app-store.md).

**Alternatives considered:** JSON-encoded logic nodes (`if`/`for`/`switch`) with an expression language; embedding JSONata or CEL; embedding a JavaScript sandbox (QuickJS) on the server.

## The reference ceiling

The client's only dynamic value is `{ "$state": key, "eq"?, "not"? }`, and it can't be composed.

Instant local UI (show/hide, toggles, tab selection, busy states, input binding) needs to read state, and that covers nearly all real cases. Every step beyond this (`and`/`or`, comparisons, arithmetic, formatting) moves toward a client-side expression language. When local UI needs a computed value, the server either precomputes it into state or handles a server event.

**Alternatives considered:** `$event` references (component event payloads). Bindable props already route input values through state, so they aren't needed. If they're ever added, they will follow the same no-composition rule.

## Section references instead of bindings

Stored documents (for example from a visual editor) get dynamic content through **section references**: `{ "section": "name", "params": {...} }` placeholders that the server SDK expands by calling a registered function. There is no binding syntax, interpolation, or expression. See [sections](../../spec/sections.md).

- Layout stays data and dynamic parts stay code, the same split the rest of Viewdat uses.
- Editors on any server language get dynamic content without each one inventing a resolver per language.
- Expansion is a tree walk plus a function call: trivial in every SDK and covered by conformance fixtures.
- The same function renders a section on first load, in event responses, on channels, and in editor documents.
- The client never sees references, so the wire protocol and the App Store story are unchanged.

**Alternatives considered:** `{{path}}` string interpolation and `$bind` values (both grow into an expression language), and per-editor conventions (fragmented, each needing its own resolver per language).

## Updates are always ops

After a document loads, every change is an op batch. There is no "re-render the view" response; `refresh` exists only for recovery.

Ops preserve client UI state (scroll, focus, input, animations), are much smaller, and give one mechanism for events, channels, progressive loading, and editors. The sections pattern makes targeted ops easy to produce without server-side diffing, and `diff` derives them when a handler can render a section before and after a change.

**Alternatives considered:** server-side diffing, where the server re-renders and diffs against the previous tree. It needs that previous tree, so either server session state (breaking statelessness) or the client sending its tree (bloating requests). What the SDKs do offer is `diff(before, after)`, which diffs two renderings the handler builds itself, so nothing is stored and the protocol doesn't change ([tree diffing](../../spec/diff.md)). It is a helper, not the default: only the handler knows that `before` is what the client shows, and `replace` stays the safe choice when it isn't.

## A stateless server

The server holds no view state. Each request carries its path, event, args, and the state it needs.

It works identically in every language and runtime (serverless, edge, load-balanced), with simple scaling and no sticky sessions. Live updates use channels instead of persistent view processes.

The cost is that event requests carry client state, which is why `send` defaults to nothing.

## `send` defaults to nothing

Server events send no state unless they list keys in `send`. The action says exactly what its handler receives, it doesn't leak unrelated input (a half-typed password riding along with a "like" tap), and request size doesn't grow with the view. `"all"` exists for prototyping.

## Catalogs are authored in TypeScript and exported as JSON

Catalogs are defined in TypeScript (`@viewdat/catalog`) and exported to `catalog.json`, which other languages consume through codegen.

Components are always implemented in TypeScript clients, so the catalog's natural owners already work there, and TypeScript definitions give compile-time registry completeness. `catalog.json` plus JSON Schema keeps every other server language first-class.

Token groups map each value to the catalog version that added it, so servers never send an older app a value it doesn't know. Exported catalogs are plain JSON Schema: tokens become generated `$defs` referenced with standard `$ref`s, so off-the-shelf validators and code generators work on them.

**Alternatives considered:** JSON-first catalogs (worse authoring, and no compile-time registry checks without codegen in TypeScript too), and an IDL like protobuf (a poor fit for UI props and unions).

## Semantic tokens, not styles

There are no style objects or classes in the protocol. Components take token-typed props defined in the catalog. That gives a native look per platform, small payloads, dark mode and accessibility handled on the client, and servers that can't produce off-brand UI. Apps that need raw styling can declare it explicitly in their catalog.

Tokens are the standard catalog's default, not an absolute rule. Their strongest reason, that the server can't go off-brand, assumes the app owns the brand and the server only fills it in. In a visual site builder the person writing the document *is* the brand owner, and the app is a generic renderer, so the reason points the other way. `defineStd({ raw })` lets an app opt in, per group of values, to props that take raw values next to tokens:

- The app decides, in its catalog, as with `serverOverridable` for themes. Plain `std` stays token-only, and a server validating against the app's catalog still rejects a raw value the app didn't allow.
- Raw values are as narrow as they can be and still cover a one-off: a number of px, a hex color or `{ light, dark }` hex colors, and five font fields on `Text`. They are never CSS text, so nothing can be injected and React Native renders the same values. They don't cover shadows and gradients, which stay theme values.
- It adds nothing to the wire or the client core: composition flattens it into the app's `catalog.json`, and std's registries understand raw values whichever catalog they're built from.
- A value used twice belongs in the theme. Raw values don't adapt to the scheme unless given one per scheme, and contrast is then the author's responsibility.

**Alternatives considered:** raw values on std for every app (no app could then promise the server stays on-brand), and leaving raw values to app-defined components (a builder would re-implement `Stack` and `Text` and drift from std's fixes).

## No built-in components

The protocol and runtimes define no components; all of them come from the app's catalog. Every app has its own design system, and built-ins would either be ignored or become a lowest-common-denominator constraint. An optional standard catalog package exists for apps that want a starting point. It is an ordinary catalog that an app [includes](catalogs.md#composing-catalogs) or ignores, and nothing in the protocol or the clients depends on it.

## `$env` references instead of responsive values

The client's only facts about its device (breakpoint, orientation, color scheme, reduced motion) are read through `{ "$env": key, "eq"?, "not"? }`, the same shape and rules as `$state`: it resolves live, can't be composed, and a node's `visible` can use it. Responsive layout itself is a component concern: a component that needs to be a row on wide screens and a column on narrow ones decides that from its own props, and `$env` covers the cases where the *tree* differs.

Breakpoints have an **order**, which the catalog declares (`"breakpoints": ["sm", "md", "lg"]`, narrowest first), and the widths stay client configuration. Two things build on the order:

- **`min`** (`{ "$env": "breakpoint", "min": "md" }`): true from `md` up. With `eq` alone, "md and wider" would mean listing every wider breakpoint, and adding `xl` to the catalog would silently change what the list means. `min` compares positions, so a new breakpoint never changes an existing reference, and `not` gives "narrower than". It is still one comparison of one fact: no `max`, no ranges (two nested nodes, or a server decision).
- **Breakpoint maps** (`{ "base": "column", "md": "row" }`), for any prop marked `x-viewdat-breakpoints` in the catalog (`breakpointMap(schema)` in `@viewdat/catalog`). A map is an ordinary prop value the component resolves, not a wire syntax: the client core never sees it. The mark lets tools (and the server's catalog check) know which keys are breakpoints, so a breakpoint added in a later catalog version is removed from a map for older clients, and the rest of the map is kept.

Widths belong to the client, not to themes: they decide `$env.breakpoint`, and a server theme that could move them would change what the server's own `visible` references mean. So a theme can't set the `breakpoint` group, and the client's widths must increase in the catalog's order.

- Responsive values (`{ "$responsive": { "sm": 8, "lg": 16 } }`) would be a second value syntax with its own resolution rules. Semantic tokens already hide pixel values from the server, and a component knows its own layout best.
- The server never learns the width, so responses stay cacheable per user and locale instead of varying on viewport. A server that wants to branch by device class uses the catalog's `since` and `platform`.
- `$env` stays inside the [reference ceiling](#the-reference-ceiling): a read of one client fact, with no operators, so the client still evaluates nothing.
- It can be rendered on the server for the web. A `visible` on `breakpoint` becomes every variant plus CSS, so server HTML and hydrated markup match without knowing the viewport.

**Alternatives considered:** `$responsive` values (more syntax, and it puts layout decisions on the server), the client sending its width in a header (the server could then render per width, but responses would vary on it and a rotation would need a refresh), media-query strings in the protocol (CSS in the wire format), ordering breakpoints by the theme's widths (the order would change with a theme, and the server couldn't check it), and `min`/`max` ranges (two comparisons in one reference, which is an expression).

## Themes are an immutable resource the app opts into

A document names a theme by id (`"theme": "brand@7"`), and the client fetches `GET /_viewdat/themes/{id}`: token values and fonts, never nodes. The server serves it as a public, immutable, shared-cacheable resource, and the app decides what it may change.

- Ids are immutable: new content, new id. A theme is cached forever by clients and CDNs, and a rollout is a server switching which id it names, which is also its rollback.
- It doesn't depend on the user, so it is cacheable without `Vary`, with no authentication. Anything per user belongs in the document.
- The app opts in. A server theme overrides only the token groups, or single tokens, the app lists as `serverOverridable` (and fonts only if it allows them), so the server can restyle but can't change meaning, remove contrast the app guarantees, or load code. Per-token paths (`"tone.primary"`) exist because a group is often half brand and half meaning: the server may set the brand color, never the danger color. There are no wildcards or deny lists: the list says exactly what may change. Fonts are checked against the URL allowlist.
- Raw values in a theme (a hex color) don't erode [semantic styling](#semantic-tokens-not-styles). Documents still say `tone="primary"`, never a color. A theme only changes what a token resolves to, within the groups and types the catalog already declares, and a component can't ask for a value that isn't a token.
- A theme that is slow or fails never blocks a view for long: after 2 seconds the view renders with the built-in theme and switches when the theme arrives.
- Editors preview unsaved themes on the client only (`<ViewdatView theme>`), in place of the server's theme and through the same merge. There is no editor bypass of `serverOverridable`: a preview that showed changes the app won't accept would mislead, so the editor shows what was ignored instead. And no theme parameter on the server preview, since expansion never reads theme values.

**Alternatives considered:** theme values inside the document (re-sent on every view and not cacheable), a `$theme` reference (a new reference kind for something resolved once per app), and applying whatever the server sends (the server would then own contrast and accessibility, which the app has promised to users).

## App navigation is a view, not a manifest

A shell's tabs or drawer can come from the server. They come from an ordinary view whose `meta` holds the menu, not from a new manifest resource.

- Everything a manifest needs, views already have: caching with `ETag`, offline persistence, refresh on focus, per-user `Vary`, and live updates over channels. Badges are a `meta` op on a channel, so a cart count needs no new mechanism.
- It adds nothing to the protocol: `meta` is app-defined, and the menu's shape is a convention of the official client (`useAppMenu`), like a document's title.
- The app keeps control, as with themes: it says which kinds it renders, how many items, and which icons exist, and has a built-in fallback. The shell renders the menu with its own components, so no UI is downloaded, only configuration.
- There is no `stack` kind (a stack is routing, which needs no menu); deep links don't depend on the menu, since every path still routes; and there is no list of "native" routes, because the navigation adapter already decides how a path opens.

**Alternatives considered:** a dedicated `GET /_viewdat/app` resource (a second cache, persistence, and update path for what a view already does), navigation inside every document (re-sent with each view, and views would disagree), and server-rendered tab bars as nodes (the shell's navigation would then depend on a view loading).

## Catalogs are composed at build time

An app can include a shared catalog, such as a design system or the optional standard catalog, in its own. `defineCatalog({ include })` resolves that to one flat catalog when the app is built: names stay as they are (two components with one name are an error), each included item gets the app catalog version that adopted it, and token groups merge. `catalog.json` is the result, and it is all the wire sees.

- The wire stays at one catalog and one version per client (`Viewdat-Catalog: shop@14`), so compatibility, `since`, `fallback`, and `viewdat compat` work unchanged and every SDK and server language consumes the same file.
- Collisions and missing token values are definition-time errors, found by `viewdat check`, not at runtime on someone's phone.
- Adoption is an explicit mapping, so upgrading the shared package is a deliberate step the app's own `since` records, and clients that don't have it are never sent its new components.
- The included catalogs stay visible as **parts**: `catalog.json` keeps each part's adoption history, so a server whose catalog is one of the parts (a vendor's, answering a composing server or a vendor widget's client) is told the part version the app contains, without knowing the app's catalog. The wire still names one catalog per request.

**Alternatives considered:** several catalogs on the wire (`Viewdat-Catalog: shop@14, std@2`: every SDK would track a set of versions, and collisions would surface at runtime) and a runtime registry of plugins (it moves what a build can check into what a client discovers). For parts: listing every part in the header (`Viewdat-Catalog: shop@14, std@3, acme-menu@7`) would let any server find its part without help, but every request would carry the list and every SDK would parse it, to serve a case where the composing server or the client already knows which part it is talking to.

## One view for routes and regions

A route and a region are the same thing to the server: a path that returns a document (or nothing). The client decides where it goes. `ViewdatRouteScreen` renders a view as a screen, owning scroll, safe area, and focus. A `ViewdatView` anywhere else is a region that sizes to its content and never scrolls.

- One endpoint, one set of events, caching, and channels per view, so a banner can be tested, cached, and updated live like a page.
- The host app keeps layout control. A region fits inside a screen the app wrote, and the view never competes with it for scrolling.
- There is no batch endpoint for loading many regions in one request. Each region is a request, and HTTP/2 or HTTP/3 multiplexes them ([deployment](deployment.md#http2-or-http3)); a batch would be a second way to ask for views, with its own partial-failure and caching rules, to save what a connection already saves. A page that wants one round trip puts the content in one view.

**Alternatives considered:** a separate "fragment" kind of view (two kinds of path to document, serve, and cache), and a batch endpoint (see above).

## Empty views are documents with no tree

A view with nothing to show has a document whose `root` is `null`. It renders nothing and takes no space, and the client reports it as `"empty"`. Everything else a document has stays: state, channels, meta, theme, options, and its `ETag`. The `root` op fills it, and `root` with `null` empties it again. `204 No Content` is the short form for an empty document with nothing else, and SDKs answer it for exactly that document.

- A region that appears only for some users (a banner, a prompt) is common. A `404` would read as a missing view and log as an error.
- Some regions have nothing to show *yet*: an announcement strip, an "order ready" banner. They need channels while they're empty, so an empty view has to be a document. The alternative is a placeholder root with `visible: false`, which every catalog would need a component for.
- One concept, a document whose tree is empty, instead of two states with different rules. Batches, refreshes, carry-over, offline persistence, `304`, and themes work the same way on both.
- The `root` op names no target. That is why it, and not `replace`, is what fills an empty view: channel batches skip a `replace` whose id is missing, so a `$root` id would fail silently.
- `204` keeps the common case (a feature-flagged region) at zero bytes, and cacheable like any answer. A client persists a `204` without the `offline` opt-in, because it carries no data.

**Alternatives considered:** `404` (it conflates "missing" with "nothing to show"); `204` as the only empty form (an empty view then has no channels and can't appear live); a reserved `$root` id for `replace` (it bends the `$` reservation, and channel tolerance would hide a mistake); and dropping `204` (every SDK would send a body for the most common empty case).

## The document shape

- **Readable field names.** `type`, `props`, `children`, not `t`, `p`, `c`. After compression the size difference is negligible, and readable payloads matter for debugging, editors, and hand-written fixtures.
- **A nested tree with optional ids.** Nested trees are easier to produce from any language's builders and easier to read. `id` is required only on op targets, and clients build an id index for O(1) targeting, so a flat node map buys nothing on the wire. Flat maps suit an LLM streaming partial UIs, which isn't Viewdat's primary use.
- **Slots are a node field.** Named child regions are `slots: { name: Node[] }`, and props never contain nodes, so generic tools (op application, id indexing, editors, validators) find every node without consulting the catalog.
- **Canonical encoding omits defaults.** SDKs omit optional fields equal to their default and empty `props`, `children`, `slots`, `on`, and `state`. Byte-for-byte comparison across languages needs one answer to "is the default written out?", and omitting defaults shrinks payloads.

## Events are posted to the view's own path

An event is `POST {path}` with `{ event, args, state }`. Each view owns its events, routing is trivial in every framework, and auth or middleware applied to a view applies to its events too.

An event retry carries the same `Viewdat-Idempotency-Key`, and a retry that arrives while the first attempt is still running waits for that attempt's result instead of running the handler again.

## Concurrency is scoped by an explicit `concurrencyKey`

A `server` action's concurrency scope is `(view, event, concurrencyKey)`, and `concurrencyKey` defaults to the event name.

Per-row buttons send the same event. Scoped by event name alone, `drop` on one row would swallow taps on every other row. An explicit key fixes that and stays visible in the document.

**Alternatives considered:** defaulting the key to the `pending` key (an implicit coupling between two unrelated fields), and scoping per node (two buttons sending one event, like + and −, would stop queueing behind each other and could reorder).

## References resolve at the moment of use

References in node fields (`props`, `visible`) stay live. Every other reference is resolved when its action is dispatched or its `setState` op is applied, and nested actions (`sequence`, `onError`, `run`) and `apply.ops` are carried unresolved until their own turn ([protocol §4.3](../../spec/protocol.md#43-when-references-are-resolved)).

Resolving every parameter at dispatch would freeze the props of nodes inserted by `apply` and make a `sequence` step blind to the `setState`s before it. One rule covers every case without new vocabulary, and enables patterns like copying a value before an optimistic change and restoring it on error.

## Stale targets are normal

Batches are strict by default, but `replace`, `update`, `remove`, and `move` accept `ifExists: true`, which skips the op when its target is missing. Recovery refreshes (the ones the client starts itself) carry over **bound keys**: state keys that a bindable prop binds in both the old and the new tree. Explicit refreshes carry over only the keys in `keep`.

A stateless server can't know what each client shows, so "target already gone" is a normal race, not corruption. `ifExists` is opt-in per op, so strictness still catches real targeting bugs. Bound keys can be worked out from the tree alone and are exactly the user's input; server-written keys are never carried over, so they can't go stale.

**Alternatives considered:** lenient `remove` and `update` by default (hides real bugs), and `ifExists` alone with a refresh that resets all state (recovery would still destroy input).

## Section ids travel with the action

SDKs stamp `sectionId` (the expanding reference's `id`) on every `server` action inside a section's output. Clients echo it in the event request, and handlers read it as `ctx.sectionId`. A section can appear several times on a view, and this is how a stateless handler learns which instance sent an event, without the client knowing sections exist.

## Channel batches are expanded per subscriber

Publishers send **source batches** that may contain section references. The server holding each subscriber's stream connection expands them with that connection's context (user, locale, time zone, catalog version, platform), rendering once per distinct variant according to each section's `varies`. Inline nodes in a published batch must be context-free ([streaming §2.1.1](../../spec/streaming.md#211-published-batches-are-expanded-per-subscriber)).

A publisher runs once, outside any request, but its subscribers differ. Rendering at publish time would break two core rules: servers localize all text, and servers never send components newer than a client's catalog. Expanding at the connection reuses sections, keeps the client unchanged, and keeps the server stateless.

**Alternatives considered:** sending "section X changed" and having clients refetch (an extra round trip per update, and N clients hitting the server at once), and publishing rendered nodes once (wrong-language text and too-new components, exactly the bugs the rest of the protocol prevents).

## Channels reconnect when the wanted set grows

A client keeps one stream connection across navigation. When the channels it wants change, it waits one scheduler turn and, only if a wanted channel isn't held, reopens `GET /_viewdat/stream?channels=...` with the full set and a `Last-Event-ID` built from its baselines. A channel nobody wants lingers for 30 seconds, so back and forward navigation cost nothing.

Changing subscriptions in place over SSE would need connection ids, a forwarding protocol between instances, and its error rules in every SDK, all to save a reconnect that replay already makes cheap. Reconnecting needs no sticky routing, and only additions pay for it.

With the in-memory backend the stream tier runs as one instance; the Redis backend lets any number of instances sit behind a plain load balancer ([deployment](deployment.md#redis)).

## SSE and HTTP, not WebSocket

Channels run over SSE and events over HTTP `POST`. A WebSocket could carry both, but it saves no round trip: with 50 ms of network latency an event takes 53 ms either way. In exchange it gives up what HTTP does for every request. Browsers apply no CORS to a socket, so the server has to check origins itself. A socket authenticates once, so a user who logs out could keep sending events until it closes. Proxies, rate limits, and request logs don't see its messages. Sending events as requests means the app's `auth` runs on each one.

The cost is one open HTTP connection per client with channels, which HTTP/2 multiplexes with everything else ([deployment](deployment.md#http2-or-http3)).

## Reconnects and recoveries are jittered

Clients reconnect with full-jitter exponential backoff, spread gap-recovery refreshes across a server-provided `recoveryWindow`, and refresh only visible views (others are marked stale). Servers can spread a broadcast `refresh` with `within`. The replay buffer lives in the channel backend.

Anything that affects one stream instance (a restart, a deploy) affects all its connections at once. Without jitter, thousands of clients reconnect and reload in the same second, and the overload causes more failures. With the Redis backend the replay buffer outlives an instance, so a restart costs a reconnect, not a reload.

## The Redis layout is part of the spec

The Redis backend's keys and Lua scripts are normative ([streaming Appendix A](../../spec/streaming.md#appendix-a-redis-channel-backend)), not SDK-private, because one tier may mix SDKs (a Python request tier publishing to a Rust stream tier). It needs Redis 7+ or Valkey as a single primary: a publish updates a channel's `seq` and log and publishes in one atomic script, which needs both keys on one node. Redis Cluster is out of scope.

## JSON on the wire, with negotiable encodings

The protocol is defined as a JSON data model. UTF-8 JSON is the one required encoding, and brotli/gzip compression is required. Other lossless encodings (CBOR, for example) MAY be negotiated through `Accept`, but none is defined ([HTTP §8](../../spec/http.md#8-compression-and-encodings)).

- UI trees repeat the same keys, component names, and token values constantly, so compression removes most of what a binary format would save.
- On the client, `JSON.parse` is native and heavily optimized in browsers and Hermes. Binary decoders written in JavaScript are usually no faster, often slower.
- JSON keeps payloads readable in ordinary devtools, keeps fixtures hand-writable, and lets any language join with its standard library.
- Defining a data model, not a byte format, leaves room to add a binary encoding later without a protocol change.

The [encoding study](benchmarks.md#the-encoding-study) backs this up: compressed CBOR and MessagePack were about the same size as JSON, and no faster to decode than `JSON.parse`.

**Alternatives considered:** protobuf (props are defined per app, so it needs generic value wrappers or per-catalog codegen in every language), a custom binary format (every SDK, client, and tool must implement it exactly), and short field names.

## Caching: ETags, version functions, and `varies`

Documents carry an `ETag`, and a client holding an unmodified copy revalidates with `If-None-Match`. A view can provide a cheap version function that answers `304` before rendering, and declares `varies` so the SDK emits a minimal `Vary` header. Clients send one resolved `Viewdat-Locale`, the only locale input.

Without declared dependencies, every response would have to vary on locale, time zone, and catalog, making every load a full render and shared caching useless. `varies` stays explicit rather than inferred, and in development a render that reads a dimension it didn't declare fails with `500 undeclared_varies`, which catches the one dangerous mistake at no production cost.

## Production checks are version-only

In production, server SDKs check outgoing trees only against the client's catalog version, with precompiled `since` tables in one pass. Full JSON Schema validation runs in development and tests. Clients likewise skip full validation in production builds.

Validating every tree on every response is real CPU on the hottest path. Version mismatches are the failure that actually reaches production (old app binaries) and are cheap to check; shape errors are bugs in server code, which development and tests catch.

## Live tree limits are separate from payload limits

Node-count limits apply to each payload. The live tree has a soft limit (a diagnostic) and a higher hard limit, and long lists are windowed by the server. Counting the accumulated tree against the per-document limit would turn a long infinite-scroll session into an invalid batch and a refresh that loses the scroll position. Windowing keeps the tree bounded without server state, because page ids derive from page numbers.

## Each node is copied at most once per batch

The client store copies a node the first time a batch touches it and mutates that draft for the rest of the batch. Copying per op would make large batches cost O(ops × siblings), for example 500 inserts into a long list; copying once keeps immutability and structural sharing at O(nodes touched).

## A CORS helper instead of a CSRF token

Every SDK ships an opt-in CORS helper (exact origins, `Vary: Origin`, preflights answered before routing and auth), and there is no CSRF token. The custom `Viewdat-Protocol` header plus a JSON content type already force a preflight on any cross-origin request, which holds exactly when CORS is strict, so the useful addition is making strict CORS one option. A token would add client state and a second mechanism for the same risk ([security](security.md#csrf)).

## Sealed args are minimal

An action marked `seal: true` carries `sealed: "<kid>.<payload>.<mac>"` in place of `args`. The payload is the base64url of the JSON `{"e", "a", "p"}` (event, args, routed path), and the MAC is HMAC-SHA256 over `"<kid>.<payload>"`. The client echoes the string unchanged, and a handler registered as `sealed` opens it and runs with the args inside. There is no expiry, nonce, encryption, or user binding, and keys rotate by position (the first seals, all of them open).

The real risk is a client changing args the server chose (a price, a refund amount). A seal proving "the server chose these args for this event on this path" closes it with one field. Because the args live inside the token, the verifier checks a MAC over the text it received and never re-serializes anything, so no canonical JSON is needed and any JSON works as args. Expiry and user binding would need server state or clocks, and handlers authorize the user anyway ([security](security.md#sealed-args)).

**Alternatives considered:** encryption (the args aren't secret, only tamper-proof), and a signature next to plain `args` (it needs a canonical JSON that every language prints byte for byte).

## In-app navigation only

`navigate` takes in-app paths only; an absolute or protocol-relative target is invalid, and `openUrl` is the one way out of the app. One path to the platform means one allowlist check ([client](client.md#security-which-urls-can-be-opened)).

## Devtools are a local web app behind a dev-only bridge

`viewdat devtools` serves a local web UI, and a development client opts in with `connectDevtools(client)` over a WebSocket. The bridge is a no-op in production builds, and the client's observation code loads only when `client.observe()` is called. One UI serves web and React Native clients with no browser extension or native tooling, and a production app pays about 100 bytes gzipped for the hook point ([devtools](devtools.md)).

## Another server's views are composed by the host

A page can show a view of another Viewdat server, a platform, as one of its sections ([sections §8](../../spec/sections.md#8-remote-sections)). The host loads it server to server and puts the platform's ids, state keys, events, and channels under a namespace. The client sees ordinary output.

- One security boundary per client: the host authenticates the visitor before anything reaches the platform, and its URL allowlist, theme, and channel rules apply to the platform's content as to its own.
- One catalog negotiation, one stream connection, and one ETag per view, so caching, recovery, and offline copies work unchanged.
- The server stays stateless: a forwarded event finds its platform path in the `sectionId` the host gave the action, and live updates arrive as signed posts from the platform instead of a connection the host keeps open.
- The namespace is per platform, not per placement, so a channel batch can be rewritten without knowing where the section sits. A page that shows the same platform view twice registers the platform twice.

**Alternatives considered:** one client talking to several servers (several base URLs, stream connections, trust rules, and themes in one client), and the host relaying the platform's stream (a connection per channel, held by a server that is otherwise stateless).

A widget the app places itself, rather than content in its pages, can still talk to its own server: it gets a second client in a nested provider ([client guide](client.md#views-from-another-server)). Each client keeps one server, and the app decides, through that provider, what the widget may do.

## Shared sections are sent again with each view

Most pages of a site share sections: a header, a footer, a menu. Each document carries them in full, and Viewdat has no way for a server to send a reference to a subtree the client already holds.

- **Every request carries what it needs.** A document that pointed at content from an earlier response would depend on what that client holds: one it evicted, one from another tab, a revalidated copy, a server-rendered page, a saved copy, a snapshot bundled with the app. Each would need a way to recover a missing part, and the server a way to know what each client has.
- **Compression takes most of the saving.** A repeated header is a small part of a compressed response, and an unchanged view is a `304`. A view that is mostly shared is better split: the shared part as a region the app places itself, with its own path and cache.
- **Caching stays per URL.** A document is cacheable by HTTP caches and CDNs as it is. Content-addressed parts would need a cache of their own on every platform.

**Alternatives considered:** sections with their own ETag or content hash, sent as references the client resolves from what it holds.
