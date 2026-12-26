# Viewdat Protocol: HTTP Transport

**Status:** Stable · **Protocol version:** 1.0 (changes follow the minor-version rules in [protocol §8](protocol.md#8-versioning))

The HTTP transport maps views and their events onto plain HTTP. A view's **path** is both where its document is fetched and where its events are posted, so each view owns its events.

## 1. Base URL

A client is configured with a `baseUrl` (e.g. `https://api.example.com/ui`). The view at path `/cart` lives at `{baseUrl}/cart`. Query strings are part of the path (`/search?q=shoes`).

View paths may contain `:param` segments (`/items/:id`). A request matches the most specific pattern: compared segment by segment, a literal segment beats a `:param` segment, so `/items/new` wins over `/items/:id` whatever the registration order. A pattern is written decoded (`/café`), and the request path is split at `/` first, then each segment is percent-decoded **once**: `/caf%C3%A9` matches `/café`, `%2F` never separates segments, and `/%2561dmin` is not `/admin`. Two patterns that differ only in parameter names are the same pattern, and registering one twice is a startup error.

The last segment of a pattern may be a **rest segment**, `:name*`, which matches zero or more remaining segments (`/docs/:path*` matches `/docs`, `/docs/a`, and `/docs/a/b`). Its value is those segments, each percent-decoded once, joined with `/`: `""` for `/docs`, `"a/b"` for `/docs/a/b` (a trailing slash is ignored, as everywhere). A rest segment is the least specific kind, after a literal and a `:param`, so `/docs/:path*` is tried after `/docs/intro` and `/docs/:slug`; it never matches a path with an empty segment (`/docs/a//b`) or a segment that decodes to `/` (`/docs/a%2Fb`), so two request paths never give one value. A rest segment anywhere but last is a startup error. `/:path*` matches every path and suits a catch-all view: its render throws `not_found` (status `404`) for paths it doesn't know.

## 2. Headers

Request headers sent by clients. **Required** says what a client sends: MUST, SHOULD, or MAY, per RFC 2119.

| Header | Example | Required | Meaning |
|---|---|---|---|
| `Accept` | `application/vnd.viewdat+json` | MUST | Use `application/vnd.viewdat+ndjson` to accept progressive documents ([streaming](streaming.md#1-progressive-documents)). |
| `Viewdat-Protocol` | `1.0` | MUST, on every request | The client's protocol version. On an event it is also the CSRF defense ([security](../docs/guide/security.md)), so servers answer one without it with `400 missing_protocol`. A view load or stream connect without it is treated as `1.0`. |
| `Viewdat-Catalog` | `shop@14` | SHOULD | Catalog name and version compiled into this client. |
| `Viewdat-Platform` | `ios`, `android`, `web` | SHOULD | |
| `Viewdat-App-Version` | `3.2.1` | MAY | The app's own version, for analytics and gating. |
| `Viewdat-Locale` | `fr-CA` | SHOULD | The single locale the app has resolved for this user (the one its own native strings use). It is the **only** locale input: servers localize all text for it, and never read `Accept-Language`, which Viewdat clients don't send. A request without it gets the server's default locale. |
| `Viewdat-Timezone` | `America/Toronto` | SHOULD | IANA time zone. Servers format dates and times for it. |
| `Accept-Encoding` | `br, gzip` | SHOULD | See §8. On the web and in React Native the platform's HTTP stack sets it, and the client can't. |
| `If-None-Match` | `"d-7f3a9c"` | MAY | On view loads, only when the client holds the unmodified document with that `ETag` (§3.1). |
| `Viewdat-Idempotency-Key` | `9b2f…` (UUID v4) | MUST, on events | Identifies one event request across network-level retries (§5). |
| `Last-Event-ID` | `order%2F881:42` | MAY, on stream connects | The highest `seq` applied per channel, on a reconnect ([streaming §2.3](streaming.md#23-ordering-and-gaps)). |

**Missing and malformed headers.** Servers handle client headers the same way in every SDK:

- `Viewdat-Protocol` that isn't `MAJOR.MINOR` is `400 invalid_request`. A different major version is `426 protocol_unsupported`. Any minor version of the server's major is served, with output limited to what that minor version allows ([protocol §8](protocol.md#8-versioning)). A handler that needs a newer minor than the client's says so with `426 upgrade_required`.
- `Viewdat-Catalog` absent means the client has the server's own catalog version. A value that isn't `name@version` (a catalog name as in [catalog-format §2](catalog-format.md#catalog) and a version of 1 to 9 digits) is `400 invalid_request`. A different catalog name is `400 catalog_mismatch`. A version newer than the server's catalog is treated as the server's version.
- Unknown `Viewdat-*` headers are ignored.
- Server-to-server requests between a remote section's host and platform also carry `Viewdat-Signature`, on batches the platform forwards ([sections §8.4](sections.md#84-channels)).

Authentication uses whatever the app uses (cookies, `Authorization` bearer tokens). Clients expose a hook for adding headers to every request.

Responses carry `Content-Type: application/vnd.viewdat+json` (or `+ndjson`) and `Viewdat-Protocol` with the server's protocol version ([protocol §8](protocol.md#8-versioning)).

**Overload.** `429` and `503` mean "try again later", usually with a `Retry-After`. A view load retries up to 3 times, waiting `Retry-After` (else 1, 2, then 4 s) plus random jitter of up to 50%, and then shows its error UI. Stream connects follow [streaming §2.5](streaming.md#25-reconnects-and-recovery-storms). An event that got a response is never retried (§5). Clients SHOULD cap a `Retry-After` they honor at 30 s.

## 3. Loading a view

```
GET {baseUrl}{path}
→ 200 Document
→ 204 (an empty view, §3.2)
```

- `3xx` redirects are followed. The resulting document's `path` is the canonical path.
- `204`: the view is empty ([§3.2](#32-empty-views)).
- `401`/`403`: the client invokes the app's `onUnauthorized` hook (e.g. show login).
- `404`: the client renders its configured not-found UI.
- `429`/`503`: the client retries, showing its loading UI meanwhile (§2, Overload).
- Other errors: the client renders its configured error UI with a retry option.

### 3.1 Conditional loads

Servers SHOULD send an `ETag` with every document. A client that holds the **unmodified** document for that ETag (a prefetched or persisted copy, or a mounted view that has applied no ops since it loaded) SHOULD send `If-None-Match` when it reloads the view (`refreshOnFocus`, prefetch revalidation, reconnecting after being offline). A `304 Not Modified` means "keep what you have", and the client re-initializes from its held copy exactly as if the document had been sent again.

- A client MUST NOT send `If-None-Match` for a view whose tree or state has changed since it loaded, because a `304` would then keep a tree the server never sent.
- ETags are **opaque and SDK-specific**. Clients and caches compare them only for equality and never parse them. A fleet that mixes SDKs (or SDK versions) gets cache misses, not errors, because a differently computed ETag simply doesn't match.
- The ETag covers the encoded document, so it changes with anything that changes the output (data, locale, catalog version). SDKs compute it automatically by hashing the output. That saves transfer and client work, but not the render.
- To skip the render too, a view can declare a cheap **version function** (`etag: (ctx) => cart.updatedAt`). The SDK combines it with the request's varying headers and answers `304` before rendering when it matches. A version-function ETag includes the user's identity ([protocol §14](protocol.md#14-user-identity), resolved only here) unless the view's `varies` excludes `user`, so one user's ETag never matches another's.
- A `304` carries the same `ETag`, `Vary`, and `Cache-Control` as the `200` it stands for, and no body. One exception: a `304` answered before the render, from a version function, in an app that has remote sections ([sections §8.1](sections.md#81-loading)). Their platforms' limits on caching aren't known without the render, so that `304` MUST leave out `Cache-Control` (a cache then keeps the one it stored with the `200`), and its `Vary` MUST name every dimension. `If-None-Match` is compared weakly (a `W/` prefix is ignored), may list several ETags, and `*` matches any.

### 3.2 Empty views

An empty document that has nothing else ([protocol §2.1](protocol.md#21-empty-views): `root: null`, and every other field at its default) is answered with `204 No Content`. A handler produces it by returning no content (`null` in TypeScript, `None` in Python and Rust) or by returning such a document. The SDK decides after encoding. Only a document that encodes as exactly `{ "viewdat", "path", "root": null }` becomes a `204`, and only when its path is the one a document gets when the view leaves it out (the request's path, query included). Any other empty document is a `200`.

- The response has **no body** and no `Content-Type` or `Content-Encoding`. It carries `Viewdat-Protocol`, and the same `ETag`, `Cache-Control`, and `Vary` as a document would ([§3.1](#31-conditional-loads), [§7](#7-caching)): the ETag is computed over the empty output, so it differs from any document's, and a version function (`etag`) applies unchanged.
- A conditional load works as for a document: when `If-None-Match` matches the ETag, the answer is `304` (before rendering, when the view has a version function), with the same `ETag`, `Vary`, and `Cache-Control`. A client that holds an empty result for a view and its ETag sends `If-None-Match` as if it held the unmodified document.
- A progressive request (`Accept: application/vnd.viewdat+ndjson`) gets the same plain `204`: there is nothing to stream ([streaming §1.1](streaming.md#11-request-and-response)).
- `HEAD` gets the headers of `GET` and no body, as always. Redirects and every error behave as for any view, and events posted to the view's path are routed as usual.

## 4. Events

```
POST {baseUrl}{path}
Content-Type: application/json

{
  "event": "cart.remove",
  "args": { "sku": "A" },
  "state": { "promo": "SAVE10" },
  "sectionId": "home-recs"
}

→ 200 { "ops": [ ... ] }
```

- Events are routed by `(path, event)` first: the handler is one that belongs to the most specific pattern matching the path ([§1](#1-base-url)), the pattern whose view a `GET` of that path loads. A less specific pattern that also matches is never tried, whichever events it has. If that pattern has no handler for the event, servers fall back to **global events** registered by name alone (used by [sections](sections.md#5-global-events), which can appear on any view). If neither matches, respond `400` with code `unknown_event`.
- `args` are the action's `args` with references resolved.
- `state` contains the keys selected by the action's `send`.
- `sectionId` is copied from the action's `sectionId` field when present ([protocol §7.3](protocol.md#73-server)). SDKs expose it to handlers as `ctx.sectionId`. Like `args`, it is untrusted input.
- `sealed` is copied from the action's `sealed` when present, unchanged, and sent **in place of** `args`. [Protocol §7.3.1](protocol.md#731-sealed-args) says how the server checks it.
- An event is checked in this order: parsing and routing (`400`, `404`), authentication (`401`, `403`), the seal (`400 invalid_seal`), then `args` and `state` validation (`400 invalid_args`, `400 invalid_state`). Then the handler runs. A bad seal is therefore never reported as bad `args`, and an unauthenticated caller learns nothing about seals.
- An empty batch, `{ "ops": [] }`, is valid.
- Servers SHOULD answer with `200` even for *domain* failures like validation errors, and express them as ops (e.g. `replace` an error message). Non-2xx is for real failures.

## 5. Idempotency and retries

- A client MUST send `Viewdat-Idempotency-Key` (a UUID v4) on every event request. It MAY retry a request that failed at the network level, and MUST send the same key on each retry. Servers SHOULD deduplicate when the event is not naturally idempotent.
- **Single-flight.** A retry with the same key that arrives while the first attempt is still running waits for its result instead of running the handler again. SDKs keep an in-process map of in-flight requests keyed by (identity, idempotency key) for this, next to the pluggable result store.
- **A client that disconnects doesn't stop its event.** The handler runs to its end and its response is stored, so a retry gets that result.
- **A result that can't be stored is still sent.** When the store fails after the handler ran, the server logs it and answers normally.
- Clients MUST NOT retry after receiving any HTTP response.

## 6. Errors

Non-2xx responses MAY carry:

```json
{ "error": { "code": "cart.not_found", "message": "That cart no longer exists." }, "ops": [ { "op": "run", "action": { "do": "refresh" } } ] }
```

If `ops` is present, the client applies it ([protocol §6.1](protocol.md#61-batch-semantics)), then runs the action's `onError`. `message` is for developers and logs. Clients do not show it unless the app chooses to.

**Messages in production.** In production ([protocol §13](protocol.md#13-development-and-production-modes)), a response with a status of 500 or more carries only `code` (and `ops`, if any), never `message`, whatever raised it: exception text can hold secrets, hostnames, or query fragments. The server logs the details instead, with the method, path, and event or section. Responses below 500 MAY carry `message`. Development sends every message.

Error responses carry `Cache-Control: no-store`. A `405` also carries `Allow`.

| Status | Client behavior |
|---|---|
| `400` | Invalid request (bad event or args). Run `onError` and emit a diagnostic. |
| `401`/`403` | `onUnauthorized` hook, then `onError`. |
| `404` | The view is gone. Apply `ops` if present, otherwise `onError`. |
| `409` | The client is out of sync. Apply `ops` (usually `refresh`), otherwise perform a recovery refresh, which keeps bound input ([protocol §6.10](protocol.md#610-refresh)). |
| `426` | Upgrade required: the client's protocol or catalog is too old. The client invokes the app's `onUpgradeRequired` hook. |
| `429`, `503` | Overloaded. Events: `onError`, with no retry (§5). View loads and stream connects: retry (§2, Overload). |
| `5xx` | `onError`, with no retry (§5). |

Standard error codes. Apps add their own namespaced codes (`cart.not_found`).

| Code | Status | Meaning |
|---|---|---|
| `unknown_event` | 400 | No handler for `(path, event)` and no global event of that name (§4). |
| `invalid_request` | 400 | The body isn't a valid event request, or (for the whole-document preview, [sections §6.3](sections.md#63-whole-document-preview)) isn't `{ "document": <source document> }`. |
| `invalid_args`, `invalid_state` | 400 | `args` or the sent `state` failed the handler's schema. |
| `invalid_seal` | 400 | A sealed handler got an event whose `sealed` is missing or doesn't verify, or a handler that isn't registered sealed got a `sealed` ([protocol §7.3.1](protocol.md#731-sealed-args)). |
| `invalid_params` | 400 | The `params` of a section preview failed the section's schema ([sections §6.2](sections.md#62-endpoints)). |
| `missing_protocol` | 400 | An event request without `Viewdat-Protocol` (a CSRF defense, [security](../docs/guide/security.md)). |
| `catalog_mismatch` | 400 | `Viewdat-Catalog` names a different catalog than the server's. |
| `unauthorized`, `forbidden` | 401, 403 | Authentication or authorization failed. |
| `invalid_signature` | 401 | A batch a platform forwards has a `Viewdat-Signature` that is missing, from an unknown key, wrong, or older than 300 s ([sections §8.4](sections.md#84-channels)). |
| `not_found` | 404 | No view at this path. |
| `unknown_theme` | 404 | No theme with this id ([§10](#10-theme-endpoint)). |
| `method_not_allowed` | 405 | Not `GET`/`HEAD` (views) or `POST` (events), or the wrong method for a stream, section, theme, or preview endpoint. |
| `payload_too_large` | 413 | An event request body, or a batch a platform forwards, over the server's limit (default 1 MiB). |
| `unsupported_media_type` | 415 | An event request that isn't `application/json`. |
| `protocol_unsupported` | 426 | The client's protocol major version isn't supported. |
| `upgrade_required` | 426 | The client is too old for what it asked: the document's root is newer than the client's catalog and has no fallback ([catalog-format §3](catalog-format.md#3-compatibility-rules)), or a handler needs a newer protocol minor than the client's ([protocol §8](protocol.md#8-versioning)). |
| `too_many_connections` | 429 | A stream connect past the per-user connection limit ([streaming §2.8](streaming.md#28-limits)). The client backs off as for any overload. |
| `render_failed`, `section_depth_exceeded` | 500 | The section of a preview failed ([sections §6.2](sections.md#62-endpoints)). |
| `internal` | 500 | An unhandled server error, including a configuration error such as a user without an identity, raised where an identity is needed ([protocol §14](protocol.md#14-user-identity)). |
| `remote_failed` | 502 | A remote section's platform didn't answer, or answered something other than a document or batch, or refused the host's credentials ([sections §8](sections.md#8-remote-sections)). |
| `overloaded` | 503 | The server is at capacity (for example the per-process stream connection limit). Sent with `Retry-After`. |
| `shutting_down` | 503 | The server is draining and accepts no new stream connections. Sent with `Retry-After: 1`. |

Per-channel codes appear in a channel's error message on the stream, never as a response status ([streaming §2.2](streaming.md#22-connection)): `forbidden` (not authorized) and `too_many_channels` (past the per-connection channel limit, [streaming §2.8](streaming.md#28-limits)).

In development, SDKs also fail responses with `500` for output bugs: `catalog_incompatible` (output too new for the client's catalog), `invalid_output` (output that fails the catalog's schemas, a bad `$env` reference, [protocol §4.4](protocol.md#44-environment-reference), or a bad theme, [§10](#10-theme-endpoint)), `undeclared_varies` (a render read a dimension its `varies` doesn't declare, §7), and the section expansion codes of [sections §3](sections.md#3-expansion-rules).

Codes that never appear in a response's `error.code` are listed where they are used: why a client rejected a batch in [protocol §6.1](protocol.md#61-batch-semantics), and what it reports to the app's diagnostic hook in [protocol §12](protocol.md#12-diagnostics). The `onError` context also carries the client-side codes `offline` and `network`, and `http_<status>` when an error body has no code ([protocol §7.3](protocol.md#73-server)).

## 7. Caching

Event responses MUST NOT be cached: they carry `Cache-Control: no-store`. Documents are personalized by default, so servers send `Cache-Control: private, no-cache` (cacheable by the client, revalidated with the ETag) unless a view says otherwise.

A view that isn't personalized can be shared-cached. It declares what its output depends on, the same way sections do (`varies: ["locale", "catalog"]`), and the SDK derives the `Vary` header from that:

| `varies` entry | Adds to `Vary` |
|---|---|
| `locale` | `Viewdat-Locale` |
| `timezone` | `Viewdat-Timezone` |
| `platform` | `Viewdat-Platform` |
| `catalog` | `Viewdat-Catalog` |
| `user` | (not shared-cacheable: `private` is forced) |

`Accept`, `Viewdat-Protocol`, and the response encoding are always in `Vary`. A view that doesn't declare `varies` is treated as varying on everything, including `user`. Keep `varies` small: every entry multiplies the number of cached copies.

**Development check (SHOULD).** `varies` is explicit, so a render that reads a dimension it didn't declare would serve one request's output to another. In development mode, SDKs SHOULD fail such a render (a view or a [section](sections.md#2-registering-sections)) with `500 undeclared_varies`, naming the dimension. The dimensions read are `user` (via `ctx.user` or the identity), `locale` (via `ctx.client.locale`), `catalog` (via `supports()` or the catalog version), and `timezone` and `platform` (via `ctx.client`). A render that declares no `varies` varies on everything and can't fail. Production does no tracking.

## 8. Compression and encodings

- **Compression is required.** Clients send `Accept-Encoding` (usually set by the platform, §2). Servers MUST compress responses larger than 1 KiB with an encoding the request accepts (brotli or gzip, honoring `q=0`), and send responses of 1 KiB or less uncompressed. The official SDKs use gzip below 4 KiB and brotli (quality 3) from 4 KiB, each falling back to the other when it isn't accepted. Progressive responses are the exception ([streaming §1.1](streaming.md#11-request-and-response)).
- **JSON** (`application/vnd.viewdat+json`, `+ndjson`) is the only encoding every client and server MUST support.
- **Other encodings MAY be negotiated** through `Accept` using the `+<encoding>` suffix convention (for example `application/vnd.viewdat+cbor`), if they represent the same data model losslessly. Conformance fixtures are defined on the data model, so they apply unchanged. Protocol 1.0 defines none ([why](../docs/guide/design.md#json-on-the-wire-with-negotiable-encodings)).

## 9. Cross-origin requests (CORS)

A web client served from another origin than its server (for example `app.example.com` calling `api.example.com`) needs CORS. Viewdat's CSRF defense relies on it: an event must carry `Viewdat-Protocol` and `Content-Type: application/json` (§2, §4), which a browser only sends cross-origin after a preflight the server approves. A server that approves every origin turns that defense off.

**The CORS helper (normative).** Every official SDK ships a helper, configured as `cors: { origins: [...], credentials?: boolean }`, that implements exactly the rules below. Apps that use another mechanism (a framework's middleware, a proxy) MUST produce the same behavior. CORS is **off by default**: an app without the option adds no CORS headers. Same-origin deployments and native apps (which aren't subject to CORS) need none of this.

**Configuration.**

- `origins` is a list of exact origins in the serialized form browsers send in `Origin`: `scheme://host[:port]`, lower-case, with no path, no trailing slash, and no query. `https://app.example.com` and `http://localhost:5173` are valid. Anything else is a startup error, including `*`, `null`, an empty list, and an origin with its scheme's default port written out (`https://x:443`, `http://x:80`), which a browser never sends. (An API that really is public and credential-free writes its own middleware.)
- `headers` (optional) is a list of extra request header names an app's own clients send (a tenant or API-key header). They are appended to the fixed allow-list of rule 3. A name that isn't an HTTP token is a startup error.
- `credentials` (default `false`) adds `Access-Control-Allow-Credentials: true`, for apps that authenticate with cookies.

**Behavior.** Let `O` be the request's `Origin` header. `O` is **allowed** when it equals one of `origins` byte for byte (no case folding, no prefix or suffix matching, no scheme or port defaults). The helper covers every endpoint of the app, including `/_viewdat/*`, and every status (an error response from an allowed origin carries the CORS headers too, so the client can read it).

1. **Every response** gets `Vary: Origin`, added to any `Vary` the app sets, whether or not the request had an `Origin` or it was allowed, so a shared cache never serves one origin's headers to another.
2. **An allowed `O`:** the response gets `Access-Control-Allow-Origin: O` (the matched origin, never `*`), `Access-Control-Expose-Headers: ETag, Viewdat-Protocol, Retry-After`, and, when `credentials` is set, `Access-Control-Allow-Credentials: true`.
3. **A preflight** is an `OPTIONS` request with an allowed `Origin` and an `Access-Control-Request-Method` header. The helper answers it itself, before routing and authentication, with `204`, an empty body, the headers of rule 2 (minus the expose header, which only applies to actual responses), and:
   - `Access-Control-Allow-Methods: GET, HEAD, POST`
   - `Access-Control-Allow-Headers: Content-Type, Authorization, Viewdat-Protocol, Viewdat-Catalog, Viewdat-Platform, Viewdat-App-Version, Viewdat-Locale, Viewdat-Timezone, Viewdat-Idempotency-Key, If-None-Match, Last-Event-ID`. This list is fixed: it is the request headers of §2 plus `Authorization` and `Content-Type`, plus the configured `headers`, and it never depends on `Access-Control-Request-Headers`, which is neither echoed nor checked. A header outside the list makes the browser reject the real request.
   - `Access-Control-Max-Age: 600`
4. **Anything else is handled as if the helper weren't there**, with only `Vary: Origin` added: a request without `Origin`, a request from an origin that isn't allowed (a `GET` or an event is still served, and the browser blocks the page from reading it), and an `OPTIONS` that isn't an allowed preflight (so it gets the app's normal answer, `405` with `Allow: GET, HEAD, POST`). An origin that isn't allowed never gets any `Access-Control-*` header, and an unlisted `Origin` is never echoed.

## 10. Theme endpoint

A server that registers a theme resolver (the app's themes option: TypeScript `app.themes(fn)`, Python `@app.themes`, Rust `.themes(fn)`) serves the themes of [protocol §15](protocol.md#15-themes):

```
GET {baseUrl}/_viewdat/themes/{id}
→ 200 { "tokens": { ... }, "dark": { ... }, "fonts": { ... } }
→ 404 { "error": { "code": "unknown_theme" } }
```

**A public resource.** The endpoint is static and shared-cacheable, like a CDN asset, so it is served **without authentication**: the app's `auth` hook and `authorize` are not run, and `Viewdat-Protocol`, `Viewdat-Catalog`, and the other `Viewdat-*` request headers are neither required nor checked (clients may send them, and a malformed or cross-major one is not an error here). The CORS helper applies as to every path ([§9](#9-cross-origin-requests-cors)). The resolver is called with the decoded id and a request context that has no user (anonymous); its output MUST depend on nothing else, because the response is cached by id.

**Checks, in this order.** The first that fails answers:

1. No resolver registered: `404 not_found`, exactly like a path that doesn't exist, whatever the method.
2. A method other than `GET` or `HEAD`: `405 method_not_allowed` with `Allow: GET, HEAD`.
3. The id: `{id}` is the one path segment after `/themes/` (a path with more segments is `404 not_found`, as any unknown path). It is percent-decoded once (a client MAY write `@` as `%40`, and servers accept both). An id that doesn't match `^[A-Za-z0-9._@-]{1,128}$` is `404 unknown_theme`, because no theme can have it. The resolver then runs: `null` (TypeScript, Python `None`, Rust `None`) is `404 unknown_theme`, and a resolver that throws is `500 internal`.
4. In development, a theme that fails the checks of [protocol §15.2](protocol.md#152-the-theme-resource) is `500 invalid_output`. In production it is served as it is.

**The `200` response.**

| Header | Value |
|---|---|
| `Content-Type` | `application/json` (a theme is not a Viewdat document). |
| `Cache-Control` | `public, max-age=31536000, immutable`. Ids are immutable ([protocol §15.1](protocol.md#151-choosing-a-theme)), so a client or CDN keeps the response forever. |
| `ETag` | A strong validator of the encoded body (opaque and SDK-specific, [§3.1](#31-conditional-loads)). |
| `Vary` | Nothing but `Accept-Encoding` (compression, [§8](#8-compression-and-encodings)) and the CORS helper's `Origin`. The response does not vary on the user, locale, or any `Viewdat-*` header. |

`If-None-Match` is answered `304` with the same `ETag` and `Cache-Control` and no body, as in [§3.1](#31-conditional-loads). `HEAD` gets the headers of `GET` and no body. Compression follows [§8](#8-compression-and-encodings).

Errors follow [§6](#6-errors): `Cache-Control: no-store`, and no `message` on a `5xx` in production.
