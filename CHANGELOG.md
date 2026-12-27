# Changelog

All notable changes to Viewdat are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Every package (npm `@viewdat/*`, PyPI `viewdat`, crates.io `viewdat`) is released together at the same version. The wire protocol is versioned separately ([protocol §8](spec/protocol.md#8-versioning)).

## [Unreleased]

## [0.1.0-rc.6] - 2026-12-27

### Security

- **Published sections no longer see the publisher's request context.** A section rendered for a subscriber ran in the async context of whoever published, so an app that keeps its user, tenant or database session in an `AsyncLocalStorage` (TypeScript), a `ContextVar` (Python) or a task-local (Rust, with the in-memory backend) rendered one user's content with another's. It now runs in the context the subscriber's stream was opened in. `ctx.user` was always right.
- **Rust: schema validation** accepted anything nested past a depth of 32, about 11 levels of a recursive type, without checking it: ranges, lengths, patterns and formats could be passed by. What nests too deep is now an error.
- **Remote section caching:** a `304` answered from a view's `version` function repeated the view's own `Cache-Control`, which could make a platform's private answer shareable. In an app with remote sections it now has none (http §3.1).
- **Logs:** event names, paths, channel names and headers that clients send, and the errors a platform answers events with, are quoted and cut, so nobody can forge or flood log lines with them. Request paths in error logs are now in quotes.
- **Validation errors** list at most 20 issues and about 4 KB. A small request could get a response many times its size.
- **Remote sections:** at most 4 MiB of a platform's answer is read (was 16), and Python and Rust stop rewriting one as soon as it is past a limit. In Python a huge answer blocked the server for seconds.
- **Slow `authorize`:** a call that takes over 10 seconds counts as forbidden. Updates queued behind a stream's first messages count toward `maxBufferedBytes`; they had no limit.
- **`viewdat gen --lang rust`:** a code block in a catalog description no longer becomes a doctest that `cargo test` runs, and a catalog name with a line break can't put code into the file.
- **Node adapter:** a client that stops reading a document is cut off after 10 seconds.
- **Rust:** a stream refused at `max_connections` no longer runs `auth` first.

### Added

- **`maxConcurrentRenders`** (`max_concurrent_renders`), a stream option: how many published batches an instance renders at once, 100 by default. There was no limit. Waiting for a turn doesn't count toward the 10 seconds a section may take.

### Changed

- **Events belong to the most specific view pattern that matches the path** (http §4), as in TypeScript. In Python and Rust, `POST /items/new` could run a handler of `/items/:id` when the view at `/items/new` didn't have the event.
- **Saved views and themes are kept per server and catalog,** so clients that share a storage no longer show or delete each other's. `clearPersisted()` clears only its own client's. Views saved by earlier versions are deleted, and saved again when they next load.
- **Progressive loads** that go silent end as incomplete, so `onIncomplete` and retry work: after the client's `timeout`, or 45 seconds if that is longer. If your server's `deferTimeout` is 60 seconds or more, raise the client's `timeout`.
- **The `viewdat-hide-*` classes** name breakpoint widths, not numbers: providers with other widths on one page hid each other's nodes.
- **Redis backend types (TypeScript):** `RedisCommands` and `RedisSubscriber` have `destroy()`, and `RedisSubscriber` has `isOpen`.
- **Python:** published sections that are plain functions have threads of their own, so `auth`, views and events don't wait behind them. Give blocking calls in them a timeout: one that never returns keeps its thread.
- **Python** is classified as Beta on PyPI, not Production/Stable.

### Fixed

- **std on the web:** a date can be typed into a `DateField`. It went blank at the first digit of the year.
- **Redis (TypeScript):** a start that failed, such as while Redis was loading, is tried again instead of failing every call until a restart, and calls fail after 5 seconds without a connection instead of hanging. `app.serve()` stops within `shutdownTimeout` when Redis is down.
- **A Redis that takes connections but doesn't answer** no longer hangs callers: `publish` (TypeScript) and subscribing to a channel (all three SDKs) fail after 5 seconds, and work again once it answers. In Rust, subscribing while Redis is down fails after 5 seconds too; it waited.
- **Redis (Python):** a connection that closed while it subscribed to a channel cancelled the others waiting for that channel.
- **Redis (Python):** after a reconnect, the backend could deliver a batch twice. Clients didn't see it: their connections drop what they already have.
- **Redis (Python):** a channel could go silent on an instance when a subscribe failed while another waited for it.
- **Redis (Rust):** a panic in `on_delivered` stopped all live updates on the instance. It is caught and logged.
- **Python:** a published section that waited more than 10 seconds for a thread was removed, and its subscribers got an empty batch.
- **A refresh** no longer makes an optimistic value permanent, which lost what the user had typed when the event then failed, and it keeps the `pending` keys of events still running. A view saved meanwhile opens with them false.
- **A relative `openUrl`** opens the URL that the allowlist checked, resolved against `baseUrl`. It opened on the page's own origin, and not at all on React Native.
- **Rust:** a published tree that took more than 128 levels of JSON reached subscribers as an empty batch. Trees of up to the protocol's 64 levels are delivered, and `publish` fails for what can't be.
- **Rust:** a deferred part of a section that uses the request's `Ctx` is cancelled when the client leaves, and a batch replayed to many connections is parsed once.
- **Python:** `ForwardTarget.timeout` may be over 10 seconds, shutdown waits for batches still being forwarded and logs what it drops, platform paths with spaces or non-ASCII characters work, a remote's plain `headers` function runs in a thread, and an event nested deeper than 128 levels is a `400`, not a `500`.
- **TypeScript:** `maxConnectionAge`, defer timeouts and other durations over 24.8 days no longer end at once.
- **Names like `constructor`** for an icon, slot, token or animation are treated as any other name. Some threw while rendering.
- **std on the web:** the `Button` spinner and the `Switch` respect reduced motion.

## [0.1.0-rc.5] - 2026-12-22

### Security

- **Errors about seal keys and publish keys** name a key by its place in the list and never repeat its `kid`, which is the secret when the two are swapped.
- **Remote sections: publish keys are checked at startup.** With an empty secret, such as an environment variable that isn't set, a Python or Rust host took channel batches from anybody. In all three SDKs a publish key now follows the rule for seal keys, on the host and on the platform: at least 32 bytes, or the app doesn't start.
- **Remote sections: a platform could act as the host's own page.** It could have a visitor's client send the host's events, by adding a `do` to an op (TypeScript, Python) or by putting an action in a prop, such as a link in rich text (all SDKs), and could read the host's client state, by mixing `$state` with `$literal` or `$env`, or by using a literal that is resolved twice. Every `$state` and action a platform sends is now rewritten wherever it is, only an op's and a node's own members are kept, and other shapes are refused (sections §8.2). Sealed handlers were never reachable. Update if you use `app.remote`; every earlier version is affected.
- **Remote sections: a platform could break the host's page.** A document or batch the client refuses (too many nodes, bytes, or ops, nested too deep, a reference under a `$literal` key of `state`) took the whole page with it, a long `path` or a long list of channels cost the host gigabytes or seconds of CPU, channels with odd names stopped the page's own live updates, and a `403` or `426` answer to an event signed the visitor out or asked for an app update. Such output now shows the section's `fallback`, within limits all three SDKs share (sections §8.2), and an event's error has a status that is about the event only (§8.3).
- **Rust: visitors who aren't signed in.** `auth` could only return a user, so apps gave all guests one id, and a channel batch with a remote section rendered for one guest was sent to all of them. `auth` may now return `Option<User>`: return `None` for them.
- **Remote sections (Rust):** a `Vary` or `Cache-Control` line with a character outside ASCII was ignored, so a private answer could be shared.
- **A page of the previous user:** when the signed-in user changed while a document waited for its theme (up to 2 seconds), the next user saw that document until their own arrived, and an offline view was saved as theirs. A new load now ends one that is still waiting.
- **After a change of user**, a view on screen kept what the previous user had typed: the next user saw it, it was saved as theirs, and their next event sent it. Every view, hidden ones too, now starts over when `identity` changes, and answers to the previous user's requests are dropped. **Set `identity`** even without `persistence`, and return `""` (not a made-up id) while nobody is signed in, so what a visitor typed before signing in is kept.
- **std on the web:** server-rendered pages wrote some prop values into inline styles unchecked, so a value from stored content (an image's placeholder color, `align`, sizes, `lines`) could add CSS of its own. Such values are dropped, as they already were in stylesheets, and a placeholder color must be a color.
- **Remote sections (TypeScript):** a platform could answer with a `__proto__` member or a list-like object that skipped rewriting, naming an event of the host's own and having the host seal it with its key. Malformed platform output is now refused in all three SDKs (sections §8.2), and a platform's `seal` is dropped. Upgrade if you use `app.remote` with a platform you don't control.
- **Offline copies stay with their user:** a view on screen while the signed-in user changed could be saved under the other user's `identity`, and one still mounted after `clearPersisted()` was saved again. A document is now saved only for the user it was requested for, and after `clearPersisted()` only once it has loaded again. Prefetched documents are kept per `identity` too.
- **URL allowlists on React Native:** `allowUrls` and std's `embeds` trusted React Native's own `URL`, which reads the host of `https://evil.com/@www.example.com` as `www.example.com` and leaves `..` in paths. Entries are now compared by a parser that reads a URL the way browsers do, and an allowlist function isn't asked about an `https:`/`http:` URL that `URL` misreads. Apps that install a full `URL` polyfill, and Expo apps, weren't affected.
- **View paths** with control characters are refused (browsers read `/<tab>/evil.com` as another host), in links, app menus, and React Native routes. With `baseUrl` `""` or `"/"`, a page path such as `//evil.com/x` can no longer choose the server the client loads from.
- **Long replays:** a reconnect rendered every batch it had missed at once (up to 1,000), even after it closed. All three SDKs now render 8 at a time, stop when the connection closes, and stop once the replay is too long to send.
- **`Viewdat-Catalog`:** a version newer than the server's is now treated as the server's (as http §2 says) and at most 9 digits are accepted, so made-up versions can't each cause a render of their own.
- **After a change of user**, a view whose refresh fails (a `401` after a logout) no longer keeps the previous user's content on screen: it fails, with nothing shown. Needs `identity`; for the same user, a failed refresh still keeps the view.
- **Remote section caching:** a platform's `Vary: *` makes the host's response `no-store`, and a `Vary` on another header the host sent makes it `private` (sections §8.1). A view that shows nothing because its remote section is empty follows the platform's caching too (TypeScript, Python).
- **Streams the server ended** (age limit, shutdown) are cut off after 10 seconds if the client doesn't read the rest, so such a client can't hold a socket outside the connection limits (TypeScript, Python).
- **`viewdat gen --lang rust`** keeps names and values with line breaks inside their comments, and checking a theme's font URLs takes linear time.
- **Remote sections (TypeScript):** at most 16 MiB of a platform's answer is read, as in Python and Rust.
- **Too many channels:** a platform of a remote section could stop a host page's own live updates, by adding more channels than one connection takes, or a name that made the client throw. The channels that documents list and the ones added later, views, and platforms now take turns for the places, a name a URL can't hold is dropped, and when the list is too long for a request (`414`, `431`) the client asks for fewer instead of retrying for good.

### Added

- **std:** `stdComponents()` returns the type `StdComponents`, so an app can build on its parts. `StdComponents` and `StdComponentProps` are exported from `@viewdat/std/web` and `@viewdat/std/native`.
- **`ForwardTarget.timeout`** in `@viewdat/server`, in ms (10,000 by default), as in Python and Rust.
- **Rust: `App::shutdown_timeout`**, how long open responses get at shutdown (10 seconds by default).
- **std text runs** take their own `tone`, `highlight` (the tone's tint behind the words) and `textStyle`, and with `raw`, hex colors and font props. A link takes its run's tone.
- **std `RichText`:** `align` and the raw font props of `Text`, a `divider` block (clients without it show nothing there), `start` on ordered lists, and `align` on paragraphs, headings and quotes.

### Changed

- **Rust: `ctx.section(..).await`** gives a `Node`, not an `Option<Node>`. A section whose output failed without a fallback is an error in production too, as in the other SDKs.
- **Rust: `App::forward_publishes_to`** is `forward_publishes`, as in the other SDKs.
- **Rust: the test client** gives a progressive load of an empty view the status `204`. It was `304`.
- **Rust: `IntoRoute`'s method** is `into_route`. It was `into_view_def`.
- **Rust: the `sealing` feature is gone.** Sealed args are always there: remove it from your `features`.
- **Python: `viewdat.nodes` is gone.** Generated builders import `build_node` from the new, documented `viewdat.codegen`: run `viewdat gen` again. `node`, `section` and `defer` are in `viewdat`, as before.
- **Python: `app.serve()`** gives open responses 10 seconds at shutdown (`shutdown_timeout`), as the other SDKs do. It was 5.
- **Python: `viewdat.remote`** has only its documented names.
- **React Native** apps no longer load modules that only pages rendered on a server need.
- **Exports that apps don't need are gone:** `snapshotFits` (`@viewdat/client`), `escapeJsonForScript` and `DOCUMENT_SCRIPT_ID` (`@viewdat/react-dom/server`), `formatHtml` and `normalizeTree` (the `testing` entries), `PATH_PARAM` and `viewdatPathFromParams` (`@viewdat/react-native`).
- **`@viewdat/server/redis`** no longer exports its Lua scripts (`PUBLISH_SCRIPT`, `READ_SCRIPT`, `AGE_SCRIPT`).
- **ETags (TypeScript):** those of views with a `version` function change once after the upgrade.
- **`405` answers (TypeScript)** of the stream and remote publish endpoints have a message.
- **Custom transports** (`transport`, `streamFetch`) no longer return a `url`, and a failed load no longer has `ops`: nothing read them.
- **`client.refreshAll()`** works without a cause. The cause only names the refresh in devtools and diagnostics.
- **`@viewdat/catalog`:** helpers that only the other Viewdat packages use (`infoOf`, `isCatalog`, `catalogJsonOf`, `mergeServerTheme`, `currentBreakpoint`, `catalogJsonErrors` and a few more) moved to `@viewdat/catalog/internal`, which has no stability promise. `catalogInfo`, `isCatalogJson` and `toJsonSchema` are no longer exported.
- **The diagnostic `bad_request` is now `event_rejected`.** The protocol's list of diagnostics (§12) has every one the client reports.
- **Sealed actions in channel batches:** one in the `fallback` of a section reference fails the `publish` in every SDK, as in TypeScript. Python and Rust sent the batch, and the fallback failed when it was needed.
- **Rust:** a view that returns `None` is an empty view (`204`), as in Python. It was a `404`: return `Error::not_found(..)` for that.
- **std `RichText`:** headings and code blocks take the `tone` of the `RichText` (they were always neutral), and on native the `code` mark sets only the family and background, as on the web.
- **`std@1` gained fields without a new version:** the run and `RichText` fields under "Added" are in `std@1` itself, which is still a release candidate. `viewdat compat` against a catalog exported with rc.4 reports them as `type_narrowed`: export it again as the new baseline.
- **std on the web:** `\n` in `Text` and `RichText` starts a new line, as on React Native. Repeated spaces are kept too.
- **A smaller catalog for client bundles:** `viewdat export --client` (`clientCatalog()` in `@viewdat/catalog`) writes only what a client reads, without the prop schemas: 0.5 KB gzipped instead of 4.9 for the example, and a hydration script with std is 40 KB instead of 45. `catalogFromJson` takes either file; servers and the other commands refuse the client one. std's own client catalog is this form too.
- **Brotli** runs at quality 3 instead of 4 in all three SDKs: about a quarter less time per compressed response, for 0 to 3% more bytes. Rust also uses a window that fits the body.
- **Python:** the default remote transport has a thread pool per server, so a slow platform can't hold up the others.
- **Node adapter:** a request's `signal` aborts only when the client went away before the response was sent, not after every response. Small requests are about 30% faster.

### Fixed

- **Rust:** a page with sealed actions was a 500 for clients that accept a progressive response.
- **Rust:** a batch forwarded to other hosts is validated as `validate_output` says, and a panic while one is forwarded is logged.
- **Rust:** the params of a section take `2.0` for an integer, as args and state do.
- **Sealed actions in channel batches:** one that a deferred part of a section renders fails that part, whose `fallback` applies. TypeScript and Rust dropped the whole batch, and Python sent the action with plain `args`, which its handler refuses.
- **Python:** a section registered with a plain function that returns a coroutine works when plain functions run in threads.
- **std:** `createRegistry(catalog, { ...stdComponents() })` was a type error for a catalog that uses `defineStd({ raw })`.
- **React:** a prop bound to a reference with `not: false` gets no setter, as protocol §5.1 says.
- **Devtools:** the ops filter has optimistic batches.
- **Remote sections:** a channel batch forwarded to other hosts has the state and channels that the app's own remote sections add, as one for its own visitors does.
- **`viewdat gen --lang rust`:** two required props whose names map to one Rust name get different arguments.
- **Sections in channel batches (TypeScript):** one that returns a thenable other than a `Promise` has the 10-second limit too.
- **Remote sections (TypeScript):** a platform's `Vary` on a name such as `constructor` no longer adds a made-up dimension to the host's response.
- **`$src` (TypeScript):** in development and previews, a stale one in the fallback of a section's fallback is dropped.
- **`viewdat gen --lang rust`** can't give two setters of an app action the same name.
- **`viewdat export`:** a token prop with `.catch(value)` has its `default` in catalog.json, as other props do.
- **Render worker (Rust, Python):** the timeout covers sending the page to the process. A stuck process that didn't read a large page blocked every later render (Rust) or that render (Python) for good. In Rust, a cancelled render no longer breaks the ones after it, and `close` kills a process that doesn't exit within 5 seconds, as in Python.
- **Render worker (Rust):** a page rendered just after its worker process exited could fail with a broken pipe, or wait out the whole timeout. It now starts a new process.
- **Remote sections:** links in a platform's rich text send their events to the platform. They went to the host.
- **Remote sections:** more output that made the client refuse the whole page now shows the section's `fallback`: references in `state`, an id used twice (also by two views of the platform in one page or event answer), a `null` handler, trees nested too deep, and in Python a string cut inside an emoji, which could also fail an event with an uncaught error.
- **Remote sections:** a platform's channel batches reach a host in the order they were published. A `private` or `no-store` answer in a channel batch is rendered for each guest, not once for all of them. A page that shows nothing because the visitor's app lacks the platform's part varies on `Viewdat-Catalog`. TypeScript answers a redirected event with `502 remote_failed`, and Rust reads every `Cache-Control` line of an answer and no longer panics on one that isn't an object.
- **`replace` with a section:** when the section's output has an id of its own, it gets the replaced node's. The client refused the whole batch before.
- **Hidden views:** a refresh asked for while a hidden view was still loading was lost. It now runs when the view is shown.
- **`viewdat gen`:** the catalog in generated Python and Rust builders has the `parts` a remote section needs. Without them, sections of another server showed nothing: generate your builders again. Python builders work with a param named like an import (`action`), and two actions with the same Python name are an error instead of one replacing the other.
- **Progressive documents (TypeScript on Node):** a large last part was cut off after 10 seconds on a slow connection. A client that keeps reading gets all of it.
- **std:** a heading level that isn't 1 to 6 no longer fails the page or makes an element like `<h7>`, and `null` as a run's `tone` or `highlight` is none.
- **Remote sections (Python):** when the default transport gives up on a request, it closes the connection. A platform that sent its headers or body a little at a time could hold its threads, and delay the server's exit.
- **`run` ops** with a `server` action inside a `sequence` are refused, as ones with it directly are (protocol §6.9).
- **Remote sections:** malformed platform output (or `seal: true` on a host without seal keys) shows the section's `fallback` instead of failing the host's page, and an answer that isn't shown no longer changes the host's caching.
- **A component that throws** (on a prop of the wrong type, say) took the whole app down, in the browser and in server rendering, also when a state change caused it. Its node now shows its `fallback`, or nothing, with a `render_error` diagnostic, and is tried again when its props change.
- **Remote sections put in a node of your own** (what `ctx.section()` or `view()` returned), and in deferred parts: an id a platform's view repeats is left out of the second node instead of making the client refuse the page, and a deferred part can have the ids its placeholder showed, however fast it is, and in Rust a `publish` with an id twice is sent (sections §8.2).
- **Python:** `publish` counts the length of a channel name as the other SDKs do, so a name with emoji can't be accepted by one server and refused by another.

## [0.1.0-rc.4] - 2026-12-17

### Added

- **Refreshes keep scroll positions:** after a refresh or a revalidated saved copy, the React renderer keeps the components of nodes the new tree still has (same id and type, or same position among id-less siblings), so scroll positions and local state survive (protocol §6.10).
- **`onPersist(snapshot)`** client option: called after each saved copy of an offline view is written, so an app can keep what the copy needs offline, such as its images.
- **Prefetch hints:** a document's `meta.prefetch` names the views it most likely leads to, and the client prefetches up to 8 of them a second after the view is shown (not while it is hidden, with the cache off, or under `saveData`).
- **std `Region`**: another view of the app's server, loaded by `path` inside a page, with its own request, caching, events, and channels: a live part of a cached page. Shows nothing until it loads and on the server; a view inside itself, or more than four deep, is refused (`nested_view_refused`).
- **Docs:** a view from another server can have its own client in a nested `ViewdatProvider` (client guide, Views from another server).
- **Remote sections** (sections §8): `app.remote(ns, { baseUrl, part, headers, publishKeys })` registers another Viewdat server, and `remote.view(ctx, path)` shows one of its views as a section. Its ids, state keys, events, and channels go under `ns/`; its events are forwarded back (sealed args unopened, idempotency key kept); its state, channels, and caching join the host's response; `forwardPublishes` on the platform posts its batches, signed, to the host. The host's requests never leave the platform's base URL (no `.` or `..` segments, no redirects followed), and platform output can't name the host's own sections. A section render may return `null` to show nothing. Conformance fixtures: `remote`.
- **`@viewdat/protocol`** exports `Snapshot`, `isSnapshot`, and `MEDIA_TYPE`, shared by the client, `@viewdat/react-dom`, and the CLI.
- **Catalog parts** (catalog-format §4): `catalog.json` records each included catalog's adoption history as `parts`, parts of parts too, so any app version maps to the part versions it contains. `partVersion(catalog, part, version)` (TypeScript, zod-free), Python `CatalogInfo.part_version`, Rust `Catalog::part_version`; `createClient({ part })` announces a part to that part's own server. A part included directly supplies its components where another part carries it too, and must be no older; `viewdat compat` keeps `parts` append-only (`part_changed`, `part_since_too_high`, `part_not_increasing`).
- **Docs:** bots on public forms (a timestamp sealed into the submit button by an `appear` event, security guide), sitemaps, and draft previews (server guide).
- **Pages that need no client:** `needsClient(document, registry)` in `@viewdat/react-dom/server` says whether a server-rendered page needs the client and why (the render worker reports it as `live`); components declare what they do without a script with `staticBehavior(component, { links, needsScript })` (std's pressables and inline links are real links). `hydrateOn("interaction" | "idle" | "visible", load)` in `@viewdat/react-dom/loader` (408 B gzip) loads the client late. Text typed and boxes checked before hydration now go into state (`useHydratedInput`, used by std's TextField, Checkbox, Select, and DateField).
- **Render worker:** HTML for servers in other languages. `@viewdat/react-dom/server` has `createRenderWorker` (a snapshot in; `body`, `head`, and `script` out; NDJSON `serve`) and `serveRenderWorker` (stdin/stdout); `viewdat render-worker init` writes the app's worker script; Python `viewdat.render_worker.RenderWorker` and Rust `viewdat::render_worker::RenderWorker` (feature `render-worker`) run it, with a pool of processes and a per-render timeout. The server guide has a pre-rendered pages recipe.
- **Documents bundled with an app:** `viewdat snapshot --base-url --catalog --locale ... <paths>` writes snapshots (protocol §10.1) of views as a signed-out client sees them, refusing `private`/`no-store` documents unless `--allow-private`, and `createClient({ seed })` opens them like persisted copies: at once for `offline: "first"`, else when offline.
- **`options.offline: "first"`** (protocol §2, §10): a persisted view opens from its saved copy at once, online too, then revalidates (a copy keeps its served ETag until local state changes it, so an unchanged view is a `304`); a changed document replaces it by a recovery refresh, which keeps bound input. TypeScript `options: { offline: "first" }`, Python `Document(offline="first")`, Rust `.with_offline_first()`.
- **One snapshot format** (protocol §10.1, `Snapshot` in the JSON Schema): `{ path, document | null, etag?, catalog?, locale?, theme? }`, for a view's document outside a load. `documentScript` embeds one snapshot in a single script (it was a document script plus a theme script, with the ETag in `data-etag`), and `readDocumentScript()` returns it, now with `path` and, given `render`, `catalog`. Persisted views are stored as snapshots; entries in the old format are dropped once, like entries for another catalog version. `@viewdat/client` exports `Snapshot`, `isSnapshot`, and `snapshotFits`.
- **Server SDKs:** a view path's last segment may be a rest segment, `/docs/:path*`, which takes the remaining segments (zero or more) joined with `/`. It is the least specific kind, so literals and params win. `/:path*` makes a catch-all view that throws `not_found` for paths it doesn't know. Specced in HTTP §1, with conformance fixtures for all three SDKs.
- **react-dom:** `documentScript(doc, { render })` records the render options in development builds, and a development client that hydrates the page reports a `hydration_mismatch` diagnostic naming each setting it has differently (`as`, `initialEnv`, `breakpoints`, themes, `allowUrls`, the registry), instead of leaving only React's warning about a DOM node.
- **Docs:** an API reference: every TypeScript entry point (one page each, named as it is imported) and the Python SDK, generated from the code when the site is built, and docs.rs for Rust. Every public name has a doc comment, and the docs build fails on one without. A Packages page says what each package and entry point is for and where it runs.
- **Server SDKs:** `ops.formErrors(form, fields, errors)` (Python `ops.form_errors`, Rust `ops::form_errors(form, fields).error(field, message)`): the one `setState` that answers a form's send, setting each field's error key `<form>.error.<field>` and clearing the others.
- **Spec:** protocol §5.1 says what a binding to a key that isn't set shows: the component's empty value, so servers don't need to put bound keys in `document.state`. std's inputs already did.
- **Docs:** a Forms pattern in the interactivity guide: key names, errors in state, `pending` and `drop`, and success.
- **react-dom:** in a development build, `createClient` warns in the browser console when it gets the TypeScript catalog, which brings zod into the bundle, and names `catalogFromJson`.
- **Budgets:** the hydration script of a server-rendered page (`@viewdat/react-dom`, std's components and theme, `catalog.json`, without React) stays under 48 KiB gzipped, enforced by `pnpm bench:budgets`. The client guide lists what each web setup weighs.
- **std:** `Text` takes inline runs as its `text`, as well as a string: rich text's runs (`text`, `marks`, `link`), styled by the `Text` as a whole, with its `align`, `heading`, `lines`, and font props, for a line with some words bold, italic, or linked. Links that go to a URL or path are real links on the web, in server output too. `inlineText()` is the schema, for custom components.

### Changed

- **Docs and examples:** the client setup, the Next.js recipe, the registry example, and the example web and native apps take `catalog.json` through `catalogFromJson` in client code, so their bundles have no zod. The example catalog package exports it as `@example/catalog/client`.
- **react-native:** `renderMatrixNative` needs a `render` function; it no longer falls back to `react-test-renderer`, which React deprecated. Render with the test library you already use.
- **std:** bold text on React Native is CSS's `bolder` over the weight around it (400 becomes 700, 600 becomes 900), as on the web, instead of always 700, which made bold in a heavy heading lighter.

### Fixed

- **std:** an autoplaying `Video` plays on a server-rendered page before it hydrates, and on one that never does: server output has `muted`, which browsers require. Until the page hydrates, CSS shows users who reduce motion the poster instead.
- **std:** an autoplaying `Video` that started before the device said motion is reduced (when a React Native app opens, or a server-rendered page hydrates) stops and goes back to its poster, with its controls. It used to keep playing, and was unmuted.

## [0.1.0-rc.3] - 2026-12-15

### Added

- **std:** `Embed`, a page from another site in a frame, only from the pages the app allows with `createStdRegistry({ embeds })`. A sandboxed `<iframe>` on the web; on React Native, `react-native-webview` (an optional peer dependency) that opens pages outside the list with `openUrl`, else a link.
- **std:** `Video` and the `video()` value schema: sources, size, `alt`, a poster, and WebVTT captions, with `autoplay` (muted, and off for users who reduce motion), `loop`, `muted`, `controls`, `fit`, `aspect`, and `play` and `end` events. `<video>` on the web; `expo-video` on React Native (an optional peer dependency), else the poster opens the video.
- **std:** `DateField`, a calendar date bound to `value` as `YYYY-MM-DD`, between `min` and `max`: `<input type="date">` on the web; on React Native, the system date picker from `@react-native-community/datetimepicker` (an optional peer dependency), else a typed date.
- **std:** `Select`, one of a list of options, bound to `value`, with a `placeholder` for none: a `<select>` on the web, a dialog of options on React Native.
- **std:** `defineStd({ raw })`, the standard catalog with props that take raw values next to tokens, for apps that opt in (a site builder): `space` and `radius` (a number of px), `color` (a hex color, or `{ light, dark }`, wherever a `surface` or `tone` token goes), and `font` (`Text`'s `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, `letterSpacing`). `std` itself stays token-only. Theme text styles take weights from `100` to `900`.
- **std:** every prop that only changes how its own node looks takes a breakpoint map: `Stack`'s `background`, `overlay`, `shadow`, `radius`, and `clip`; `Text`'s `tone`; `RichText`'s `textStyle` and `tone`; `Image`'s `fit`, `aspect`, and `radius`; `Button`'s `tone` and `variant`; and `Icon`'s `tone`. Props that change content, state, or what children inherit (`colorScheme`) still don't. Web, server rendering, and React Native.
- **std:** `Stack` takes `direction: "layers"`: the children on top of each other, the first setting the size and each later one covering it, with breakpoint maps (`{ "base": "column", "md": "layers" }`). React Native needs the New Architecture for it.
- **std:** `order` moves one child among its siblings (lower first, stable), with breakpoint maps: on every std component that takes `width`, and in `sizeProps`. CSS `order` on the web; on React Native, where Yoga has none, the container sorts its children before paint without remounting them.
- **std:** a `blurhash` placeholder is decoded: a blurred image (a small PNG `data:` URI, at most 32 px on its long side) under the image until it loads, on the web after hydration (server output keeps the average color) and on React Native. `placeholderImage(media)` in `@viewdat/std/client` for custom components.
- **std:** `Stack` takes a radius per corner (`radiusTopStart`, `radiusTopEnd`, `radiusBottomStart`, `radiusBottomEnd`, over `radius`), and `Stack` and `Image` take `opacity`, with breakpoint maps.

### Security

- **Python SDK:** JSON is read and written with the standard library's `json`, not orjson, which had unpatched memory-safety bugs (PYSEC-2026-4403 to -4406: a key hash collision in `loads`, buffer overflows in `dumps`) reachable from request bodies and from documents that carry user input. `orjson` is no longer a dependency. The output is byte-for-byte the same; encoding is slower (about 0.8 ms for a 300 KB document, from 0.16 ms). `viewdat/_json.py` says how to switch back once orjson ships a fix.

## [0.1.0-rc.2] - 2026-12-10

### Added

- **std:** gradient backgrounds: a `gradient` token group (`none`, `primary`, `subtle`, `scrim`; theme values are CSS `linear-gradient(...)`, with dark values) and `Stack.gradient`, which paints over `background`, and over a `backgroundImage` and its overlay. Web, server rendering, and React Native (`backgroundImage`, New Architecture).
- **std:** `Stack` takes a border on one side: `borderTop`, `borderBottom`, `borderStart`, and `borderEnd`, over `border`. Borders take breakpoint maps, and `none` for no line.
- **std:** `Stack` takes `gapX` and `gapY`, the space between children side by side and one above another (the lines of a wrapping row), over `gap`. Fractions leave room for the gap along their own axis.
- **std:** `Stack` and `Scroll` take padding on one side: `paddingTop`, `paddingBottom`, `paddingStart`, and `paddingEnd` (space tokens, with breakpoint maps). A side wins over `paddingX`/`paddingY`, which win over `padding`.

### Changed

- **std:** `Image` takes `width` as `"fill"`, `{ fixed }`, or `{ fraction }`. `"hug"`, which always gave an empty box, is no longer accepted.
- **std:** horizontal padding is now rendered as `padding-inline-start` and `padding-inline-end` (`paddingInlineStart`/`paddingInlineEnd` on React Native) instead of left and right, so it follows the text direction.

### Fixed

- **std:** an `Image` in a row keeps its aspect ratio. On the web it was stretched to the height of taller content beside it. Native now opts out of the row's stretch the same way.

### Security

- Rust: `serde_json` 1.0.157 in the lockfiles, for RUSTSEC-2026-0649, RUSTSEC-2026-0650, and RUSTSEC-2026-0659.

## [0.1.0-rc.1] - 2026-12-07

The first release candidate. Until 1.0, a minor version may include breaking changes; patch versions won't.

Included: protocol 1.0, clients for web and React Native, and server SDKs for TypeScript, Python, and Rust.

- **Protocol:** documents, atomic op batches, server events with optimistic previews, sealed args, section references, server themes, and live channels over SSE. JSON Schemas and a conformance suite every implementation passes.
- **Clients:** `@viewdat/client` with `@viewdat/react-dom` and `@viewdat/react-native`: typed registries, server rendering, offline persistence, animation, and adapters for React Router, Next.js, Expo Router, and React Navigation.
- **Servers:** `@viewdat/server` (TypeScript), `viewdat` on PyPI (FastAPI or Starlette), and `viewdat` on crates.io (axum), with channels in memory or on Redis.
- **Catalogs:** `@viewdat/catalog` to define one, and `@viewdat/std` for ready-made components.
- **Tools:** `@viewdat/cli` (builders for Python and Rust, catalog checks) and `@viewdat/devtools`.

### Known limitations

- The default channel backend is in memory, so more than one stream instance needs Redis (a single primary; Redis Cluster is not supported).

[Unreleased]: https://github.com/jayson-clark/viewdat/compare/v0.1.0-rc.6...HEAD
[0.1.0-rc.6]: https://github.com/jayson-clark/viewdat/compare/v0.1.0-rc.5...v0.1.0-rc.6
[0.1.0-rc.5]: https://github.com/jayson-clark/viewdat/compare/v0.1.0-rc.4...v0.1.0-rc.5
[0.1.0-rc.4]: https://github.com/jayson-clark/viewdat/compare/v0.1.0-rc.3...v0.1.0-rc.4
[0.1.0-rc.3]: https://github.com/jayson-clark/viewdat/compare/v0.1.0-rc.2...v0.1.0-rc.3
[0.1.0-rc.2]: https://github.com/jayson-clark/viewdat/compare/v0.1.0-rc.1...v0.1.0-rc.2
[0.1.0-rc.1]: https://github.com/jayson-clark/viewdat/releases/tag/v0.1.0-rc.1
