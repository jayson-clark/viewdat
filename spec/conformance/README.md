# Conformance Suite

Every Viewdat client runtime and server SDK must pass these fixtures. They are what keep a TypeScript client, a Python server, and a Rust server in exact agreement.

Fixture files are described by [`fixture.schema.json`](fixture.schema.json). A file holds one fixture or an array of them, in the directory named after its kind. `pnpm spec:check` validates every fixture against that schema, every protocol payload inside a fixture against [`protocol.schema.json`](../schema/protocol.schema.json), every catalog against [`catalog.schema.json`](../schema/catalog.schema.json), every catalog in [`catalogs/`](catalogs) (shared by the `encode` and `http` fixtures, which name one), and every SDK oracle (`serialize`, `expand`, `progressive`, `stream`, `encode`, `http`) against the [canonical encoding](../protocol.md#1-conventions).

## Comparing results

Unless a kind says otherwise, results are compared **after normalization**: object key order is ignored, an absent optional field equals its default (`visible: true`, `slot: "children"`, ...), and an empty `props`, `children`, `slots`, `on`, `state`, `meta`, or `subscribe` equals an absent one. Lists of violation codes (`catalog-compat`) are compared as sets.

A server's documents say the protocol version, `"viewdat": "1.0"` ([protocol §8](../protocol.md#8-versioning)), so every expected document of the server kinds (`serialize`, `expand`, `progressive`, `encode`, `http`) says `1.0`, and `pnpm spec:check` enforces it. Oracles that don't come from a request contain no `sealed` (nothing seals in them). `$src` ([protocol §3.3](../protocol.md#33-source-mapping)) appears only in development `expand` fixtures, in `http` development document responses, and in whole-document previews: `pnpm spec:check` rejects it anywhere else, and checks that each top-level `path` points at a reference to the same section in the source.

## Fixture kinds

### `apply`: client op application

```jsonc
{
  "kind": "apply",
  "description": "insert at end of children",
  "catalog": { "slots": { "List": ["children", "header"] } },   // optional (see below)
  "limits": { "ops": 2 },                                   // optional overrides of protocol §11 defaults
  "mode": "channel",                                           // optional; default "request"
  "env": { "breakpoint": "md" },                               // optional; the client's environment facts (see `resolve`)
  "before": { /* Document */ },
  "ops": [ /* Op */ ],
  "expect": { "document": { /* Document after */ }, "effects": [ /* side-effect ops */ ] }   // or { "error": "<code>", "limit": "<name>" }
}
```

The runner loads `before`, applies `ops` as one batch, and compares the result with `expect.document`. When `expect.error` is present, the batch MUST be rejected with that code and the document MUST equal `before`. When `expect.effects` is present, the side-effect ops the batch produced (protocol §6.1) MUST equal it, in order. Side effects are returned to the runner, not executed.

- **`catalog`** is a *mini catalog*: just enough for the client core. `slots` maps a component type to the slot names it accepts, with `"children"` listed when it accepts children. Types not listed accept any slot. Without `catalog`, every slot is accepted.
- **`limits`** overrides the defaults of [protocol §11](../protocol.md#11-limits-recommended-defaults) (`ops`, `nodes`, `depth`, `largeTreeNodes`, `liveTreeNodes`), so limits can be tested with small payloads.
- **`mode: "channel"`** applies the batch as a channel batch, with missing-reference tolerance ([streaming §2.4](../streaming.md#24-mapping-batches-to-views)).

For `limit_exceeded`, `expect.limit` (optional) names the limit that was hit and MUST equal the error's `limit` when present ([protocol §11](../protocol.md#11-limits-recommended-defaults)).

The `theme` op ([protocol §6.12](../protocol.md#612-theme)) sets or clears `document.theme` in the result, and an `id` that is not a theme id (or null) is `invalid_op` (`theme-op`). A `setState` op resolves `$env` references against `env` when it is applied (`set-state-env`).

The error codes are those of [protocol §6.1](../protocol.md#61-batch-semantics).

### `refresh`: state carried over by a refresh

```jsonc
{
  "kind": "refresh",
  "catalog": { "bindable": { "TextField": ["value"] } },   // mini catalog: bindable props per type
  "trigger": "recovery",                                  // or "explicit", with "keep": [...]
  "before": { /* Document as originally loaded */ },
  "currentState": { /* client state at the moment of refresh, before "outstanding" is dispatched */ },
  "outstanding": [ /* server actions dispatched just before the refresh, whose responses haven't arrived (optional) */ ],
  "after": { /* Document returned by the refresh */ },
  "expect": { "state": { /* resulting state map */ } }
}
```

Checks the carry-over rules of [protocol §6.10](../protocol.md#610-refresh): a recovery refresh keeps keys bound in both `before.root` and `after.root` (plain references in bindable props, anywhere in the tree including slots and fallbacks), and an explicit refresh keeps only `keep`. With `outstanding`, the actions are dispatched on `currentState`, showing their `optimistic` previews and setting their `pending` keys, and none is answered before the check: the previews aren't carried, and the `pending` keys stay `true`.

### `resolve`: client reference resolution

```jsonc
{ "kind": "resolve", "state": { "plan": "pro" }, "value": { "$state": "plan", "eq": "pro" }, "expect": true }
{ "kind": "resolve", "state": {}, "env": { "breakpoint": "md" }, "value": { "$env": "breakpoint", "eq": "md" }, "expect": true }
```

`expect` is compared exactly (no normalization). `breakpoints` (optional) is the catalog's breakpoint order, narrowest first ([catalog-format §2](../catalog-format.md#catalog)), which `min` compares positions in; without it, every `min` resolves to `null`. `env` (optional) is the client's **environment**: the facts that `$env` references read ([protocol §4.4](../protocol.md#44-environment-reference)). It has the keys `breakpoint` (a string), `orientation` (`"portrait"` or `"landscape"`), `colorScheme` (`"light"` or `"dark"`), and `reducedMotion` (a boolean), each optional: a key that is absent is a fact the client can't determine, and resolves to `null`. Without `env`, no fact is known. The runner hands the facts to the client's resolver as they are; deriving a breakpoint from a width is the `breakpoint` kind. `invalid: true` marks a `value` that is not schema-valid on purpose (an unknown `$env` key): the client resolves it as specified (`null`) instead of failing.

### `breakpoint`: client breakpoint selection

```jsonc
{ "kind": "breakpoint", "widths": { "sm": 0, "md": 600, "lg": 1024 }, "cases": [ { "width": 599, "expect": "sm" }, { "width": 600, "expect": "md" } ] }
```

`widths` maps each value of the `breakpoint` token group to its minimum width in px (distinct values, in any order). For each case the client's breakpoint function MUST return `expect` for that width: the value with the largest minimum width at most `width`, or the one with the smallest minimum width when the width is below all of them ([protocol §4.4](../protocol.md#44-environment-reference)). `width` may be fractional.

### `validate`: schema validity

```jsonc
{ "kind": "validate", "schema": "protocol", "def": "Op", "input": { ... }, "valid": false }
```

`schema` is `protocol` or `catalog`. `def` optionally selects a `$defs` entry (`Op`, `Action`, `Node`, `SectionRef`, `Theme`, `EnvRef`, ...) instead of the schema root. `pnpm spec:check` runs these against the JSON Schemas, and any JSON Schema 2020-12 validator must agree.

### `serialize`: server SDK output

```jsonc
{ "kind": "serialize", "description": "Button with server event", "as": "Node", "expect": { /* exact JSON */ } }
```

Each SDK has a matching test written in its own language that builds the described structure with its builders and asserts byte-for-byte equal canonical JSON (RFC 8785 JCS) against `expect`. The description is the spec, and the JSON is the oracle. `as` says what `expect` is: `Node` (default), `Document`, `Op`, `Batch`, or `Action`. `expect` follows the protocol's [canonical encoding](../protocol.md#1-conventions): fields equal to their default are omitted, so an SDK that writes out `"send": "none"` fails.

### `args`: server SDK event-args validation

```jsonc
{
  "kind": "args",
  "shape": "Item",
  "cases": [ { "name": "valid", "args": { "sku": "AB", "qty": 2 }, "valid": true }, { "name": "qty-numeric-string", "args": { "sku": "AB", "qty": "3" }, "valid": false } ]
}
```

`shape` names a type defined here in prose. Each SDK builds the equivalent args type natively (Zod, Pydantic, serde, ...) and, in **development mode**, asserts that validating each case's `args` succeeds exactly when `valid` is true. Validation is strict: **no type coercion** (the string `"3"` is not an integer).

Shapes:

- `Item`: an object with `sku`, a required string matching `^[A-Z]+$`; `qty`, a required integer greater than or equal to 1; and `note`, an optional string of at most 10 characters.
- `Limit`: an object with `limit`, a required integer from 1 to 24. (Used as a section's `params` shape by the `http` fixtures.)
- `Filter`: an object with `tags`, a required array of 1 to 3 strings; `sort`, an optional string that is `"price"` or `"name"`; `range`, an optional object with two required numbers `min` and `max`; and `exact`, an optional boolean.

Rules every shape follows:

- A number with a zero fractional part (`2.0`) is an integer: JSON compares numbers by value ([protocol §1](../protocol.md#1-conventions)).
- An optional property is either absent or of its type: `null` is invalid.
- Properties the shape doesn't list are accepted and ignored (dropped before the handler sees the args).

### `expand`: server SDK section expansion

```jsonc
{
  "kind": "expand",
  "mode": "production",                                    // or "development"; default "production"
  "sections": { "greeting": { "output": { /* Node or SectionRef, or null for nothing to show */ } }, "broken": { "error": "render_failed" } },
  "source": { /* Document containing section references */ },
  "expect": { "document": { /* wire Document */ } }        // or { "error": "<code>" } in development
}
```

Each SDK registers stub sections that return the given `output` (`null` being nothing to show, [sections §2](../sections.md#2-registering-sections)) or throw, expands `source` in the given mode, and compares the result with `expect.document`. Development mode adds `$src` to the root of each expansion ([sections §3.1](../sections.md#31-source-mapping)), so expected documents of development fixtures contain it and production ones don't. The stubs' outputs and the source may carry stale `$src` members, which the SDK drops. A section name not in `sections` is unregistered. The comparison includes the `sectionId` field stamped on `server` actions ([sections §5](../sections.md#5-global-events)). In development mode a failing reference without a fallback fails the whole expansion, and `expect.error` is its code: `unknown_section`, `invalid_params`, `render_failed`, or `section_depth_exceeded` ([sections §3](../sections.md#3-expansion-rules)).

### `progressive`: server SDK progressive documents

Checks [streaming §1](../streaming.md#1-progressive-documents): the NDJSON lines a view produces when parts of it are deferred, and the plain JSON document the same view produces for a client that doesn't accept NDJSON.

```jsonc
{
  "kind": "progressive",
  "description": "parts complete out of order",
  "mode": "production",                       // or "development"; default "production"
  "sections": { "recs": { "output": { /* Node, may hold markers */ } }, "broken": { "error": "render_failed" } },   // optional stubs, as in `expand`
  "source": {                                 // the Document the view returns; any node position may hold a defer marker
    "viewdat": "1.0", "path": "/home",
    "root": { "type": "Stack", "id": "root", "children": [
      { "defer": "recs", "placeholder": { "type": "Text", "props": { "text": "..." } }, "render": { "node": { /* Node or SectionRef */ } }, "order": 2 },
      { "defer": "deals", "placeholder": { /* ... */ }, "render": { "error": true }, "fallback": { /* Node */ }, "order": 1 }
    ] }
  },
  "expect": {
    "progressive": { "lines": [ { /* Document with "deferred" */ }, { "ops": [ /* one replace */ ] } ] },   // or { "plain": true } or { "error": "<code>" }
    "plain": { "document": { /* Document */ } }                                                               // or { "error": "<code>" }
  }
}
```

A **defer marker** `{ "defer", "placeholder", "render", "fallback"?, "order"? }` stands for the SDK's `defer(id, placeholder, render, { fallback })`. It may appear wherever a node may appear: in `source`, in a section stub's `output`, and inside another marker's `render.node` (where it is awaited inline). `render` is what the render does:

| `render` | The render... |
|---|---|
| `{ "node": X }` | returns `X`: a Node or SectionRef, which may contain further markers. |
| `{ "error": true }` | throws. |
| `{ "timeout": true }` | never finishes. Runners configure a short defer timeout (the TypeScript runner uses 150 ms), so it fails after every ordered part has completed. |

The runner registers the stub sections, registers a view at `source.path` that returns `source` (markers turned into defers), and loads it twice:

1. **As an NDJSON client** (`Accept: application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9`). Streamed parts complete in `order`, lowest first: the runner lets one part's render finish (return or throw), waits until its line (if any) has been written, then lets the next one finish. Every line of the response is collected. A part whose render is cancelled (its placeholder didn't survive, or the response ended) never finishes: runners treat cancellation, such as a dropped future or task, as settled, so they don't wait for it. A non-2xx response is `{ "error": <its error code> }`, and a plain JSON response is `{ "plain": true }`.
2. **As a plain JSON client** (`Accept: application/vnd.viewdat+json`), with every render finishing immediately. The result is `{ "document": <body> }` or `{ "error": <code> }`.

Each line and the plain document are compared **exactly** as canonical JSON (RFC 8785), not normalized. Details the fixtures pin down, besides the rules of streaming §1.1–1.3:

- For a placeholder that already has a different id, runners build the source, calling `defer()`, inside the view's render, so the response fails with `500 internal`. In an SDK where `defer()` aborts instead of raising (Rust panics), the runner checks for that abort.
- Parts are streamed even if they finish before line 1 is written.
- A deferred render's output is expanded with the section rules of its mode, and a failure there (development) fails the part, so its fallback is used or its id stays unresolved. `server` actions in the deferred node get the `sectionId` of the innermost enclosing reference with an id ([sections §5](../sections.md#5-global-events)).

### `stream`: server SDK live channels

Checks the server side of [streaming §2.2–2.3](../streaming.md#22-connection): the initial messages of a stream connection, replay, delivery, and per-subscriber expansion of published section references.

```jsonc
{
  "kind": "stream",
  "description": "replay from Last-Event-ID",
  "retain": 3,                                     // optional: the replay buffer keeps the last N batches per channel (default 1000)
  "limits": { "maxChannelsPerConnection": 2, "maxReplay": 2 },     // optional stream limits (streaming §2.8); also maxConnectionsPerUser, maxConnections, maxBufferedBytes
  "anonymous": false,                              // optional: true builds the app without authentication, so every connection is anonymous
  "authorized": ["order/1", "a,b"],                // channel names the app's authorization allows; all others are forbidden
  "sections": { "orderStatus": { "output": { /* Node */ } } },    // optional stubs, as in `expand`
  "history": [ { "channel": "order/1", "ops": [ /* source Op */ ] } ],   // published in order before connecting
  "connect": { "channels": "order%2F1,a%2Cb", "lastEventId": "order%2F1:2", "locale": "en" },  // raw query value, raw headers; each optional
  "expect": [ /* the channel messages after the hello, in order */ ],
  "others": [
    { "user": "u2", "locale": "fr", "channels": "order%2F1", "expect": [ /* its initial messages */ ] },   // optional more connections
    { "user": "u1", "expect": { "status": 429, "error": "too_many_connections" } }                       // or a refusal (see below)
  ],
  "steps": [
    { "publish": { "channel": "order/1", "ops": [ /* source Op */ ] } },
    { "messages": [ /* every channel message received since the previous check */ ] },
    { "messages": [ /* ... */ ], "from": 1 }          // the same, for others[0]
  ]
}
```

The runner builds an app whose authentication yields user `"u1"` (or the step's `user`) and whose authorization allows exactly the `authorized` names, registers the stub sections, and publishes `history` through the SDK's `publish` (so seqs start at 1 per channel). It then opens `GET /_viewdat/stream?channels=<connect.channels>` (no query when `channels` is absent) with `Last-Event-ID: <connect.lastEventId>` when given, and reads the SSE body:

- The first message is the hello: an object whose only possible member is `recoveryWindow` ([streaming §2.2](../streaming.md#22-connection)), so `{}` by default.
- The following messages are compared with `expect`, exactly and in order. The spec only orders messages within a channel. These fixtures publish one batch at a time, and the official SDKs deliver batches in publish order on one instance, so the exact comparison holds. A runner for an SDK that doesn't MAY compare per channel instead. A connection sends nothing else on its own, so the runner can wait briefly after the last expected message to check that nothing more arrives.
- `others` are opened in order after the main connection, each as its `user` with its `locale` (`Viewdat-Locale`), and their initial messages are compared with their `expect`. A `messages` step with `from: n` checks `others[n - 1]`; without it, the main connection.
- An `others` entry whose `expect` is an object instead of a list is a connection the server must **refuse**, with exactly that `status` (`429` or `503`) and `error` code, and `Retry-After` equal to `retryAfter` (absent `retryAfter`: no such header). `429 too_many_connections` carries none, and `503 overloaded` carries `"5"`. A refused connection holds nothing, and a `messages` step must not name it. `user` defaults to `"u1"`, and `anonymous` fixtures ignore it. `503 shutting_down` is not covered here: it needs a shutdown step, so each SDK tests it in its own suite.
- Stub sections may declare `varies` (default: everything), and `{user}` and `{locale}` in their output's strings are replaced with the render context's user and locale, so a fixture can tell whose render a subscriber got.
- Steps run in order. `publish` publishes through the SDK. `messages` compares every message received since the previous check.
- A client changes its channels by reconnecting ([streaming §2.2.1](../streaming.md#221-changing-the-channel-set)), so a fixture expresses a change as another connect, with `lastEventId` for what the client already applied.

Messages are compared exactly as canonical JSON (RFC 8785). Published section references are expanded with production rules whatever the mode ([streaming §2.2.2](../streaming.md#222-expansion-failures-per-subscriber)). Details the fixtures pin down, besides the rules of streaming §2:

- Names in `channels` are decoded with plain percent-decoding (`+` is a plus sign).
- A rendered variant is shared only if every section it expanded (nested ones and `ctx.section()` calls included; an unregistered or failing section counts as varying on everything) varies on no more than the dimensions it was keyed by. Otherwise its subscribers are regrouped by the wider set of dimensions and each new group gets its own render, and later publishes of the same sections are keyed by the wider set up front.
- `limits` configures the stream options of the same names ([streaming §2.8](../streaming.md#28-limits)); the others keep their defaults. The main connection counts toward `maxConnectionsPerUser` (as its user) and `maxConnections`. A forbidden channel uses one of the `maxChannelsPerConnection` slots.

Framing is fixed by streaming §2.2 and checked byte for byte in each SDK's own tests: the body starts with `retry: <ms>\n` followed directly by the hello's `data:` line, every message is one `data: <json>\n\n`, comments are `: ping\n\n`, and there are no `event:` or `id:` fields.

### `encode`: catalog-version encoding

Checks [catalog-format §3](../catalog-format.md#3-compatibility-rules) and [protocol §8](../protocol.md#8-versioning): what a server sends a client whose catalog is older than its own.

```jsonc
{
  "kind": "encode",
  "description": "a too-new component without a fallback is removed",
  "catalog": "fx",                 // a file in catalogs/ (or an inline catalog.json)
  "client": 7,                     // optional: the client's version, sent as Viewdat-Catalog: fx@7. Absent: no header (= the server's version)
  "mode": "production",            // or "development"; default "production"
  "as": "Document",                // or "Batch"; default "Document"
  "input": { /* wire-shaped Document or Batch, as source output */ },
  "expect": { "document": { /* ... */ } }   // or { "batch": { "ops": [...] } }, or { "status": 426, "error": "upgrade_required" }
}
```

The runner builds an app with the catalog and the mode, then goes through the SDK's HTTP handling (in process is fine), so `426` and `500` come out as they would in production:

- **`Document`:** registers a view at `input.path` that returns `input`, and sends `GET input.path` with `Accept: application/vnd.viewdat+json`, `Viewdat-Protocol: 1.0`, and `Viewdat-Catalog: <name>@<client>` when `client` is given.
- **`Batch`:** registers an event `fx.encode` at `/` that returns `input.ops`, and posts `{ "event": "fx.encode" }` to `/` with the same headers and `Content-Type: application/json`.

A `200` body is compared **exactly** as canonical JSON (RFC 8785) with `expect.document` or `expect.batch`. Any other status is compared with `expect.status`, and the body's `error.code` with `expect.error`. What a production server strips is logged, and the log isn't compared.

Details the fixtures pin down, besides the rules of catalog-format §3: an `apply` action's ops are checked like a batch; development fails with `500 catalog_incompatible` (`426` never happens in development); and a document's `theme` and a `theme` op pass through unchanged. The `env-refs` and `env-min` fixtures cover the server checks of [protocol §4.4](../protocol.md#44-environment-reference), with the `themed` and `responsive` catalogs, and `breakpoint-maps` covers [breakpoint maps](../catalog-format.md#breakpoint-maps).

The TypeScript SDK takes its catalog as Zod. Its runner converts the catalog file (`since` → `.meta({ since })`, `x-viewdat-since` on properties, token `$ref`s → `token(group)`); the Python and Rust SDKs load `catalog.json` directly.

### `http`: server HTTP behavior

Checks the server side of [HTTP](../http.md): statuses and error codes, routing, caching headers, conditional requests, compression, empty views, sealed args ([protocol §7.3.1](../protocol.md#731-sealed-args)), user identity ([protocol §14](../protocol.md#14-user-identity)), the CORS helper ([HTTP §9](../http.md#9-cross-origin-requests-cors)), themes ([HTTP §10](../http.md#10-theme-endpoint)), and the section and preview endpoints ([sections §6](../sections.md#6-section-manifest-for-editors)). Each fixture describes an app made of stubs and a list of requests to replay against it, in order, on one app instance.

```jsonc
{
  "kind": "http",
  "description": "Content-hash ETags and 304",
  "catalog": "fx",
  "mode": "production",                 // or "development"; default "production"
  "auth": true,                         // optional: an auth hook (below). Absent: none (anonymous)
  "maxBodyBytes": 256,                  // optional: the event body limit (default the SDK's, 1 MiB)
  "basePath": "/api",                   // optional: the app is mounted here (default: the root)
  "sealKeys": [ { "kid": "k1", "secret": "viewdat-test-secret-0123456789abcdef0123456789" } ],   // optional: sealed args
  "cors": { "origins": [ "https://app.example.com" ], "credentials": true, "headers": [ "X-Tenant" ] },                        // optional: the CORS helper
  "sectionsEndpoint": { "authorize": "allow" },                                                     // optional: enables the section manifest and preview endpoints (and the whole-document preview)
  "themes": { "brand@7": { "theme": { /* theme resource */ } }, "boom": { "throw": "oops" } },    // optional: a theme resolver (HTTP §10)
  "sections": { "boom": { "error": "render_failed" } },          // optional stubs, as in `expand`
  "views": {                            // path pattern → stub view
    "/": { "render": { "document": { /* Document; may hold section references */ } }, "varies": ["locale"], "reads": ["locale"], "cache": "public, max-age=60", "version": "v1" }
  },
  "events": [
    { "path": "/", "name": "cart.add", "args": "Item", "result": { "ops": [ /* Op */ ] } },   // a path-scoped event
    { "path": "/cart", "name": "cart.remove", "sealed": true, "result": { "ops": [] } },        // a sealed handler (needs sealKeys)
    { "name": "x.go", "result": { "throw": "db password=hunter2" } }                          // no path: a global event
  ],
  "requests": [
    {
      "description": "a matching If-None-Match is a 304",
      "method": "GET", "path": "/",
      "headers": { "If-None-Match": "{{a}}", "Viewdat-Protocol": null },
      "body": { "event": "cart.add" },
      "expect": {
        "status": 304,
        "headers": { "ETag": { "equals": "a" }, "Content-Encoding": null, "Cache-Control": "no-cache" },
        "body": null
      }
    }
  ]
}
```

**Building the app.** The runner creates an app with the fixture's catalog, mode, and `maxBodyBytes`, and registers:

- each **section** stub, as in `expand`. A stub with `params` registers the section with params validated strictly against that [args shape](#args-server-sdk-event-args-validation) (its manifest schema is generated from the same native type), and a stub with `meta` registers that `meta`;
- each **view** at its path pattern, with its `varies` and `cache` when given, and a version function returning `version` when given ([HTTP §3.1](../http.md#31-conditional-loads)). Its render does what `render` says (below), and reads the context dimensions listed in `reads` (`user` via `ctx.user`, `locale` via `ctx.client.locale`, `catalog` via `supports()`, and so on) so the development `varies` check ([HTTP §7](../http.md#7-caching)) has something to see. With `echoParams`, the render's document gets its root's `text` prop set to the path params, as `name=value` pairs sorted by name and joined with `&`, so a fixture can check what a pattern captured. A **section** stub takes `reads` too;
- each **event**, scoped to `path` or global without one, validating its args against the named [`args` shape](#args-server-sdk-event-args-validation) when `args` is given, and registered as sealed when `sealed` is `true`;
- with `sealKeys`, the app's seal keys, in the order given: the first seals and all open ([protocol §7.3.1](../protocol.md#731-sealed-args)). The runner builds the app's key set from the list (`{ kid: secret }` in an ordered map; a language whose maps are unordered passes the list as it is). Without `sealKeys`, no app seals, and `seal: true` or `sealed: true` is not used by the fixture;
- with `cors`, the app's CORS helper with `origins`, `credentials` (default `false`), and `headers` (default none) as its options. Without it, the app has no CORS helper. (Fixtures can't test startup errors, so an origin with a default port, `*`, and the like are unit tests of each SDK, listed in [HTTP §9](../http.md#9-cross-origin-requests-cors).) Likewise a sealed handler or `seal: true` without keys, an `authorize`-less endpoint config, and a short secret are SDK unit tests;
- with `basePath`, the app mounted under that path, as a framework's mount or router prefix would. Request paths include it (`/api/cart`), and everything else (view and event path patterns, a document's `path`, the sealed path) is relative to it (`/cart`). Patterns are written decoded (`/café`), and a request may spell the same path with percent-escapes (`/caf%C3%A9`);
- with `sectionsEndpoint`, the section endpoints enabled (`authorizePreview: authorize`), where `authorize` returns `true` for `"allow"` and `false` for `"deny"`, whoever asks. Without it, they are disabled, which is the default;
- with `themes`, a theme resolver ([HTTP §10](../http.md#10-theme-endpoint)): for an id listed it returns the `theme` resource (or throws an unexpected exception whose message is `throw`), and for any other id it returns null (`None`). Without `themes`, no resolver is registered, and the theme endpoint doesn't exist;
- with `auth: true`, an auth hook that reads `Authorization: Bearer <id>` and returns the user `{ "id": "<id>" }`, and without that header fails with the SDK's error for `401 unauthorized`. With `auth: "idless"`, a hook that returns the user `{ "name": "x" }` for every request, a user without an identity. Without `auth`, the app has no auth hook.

A stub's `render` or `result` is one of: `{ "document": D }` (a view returns `D`), `{ "empty": true }` (a view produces no content, [protocol §2.1](../protocol.md#21-empty-views): `null` in TypeScript, `None` in Python, `Document::empty()` in Rust; views only), `{ "ops": [...] }` (an event returns them), `{ "throw": "text" }` (raises an unexpected exception whose message is `text`), or `{ "error": { "code", "status", "message"?, "ops"? } }` (raises the SDK's error type, such as `ViewdatError`, with those fields).

**Source documents.** A stub view's `document` and an event's `ops` are *sources* ([sections §1](../sections.md#1-shape)): besides section references they may hold `"seal": true` on `server` actions. The runner returns them to the SDK's encoder as the author's input, so `seal: true` plays the part of the builder's `seal` option. In the expected `body` a sealed action has `sealed` instead of `args`, and because SDKs serialize the payload differently, `sealed` is written in its **opened form** `{ "kid", "e", "a", "p" }`: before comparing, the runner replaces each `sealed` string of the actual body whose MAC verifies under the fixture's keys with the object of its key id and decoded payload (a string that doesn't verify is left as it is, and so fails the comparison). The `viewdat` of a stub document is ignored: the SDK writes the protocol version ([protocol §8](../protocol.md#8-versioning)).

**Sending a request.** Each request is sent to the app's HTTP handler with these default headers, which `headers` extends, and where a `null` value removes a default:

- `Accept: application/vnd.viewdat+json`
- `Viewdat-Protocol: 1.0`
- `Content-Type: application/json` on `POST`

Other headers are sent as given, such as `Origin` and `Access-Control-Request-Method` for the CORS fixtures. Unless the fixture sets `basePath`, the app is mounted at the root of the test server, so the request path is the view path. A `body` that is a string is sent byte for byte, which is how fixtures send JSON that a parsed object can't express.

No `Accept-Encoding` is sent unless the fixture adds it. `{{name}}` in a header value is replaced with a header value captured earlier in the same fixture.

**Comparing the response.**

- `status` is compared exactly.
- `headers` lists only what is checked, by case-insensitive name. `null` means the header is absent. A string is compared exactly, except `Vary`, `Cache-Control`, `Allow`, `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`, and `Access-Control-Expose-Headers`, which are compared as sets of comma-separated items, case-insensitively. `{ "capture": "a" }` requires the header and remembers its value as `a`. `{ "equals": "a" }` and `{ "differs": "a" }` compare with a captured value (`differs` also passes when the header is absent). ETags are SDK-specific ([HTTP §3.1](../http.md#31-conditional-loads)), so fixtures only capture and compare them.
- `body` is compared after decoding the `Content-Encoding`. `null` means an empty body. Otherwise the body is JSON and is compared exactly as canonical JSON, with one exception: an `error` object is compared by `code`, and by `message` only when the fixture gives `message` as a boolean (`true`: present, `false`: absent). An absent `body` isn't checked.
- `bodyContains` (instead of `body`) passes when the JSON contains the given value: for an object, every member given is present with a value that contains the given one (so extra members are fine); arrays and scalars must be equal. It exists for the section manifest, whose `params` JSON Schemas legitimately differ in extra keywords between Zod, Pydantic, and `schemars`.
- `bodySorted: true` requires the raw decoded body text to be compact JSON with the keys of every object sorted by UTF-16 code unit (re-serializing its parse that way gives the same text). It checks the section manifest's determinism.

Details the fixtures pin down, besides the rules of the spec:

- Bodies of exactly 1024 bytes aren't compressed, 1025 to 4095 bytes get gzip, and 4096 and up get brotli, each falling back to the other.
- A `HEAD` gets a `GET`'s headers and no body.
- The query string isn't part of event routing.
- A cross-major `Viewdat-Protocol` is checked before the event is routed.

The `sealed` strings of requests are computed by [`scripts/seal.mjs`](../../scripts/seal.mjs), and every SDK must open them. `pnpm spec:check` verifies them, the opened `sealed` of expected bodies, and every request's verdict on each run, after checking the protocol's worked example against a hard-coded vector.

### `diff`: server SDK tree diffing

Checks `diff(before, after)` ([diff](../diff.md)), the SDK helper that turns two renderings of a node into ops.

```jsonc
{ "kind": "diff", "description": "a row removed and one added first", "before": { /* Node */ }, "after": { /* Node */ }, "expect": [ /* Op */ ] }
{ "kind": "diff", "description": "the roots' ids differ", "before": { /* Node */ }, "after": { /* Node */ }, "error": true }
```

Each SDK builds both nodes from the JSON (as `expand` does for documents), calls its `diff`, and compares the canonical JSON of the result with `expect` byte for byte. With `"error": true`, `diff` must fail instead of returning ops. `pnpm spec:check` also applies every `expect` to `before` with the reference op applier and checks that the result equals `after` (or `afterCanonical`, the canonical form a fixture gives when its `after` spells out defaults, since diff compares canonical encodings), so a fixture can't encode a wrong diff.

### `remote`: rewriting a platform's output

Checks the rewriting of remote sections ([sections §8.2](../sections.md#82-rewriting)) and the reading of a forwarded event's `sectionId` ([§8.3](../sections.md#83-events)).

```jsonc
{ "kind": "remote", "namespace": "acme", "path": "/menu/5", "document": { /* platform Document */ }, "expect": { "root": { /* Node */ }, "state": { }, "channels": [ ] } }
{ "kind": "remote", "namespace": "acme", "path": "/menu/5", "ops": [ /* Op */ ], "expect": [ /* Op: the ones the host owns dropped */ ] }
{ "kind": "remote", "namespace": "acme", "path": "/menu/5", "actions": [ /* Action */ ], "expect": [ /* Action */ ] }
{ "kind": "remote", "namespace": "acme", "path": "/menu/5", "refused": [ { "node": { } }, { "op": { } }, { "action": { } } ] }
{ "kind": "remote", "namespace": "acme", "path": "/menu/5", "limits": { "nodes": 7500, "treeDepth": 32, "bytes": 786432, "ops": 1000, "channels": 50, "channelBytes": 4096, "pathBytes": 2048 } }
{ "kind": "remote", "envelopes": [ { "sectionId": "/menu/5#recs", "expect": { "path": "/menu/5", "sectionId": "recs" } }, { "sectionId": "//x", "error": "invalid_request" } ] }
```

Each SDK rewrites the input with `namespace` and `path` and compares the result with `expect` as JSON (key order ignored). A document's `expect` holds its `root` (`null` for an empty view), `state`, and `channels`. Each entry of `refused` holds malformed output, which must fail to rewrite (or to parse once rewritten) with `remote_failed`. For `limits` ([sections §8.2](../sections.md#82-rewriting)), each SDK builds output that is exactly at each limit, which must rewrite, and one past it, which must fail with `remote_failed` (a path: must not be a platform path). For `envelopes`, each `sectionId` must split as `expect` says, or be refused with `invalid_request`. `pnpm spec:check` validates each rewritten node, op, and action against the protocol schema.

The rest of §8 is covered by each SDK's own tests, since it needs a second server: loading and the caching merge (§8.1), the forwarded event's body and the answer's mapping (§8.3), and a forwarded batch's signature, limits, and publishing (§8.4).

### `catalog-compat`: catalog evolution checker

```jsonc
{ "kind": "catalog-compat", "old": { /* catalog */ }, "new": { /* catalog */ }, "expect": ["removed_component:Badge"] }
```

`viewdat compat old new` must report exactly `expect` (as a set; an empty list means compatible). Violation codes, with their subjects:

| Code | Subject | Meaning |
|---|---|---|
| `removed_component` | `Name` | A component is gone. |
| `removed_prop` | `Name.prop` | A prop is gone. |
| `removed_event` | `Name.event` | An event is gone. |
| `removed_slot` | `Name.slot` | A slot is gone. |
| `children_removed` | `Name` | A component that accepted children no longer does. |
| `children_added` | `Name` | A component that accepted no children now does (children have no `since`; add a slot instead). |
| `children_narrowed` | `Name` / `Name.slot` | The children or a slot no longer accept a type they accepted. |
| `bindable_changed` | `Name.prop` | An existing prop became bindable, or stopped being bindable. |
| `removed_action` | `ns.action` | An app action is gone. |
| `removed_param` | `ns.action.param` | An app action parameter is gone. |
| `removed_token_value` | `group.value` | A token value is gone. |
| `made_required` | `Name.prop` / `ns.action.param` | An optional prop or parameter became required, or a new one was added as required. |
| `type_changed` | `Name.prop` / `ns.action.param` | A prop's or parameter's JSON `type` changed. |
| `since_too_low` | `Name`, `Name.prop`, `Name.event`, `Name.slot`, `ns.action`, `ns.action.param`, or `group.value` | Something new has a `since` that isn't above the old catalog's `version`. Not reported when `version` didn't increase. |
| `since_lowered` | as above | The `since` of something both catalogs have went down. |
| `since_too_high` | `Name`, `Name.prop`, `Name.event`, `Name.slot`, or `ns.action` | A `since` (or `x-viewdat-since`) above the new catalog's `version`. |
| `token_since_too_high` | `group.value` | A token value's `since` above the new catalog's `version`. |
| `unknown_component` | `Name.Missing` / `Name.slot.Missing` | `children.types`, a slot's `types`, or `deprecated.use` names a component the catalog doesn't have. |
| `unknown_prop` | `Name.prop` | `bindable` names a prop the component doesn't have. |
| `unknown_action` | `ns.action.Missing` | An action's `deprecated.use` names an action the catalog doesn't have. |
| `defs_mismatch` | `tokens.group` | `$defs` disagrees with `tokens`. |
| `breakpoints_mismatch` | none | `breakpoints` doesn't list exactly the values of the `breakpoint` group. |
| `breakpoints_in_params` | `ns.action.param` | An app action param is marked `x-viewdat-breakpoints` (breakpoint maps are for component props). |
| `breakpoints_reordered` | none | Two breakpoints listed in the old `breakpoints` are in the other order in the new one. |
| `catalog_renamed` | none | The catalog's name changed. |
| `part_changed` | `part.version` | A part version in the old `parts` was removed, or is adopted at another catalog version. |
| `part_since_too_high` | `part.version` | A part version adopted at a catalog version above `version`. |
| `part_not_increasing` | `part.version` | A newer part version is adopted no later than an older one. |
| `version_not_increased` | none | Something was added, but `version` didn't increase. |

### `dispatch`: client action dispatch

Dispatcher behavior, driven by a fake transport and a fake clock:

```jsonc
{
  "kind": "dispatch",
  "description": "drop is scoped by concurrencyKey",
  "catalog": { "actions": ["toast.show"] },     // app actions the app implements
  "env": { "breakpoint": "md" },                // optional: the client's environment facts, as in `resolve`
  "document": { /* Document */ },
  "steps": [
    { "dispatch": { /* Action */ }, "node": "promo" },   // dispatch, optionally from node "promo"'s event
    { "respond": 0, "ops": [ /* Op */ ] },               // answer request #0 with 200 { ops }
    { "respond": 1, "status": 409, "body": { /* ErrorResponse */ } },   // or a non-2xx response
    { "respond": 2, "networkError": true },              // or a transport failure
    { "advance": 300 },                                  // advance the fake clock (ms)
    { "online": false },                                 // change connectivity
    { "channel": [ /* Op */ ] },                         // apply a channel batch (streaming §2.4)
    { "check": { /* Check */ } }                         // assert intermediate results
  ],
  "expect": { /* Check, at the end */ }
}
```

The runner loads `document` into a view whose transport records every event request (numbered from 0 in send order) and answers each one only when a `respond` step names it. App actions listed in `catalog.actions` are handled by recording them. Any other namespaced action is unknown. After each step the runner lets all pending work settle (promises, but not timers) before running the next.

A **Check** asserts any of:

| Field | Compared with |
|---|---|
| `requests` | Every event request sent so far, in send order, as its POST body (`{ event, args?, state?, sectionId?, sealed? }`). |
| `cancelled` | Indices of the requests cancelled so far. |
| `state` | The full state map. |
| `root` | The full tree. |
| `log` | Everything handed to the host so far, in order: app actions and `navigate`, `back`, `openUrl`, and `refresh` actions, with references resolved, defaults omitted, and `once` stripped. A recovery refresh is logged as `{ "do": "refresh", "recovery": true }`. Refreshes are logged, not performed. |
| `diagnostics` | Diagnostic codes reported so far, in order: `unknown_action` (§7.1), `invalid_action` (a `navigate` to a URL, §7.2), `invalid_batch` (§6.1), `invalid_optimistic` and `optimistic_conflict` (§7.3.2), and `url_blocked` (§7.5). |

Responding to a cancelled request is allowed and must have no effect.

`state` and `root` are what the view shows, with every pending optimistic preview applied ([protocol §7.3.2](../protocol.md#732-optimistic-ops)). The `optimistic-*` fixtures pin down when a preview goes up, how it is reapplied over responses and channel batches, and how it ends.

A `server` action's `sealed` ([protocol §7.3.1](../protocol.md#731-sealed-args)) goes into the request unchanged, as `sealed` in place of `args` and next to `event`, `state`, and `sectionId`, and is never resolved or interpreted (`server-echoes-sealed`).

## Layout

```
fixture.schema.json
catalogs/*.json        catalogs the encode and http fixtures name
fixtures/
  apply/*.json
  refresh/*.json
  resolve/*.json
  validate/*.json
  serialize/*.json
  expand/*.json
  diff/*.json
  breakpoint/*.json
  catalog-compat/*.json
  dispatch/*.json
  args/*.json
  progressive/*.json
  stream/*.json
  encode/*.json
  http/*.json
```

The suite grows with every bug that reaches a client or SDK: each fix adds a fixture.

## Runners

- `packages/conformance` runs `apply`, `refresh`, `resolve`, `breakpoint`, `validate`, and `dispatch` against `@viewdat/client`, and exports the fixtures as data.
- Each server SDK reads the fixtures from this directory in the repository (`spec/conformance`, found relative to the SDK; nothing is copied) and implements `serialize`, `expand`, `args`, `progressive`, `stream`, `encode`, `http`, and `diff` runners in its own test framework. `packages/conformance` exports the fixtures as data too (`fixtures(kind)`).
- `catalog-compat` is run by `viewdat compat` (the TypeScript CLI), and by any SDK that has its own catalog-evolution checker.
