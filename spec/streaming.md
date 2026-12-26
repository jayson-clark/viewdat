# Viewdat Protocol: Streaming

**Status:** Stable · **Protocol version:** 1.0 (streaming is optional; see §4). Appendix A, the Redis channel backend, is optional and adds nothing a client sees.

Request/response ([HTTP](http.md)) covers everything a user *does*. Streaming covers two things request/response can't do well:

1. **Progressive documents.** Show the fast part of a view immediately, and fill in slow parts as they finish.
2. **Live channels.** The server pushes changes the user didn't trigger: order status, chat messages, prices, collaborators' edits, progress of a long job.

Both reuse the existing building blocks. Everything streamed is an op batch, with the same atomic rules ([protocol §6.1](protocol.md#61-batch-semantics)).

## 1. Progressive documents

The client opts in with `Accept: application/vnd.viewdat+ndjson` on a view load. The response is newline-delimited JSON:

```
{"viewdat":"1.0","path":"/home","root":{"type":"Stack","children":[{"type":"Header","id":"hdr"},{"type":"Skeleton","id":"recs"}]},"deferred":["recs"]}
{"ops":[{"op":"replace","id":"recs","node":{"type":"ProductGrid","id":"recs","children":[...]}}]}
{"ops":[{"op":"update","id":"hdr","props":{"badge":3}}]}
```

- Line 1 MUST be a document. The client renders it right away.
- Each following line is a batch, applied as it arrives.
- The response ending means the document is complete.
- Placeholders are ordinary catalog components (`Skeleton`, `Spinner`) with ids. The protocol has no special placeholder node.
- If the stream breaks before it completes, the client keeps what it has (§1.2).

### 1.1 Request and response

- Clients send `Accept: application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9` on view loads. A server treats a request as progressive when `Accept` lists `application/vnd.viewdat+ndjson` with a non-zero q-value. A server MAY answer with a plain JSON document anyway, so the client picks the parser by the response `Content-Type`. An [empty view](http.md#32-empty-views) is answered with a plain `204`, with no body.
- A progressive response has `Content-Type: application/vnd.viewdat+ndjson`. SDKs answer with plain JSON when nothing in the document is deferred, so ordinary views keep their content-hash `ETag` and `304`s.
- A progressive response carries an `ETag` only when the view has a version function ([HTTP §3.1](http.md#31-conditional-loads)). Then `If-None-Match` is answered with `304` before rendering, as for plain JSON. Without a version function there is no `ETag`, because the body isn't known when the headers are sent.
- Each line is one JSON value in canonical encoding followed by `\n`. Compressed responses are flushed after each line (§2.6). Since the size isn't known up front, progressive responses are compressed whenever the client accepts an encoding (the 1 KiB threshold of [HTTP §8](http.md#8-compression-and-encodings) doesn't apply).

### 1.2 Deferred ids and completion

The first line is a document with one extra field, allowed only there:

```json
{"viewdat":"1.0","path":"/home","root":{...},"deferred":["recs","deals"]}
```

- `deferred` (non-empty, unique identifiers) lists the ids of the placeholders still to come, in document order (depth first: a node, then its children, then its slots in lexicographic order of slot name, then its fallback). Each one is the id of a node in the document. A placeholder that doesn't survive expansion or catalog encoding is left out, and its render is cancelled. If no placeholder survives, the response is plain JSON.
- A deferred id is **resolved** when a later line of the stream applies a `replace` op with that id. Event and channel batches don't resolve deferred ids. A deferred id whose node is no longer in the tree (an event removed it) is dropped. Clients ignore deferred ids that aren't in line 1's tree, and ignore `deferred` on a plain JSON document.
- A line that isn't valid JSON, isn't a batch, or exceeds the payload limit ends the stream as broken.
- The server sends one line per deferred part, in completion order, and ends the response after the last one. Deferred parts render concurrently.
- The stream is **incomplete** if it ends, cleanly or not, while deferred ids are unresolved. The client keeps what it has, exposes the remaining ids to the app (so a placeholder component can show an inline error and a retry), and calls the app's `onIncomplete` hook if configured. Retrying is a recovery refresh ([protocol §6.10](protocol.md#610-refresh)): bound input is kept.
- A client SHOULD end a stream on which nothing arrives for a long time, as if the connection had broken. Servers send nothing while deferred parts render, so the limit MUST be longer than the default defer timeout (§1.3) and configurable. Any bytes count as an arrival, blank lines included, which a client skips.
- Progressive batches are applied with the channel rule for missing targets ([§2.4](#24-mapping-batches-to-views)): an op whose target an event already removed is skipped, not a recovery. Every other batch rule applies.
- A refresh performed while a progressive load is still streaming cancels that stream when the refresh starts. The refresh is itself progressive when the client supports it. If the refresh fails or returns `304`, the cancelled stream's remaining ids are incomplete. A view with unresolved deferred ids never sends `If-None-Match`.

### 1.3 Deferred parts in the SDKs

- A deferred render that throws (or exceeds the SDK's defer timeout, default 30 s) is replaced by its `fallback` if the `defer` gave one, which resolves the id. Without a fallback the id stays unresolved and the error is logged. The response still continues with the other deferred parts.
- `defer` may appear anywhere in a view's source tree, including inside section output. A `defer` inside a deferred render, or inside an event response or a published batch, is awaited inline: those are single batches with nothing to stream into.
- The deferred node MUST have the placeholder's id. The SDK sets it when the render returns a node with no id or a different one (with a development warning).
- The placeholder gets the defer's id when it has none. A placeholder that already has a **different** id is a programming error, raised by `defer()` itself in every mode (TypeScript throws, Python raises `ValueError`, Rust panics), like a `replace` op without an id. In a view's render it fails the response as an unhandled error (`500 internal`).
- Two deferred parts with the same id are an output error (`500 invalid_output`).
- A deferred render that throws and one that times out both report `render_failed`. A section that fails inside a deferred render fails only that part, in development too.
- A `defer` in a published batch is rendered at publish time, so its output travels through the backend as source ops (any section references it returns are still expanded per subscriber). On failure its fallback is used. Without a fallback, `publish` throws in development, and in production the node is removed and the error logged.
- **Plain JSON clients** get a single document with every deferred part awaited and inlined. A part that fails is treated like a failed section ([sections §3](sections.md#3-expansion-rules)): its fallback if it has one, otherwise in development the response fails and in production the node is removed.

**SDK shape:** the server returns the document with deferred sections, and the SDK streams each section's `replace` op as its future resolves:

```ts
return doc(
  <Stack>
    <Header id="hdr" />
    {defer("recs", <Skeleton id="recs" />, async () => <ProductGrid id="recs" items={await recommend(ctx.user)} />)}
  </Stack>
);
```

Server code is the same whether the client accepts NDJSON or not.

## 2. Live channels

### 2.1 Model

- A **channel** is a server-defined name such as `order/881`, `chat/room-4`, or `user/u_1/notifications`.
- A document lists channels in `channels`. Ops `subscribe`/`unsubscribe` change the list while the view is mounted.
- The server publishes **batches** to a channel. Every client subscribed to it, on any view, applies them to the view that subscribed.
- A channel name for `publish` is 1 to 256 UTF-16 code units (what JavaScript calls its length). Anything else is a programming error in the publisher, not a protocol error: `publish` throws a `TypeError` (TypeScript, Python) or returns an `internal` error (Rust), and nothing is published.
- Channels carry ops. Ops naturally target ids, so a channel batch addresses the ids that the subscribing view's server rendered. That gives one rule: **the code that renders a section also publishes its updates** (see the [server guide](../docs/guide/server.md#live-updates)).

### 2.1.1 Published batches are expanded per subscriber

A channel batch reaches clients with different users, locales, time zones, and catalog versions, but a publisher runs once, outside any request. So a publisher doesn't render for subscribers. It publishes a **source batch**, and the server that holds each subscriber's connection renders it for them:

1. The publisher sends a source batch: ops that MAY contain [section references](sections.md) wherever a node may appear. The source batch travels through the channel backend as plain JSON. (The official SDKs ship an in-memory backend and a Redis backend, whose layout is specified in [Appendix A](#appendix-a-redis-channel-backend).)
2. The server process holding a stream connection receives it and **expands** it with that connection's context: the authenticated user and the `Viewdat-Locale` (else the server's default locale, as for any request, [HTTP §2](http.md#2-headers)), `Viewdat-Timezone`, `Viewdat-Catalog`, and `Viewdat-Platform` headers from the stream request (§2.2).
3. Catalog-version validation runs on the expanded batch, per subscriber ([catalog-format §3](catalog-format.md#3-compatibility-rules)).
4. The expanded batch is sent with the channel's `seq`. Every subscriber sees the same `seq` for the same source batch.

**Render once per variant.** SDKs MUST NOT re-render a section for every connection when the output can't differ. Sections declare what their output depends on (`varies: ["locale", "timezone", "catalog", "platform", "user"]`, default all of them; `user` means the user's identity, [protocol §14](protocol.md#14-user-identity)), and the SDK caches each expansion by those parts of the context. A batch's variant is the union of the `varies` of **every** section expanded while rendering it, including sections nested in other sections' output, plus `catalog`. An unregistered section varies on everything. An SDK MAY group subscribers by the sections written directly in the batch, but it MUST check the union after rendering, and split the group if the union is wider, so a render is never shared across contexts it might differ in. A channel with 10,000 subscribers in three locales and no `user` dependency renders three times. Across stream instances, SDKs SHOULD share expansions through the channel backend, keyed by `(channel, seq, variant)`, and SHOULD collapse concurrent identical renders into one ("single-flight"). Then the whole tier renders each variant once, not once per instance. [Sections §2.1](sections.md#21-performance-of-channel-sections) says how to keep the number of variants small.

**Inline nodes must be context-free.** Nodes written directly into a published batch (not behind a section reference) are sent unchanged to every subscriber, so they MUST NOT contain localized text, formatted dates, user-specific data, or components newer than the oldest supported catalog. SDKs warn in development when a published batch contains inline nodes with string props. Prop-only `update` ops with locale-neutral values (numbers, booleans, token values) are fine inline.

### 2.2 Connection

One connection per client app, multiplexing all channels for all mounted views. It is kept open across navigation, and replaced when the set of channels grows (§2.2.1):

```
GET {baseUrl}/_viewdat/stream?channels=order/881,chat/room-4
Accept: text/event-stream
Last-Event-ID: order%2F881:41
```

Server-Sent Events. The first message is a **hello**, and every later `data:` line is a channel message:

```json
{ "recoveryWindow": 5000 }
{ "channel": "order/881", "seq": 42, "ops": [ { "op": "update", "id": "order-status", "props": { "status": "shipped" } } ] }
```

- The hello's only member is `recoveryWindow` (ms, an integer from 0 to 60,000, default 3000, omitted when it is the default, so the hello is often `{}`): how widely clients spread recovery refreshes (§2.5). A first message that isn't a valid hello counts as a dropped connection (§2.5).
- The stream request carries the same headers as any other request ([HTTP §2](http.md#2-headers)), including authentication. They are the **connection context** used to expand published batches (§2.1.1). When they change (the user switches language, or signs in as someone else), the client reconnects.
- Authorization is per channel, enforced by the server when the connection is opened. Unauthorized channels are reported with a message `{ "channel": "...", "error": { "code": "forbidden" } }` and dropped. The client doesn't request a rejected channel again, including on reconnect, until every view has released it or the connection context changes.
- Servers send `: ping` comments every 15–30 s. A client that has received nothing for 45 s, counted from when it started connecting, treats the connection as dropped (§2.5).

**Framing.**

- The `channels` query parameter is a comma-separated list in which each name is percent-encoded on its own (`encodeURIComponent`), so a comma inside a name is `%2C`. An empty or missing `channels` is allowed: only the hello is sent.
- The response is `Content-Type: text/event-stream` with `Cache-Control: no-store`. The server first writes `retry: <ms>` (the backoff base, §2.5), then the hello as the first `data:` line. Both may share one event block. Proxies are told not to buffer (`X-Accel-Buffering: no`). Each message is exactly one `data:` line holding canonical JSON, followed by a blank line. Servers don't send `event:` or `id:` fields: the client tracks `seq` itself and builds `Last-Event-ID` from it (§2.3).
- After the hello, the server handles each requested channel in the order requested. A forbidden channel gets its error message, and any other channel gets its baseline or its replayed batches (§2.3). A channel named twice is handled once, at its first position, and empty items are skipped. Batches published while these initial messages are being written are queued and sent after them.
- A malformed `channels` parameter (bad percent-encoding) is `400 invalid_request`. A server with no channels registered answers `404`.
- Paths are relative to the app's base path, like views: an app mounted at `/ui` serves `/ui/_viewdat/stream`.
- Authentication runs before the response starts. A rejected stream request gets the usual `401`/`403` JSON error, and the client calls `onUnauthorized` and doesn't retry until its channel set grows or the connection context changes. Channels the authorization rules don't name are reported as `forbidden`, the same as denied ones, so a client can't probe which channels exist.
- **Slow clients.** A connection whose client falls far behind (when the next message is due, more unread bytes are queued than the server's limit, `maxBufferedBytes`, 1 MiB by default in the official SDKs) is closed at once: the server drops the queued bytes and closes the socket, rather than queuing the end of the stream behind the backlog, so the connection's memory and socket are freed immediately. The client reconnects with `Last-Event-ID` and catches up from the replay buffer (§2.3).

### 2.2.1 Changing the channel set

Views subscribe and unsubscribe as the user navigates, but a connection's channels are fixed when it opens. Changing them means opening a new connection, and these rules (normative for clients) keep that cheap:

- **Wanted and held.** The **wanted** set is every channel a mounted view subscribes to ([§2.1](#21-model), counted per view), plus the lingering ones below. The **held** set is the channels of the open connection that weren't rejected.
- **Only additions force a reconnect.** After a change to the wanted set, the client waits one scheduler turn (so all changes of one render or navigation are batched), then compares. If some wanted channel isn't held, it closes the connection and opens a new one whose `channels` is the full wanted set (in the order below) and whose `Last-Event-ID` is built from its baselines ([§2.3](#23-ordering-and-gaps)). If every wanted channel is held, nothing happens, however many were released.
- **Order.** A server takes a limited number of channels, in the order requested (§2.8), so the client orders them so that no one view, and no platform of a remote section ([sections §8](sections.md#8-remote-sections)), can use up the places. There are two groups, which take turns (one channel of the first, one of the second). The first is the channels the mounted views' documents list: views take turns, each in its document's order. The second is the ones `subscribe` ops added: names with the same first part (up to the first `/` or `:`) share a turn, in order of first subscription.
- **Release lingers.** A channel that no view wants any more stays held for the **linger** time (default 30 s), so back/forward navigation, a remount, or a `replace` that re-subscribes it costs no traffic. It is dropped at the next reconnect (it isn't requested again) or when the linger expires. When the wanted set is empty and the last linger expires, the client closes the connection. Subscribing again opens one.
- **Released channels keep their baseline.** A message for a lingering channel is applied to no view, but moves the channel's baseline, so a view that subscribes again during the linger sees no gap.
- **Baselines survive a reconnect.** The client keeps, per channel it holds or wants, the highest `seq` it has applied. The reconnect sends them as `Last-Event-ID`, so the server replays only what was missed, and a channel new to the client (no baseline) gets its baseline in the initial messages. Duplicates are ignored by §2.3's rule. The old connection's remaining messages are discarded once it is closed, and the baselines are read at that moment.
- **No backoff for additions.** Replacing the connection for a new channel isn't a failure: it connects at once. A failed connect, or a connection that drops, follows §2.5.
- **Rejected channels.** A channel the server rejected (`forbidden`, `too_many_channels`) isn't held and isn't requested again (§2.2). The client treats two others the same way: a channel whose name isn't valid Unicode, which a URL can't hold, and, when the connect is answered `414` or `431` (the channels don't fit a request), the later half of the ones it asked for, before it reconnects as after any failure (§2.5). If that request had a `Last-Event-ID`, the client first tries once without it, with its baselines forgotten so that the check below finds what it missed, and keeps all its channels. It doesn't count as an addition, so it never forces a reconnect by itself.

**Batches a document missed.** A document is rendered before its channels are subscribed, so a batch published in between isn't delivered to that view. Clients detect this and refresh:

- A channel's baseline message (§2.3) has an `age`: at most how many ms ago the channel last published. It is absent when that was 2 minutes ago or more, or when the server doesn't know. Servers SHOULD round it down to a few steps (the official SDKs use 0 or 250 × 2ⁿ), so connections opened around the same time get identical bytes.
- When a channel's first baseline arrives, the last publish was at *now − `age`* on the client's clock (*now − 2 minutes* when `age` is absent). Each subscribed view whose document was **requested** at or before that time MUST do a recovery refresh ([protocol §6.10](protocol.md#610-refresh)). Both times are the client's own, so clock differences don't matter.
- The same check applies when a view subscribes to a channel the connection already holds, with the time the client last received a batch of it.
- A document rendered into the page counts as requested when the page was.

**Batches during a refresh.** A refresh's document may be older than batches that arrive while it is loading. Clients MUST apply those batches' ops again, in order, to the new document, one op at a time, skipping the ones that don't apply and every `setState` and `run`. An `insert` of nodes without an `id` is left out, and followed by another recovery refresh instead, since the document may already have those nodes.

### 2.2.2 Expansion failures per subscriber

Expanding a published batch for one variant can fail: a section throws or takes too long, or the result is too new for that subscriber's catalog. The server still sends that `seq`, so the client's ordering stays intact:

- Section failures follow [sections §3](sections.md#3-expansion-rules): the fallback if there is one, otherwise the reference is removed. A channel's batches are sent in order, so servers MUST limit how long a section may take (the official SDKs: 10 s, counted from when it starts running, not while it waits for its turn or a thread). Past it the section has failed. Development mode doesn't fail the message, but logs the error with the channel, `seq`, and variant.
- Catalog-version handling follows the production rules for every subscriber ([catalog-format §3](catalog-format.md#3-compatibility-rules)). An op that can't be made compatible is dropped from that subscriber's batch.
- If nothing usable remains, the subscriber gets `{ "channel": "...", "seq": N, "ops": [] }`.

### 2.3 Ordering and gaps

- Ordering is guaranteed only within a channel. Batches of different channels may arrive in any order.
- `seq` is a per-channel integer assigned once per published batch by the channel backend (for example a Redis `INCR`), so every stream instance and every subscriber variant sees the same `seq` for the same batch. It is **strictly increasing** and usually grows by 1, but it MAY jump: clients MUST NOT assume consecutive values, and a jump is a gap (below), like any missed batch. `seq` values are at most 2^53 − 1, so they are exact in every JSON implementation.
- **Starting a channel's numbering.** A channel the backend has never seen has current `seq` 0, and its first batch is 1. A backend that no longer knows a channel's current `seq` (it evicted an idle channel, or lost its state in a restart) but may have published to it before MUST NOT start again at 1, because returning clients would see their old `seq`s as duplicates and ignore new batches. It starts the channel at the current Unix time in milliseconds instead, so every returning client sees a gap and recovers. A backend that can't tell the two cases apart, like Redis, starts every unknown channel at the current time ([Appendix A.3](#a3-publishing-and-sequence-numbers)). The official in-memory backend can: it keeps an idle channel's `seq` (in a bounded LRU) after dropping its batches.
- **Baselines.** On connect, the server sends each channel's current `seq` as `{ "channel": "...", "seq": N, "ops": [] }`, with the channel's `age` when the client sent no `Last-Event-ID` for it (§2.2.1). From then on, the client's baseline is the highest `seq` it has received for the channel.
- **Duplicates.** A message whose `seq` is at or below the client's baseline for that channel is a duplicate and is ignored. Messages for channels the client no longer has are ignored.
- **Gaps.** A message whose `seq` is more than 1 above the client's baseline reveals a gap. The client MUST perform a recovery refresh of the views subscribed to that channel ([protocol §6.10](protocol.md#610-refresh)), staggered as described in §2.5. The fresh document is the new baseline, and bound input is kept. The ops of the message that revealed the gap are not applied (the refreshed document includes them), and the channel's baseline moves to its `seq`.
- A client that drops a connection because a message exceeded its payload limit forgets its baselines, so the message isn't sent again and §2.2.1's check refreshes the views that missed it.
- **Replay.** On reconnect, the client sends `Last-Event-ID` (`channel:seq` pairs, comma-separated), built from the highest `seq` it has applied per channel, and the server resends the missed batches from its replay buffer. Only batches it can't resend fall back to the gap rule.
  - Each channel name in `Last-Event-ID` is percent-encoded like the `channels` parameter, and the last `:` separates it from the `seq`.
  - For a requested channel listed with `seq` = N, the server sends every batch after N in order (none if N is current). It sends the baseline `{ "channel", "seq": current, "ops": [] }` instead, which the client sees as a gap, in three cases: the replay buffer no longer holds every batch after N; there are more of them than the server's replay limit (§2.8); or there are several, and with the replays before them on the connection they are larger than half the connection's buffer limit (§2.2, slow clients).
  - A requested channel that isn't listed gets the baseline, and so does one whose listed `seq` is ahead of the channel's current `seq` (for example after a backend reset).
  - Parsing is lenient: malformed pairs, pairs for channels not requested (or forbidden), and seqs that aren't 1–15 digits are ignored, and when a channel appears twice the last pair wins.
- **The replay buffer lives in the shared channel backend** (for example Redis Streams), not in a stream server's memory, so a restarting or redeployed instance doesn't turn every reconnect into a gap. Servers SHOULD retain at least the last 2 minutes or 1,000 batches per channel, whichever is larger, while the channel has listeners. A channel with no listeners MAY drop batches older than 2 minutes. (The official SDKs' in-memory backend is per process, so a restart there does turn reconnects into gaps, which clients recover from.)

### 2.4 Mapping batches to views

A client applies a channel batch to every mounted view subscribed to that channel. If an op references an id that doesn't exist on that view (its `id`, an `insert`/`move` `parent`, or a `before`/`after` sibling), the client skips that op for that view without refreshing. Channels are broadcast, and not every subscriber renders every section. Progressive-document batches (§1.2) follow the same rule. An event response doesn't: there, a missing target is tolerated only with `ifExists` ([protocol §6.1.2](protocol.md#612-optional-targets-ifexists)).

Every other rule of [protocol §6.1](protocol.md#61-batch-semantics) still applies to channel batches: a duplicate id, an invalid position, or a malformed op rejects the whole batch for that view and triggers a recovery refresh.

### 2.5 Reconnects and recovery storms

Thousands of clients share a stream tier, so anything that happens to one connection on a server instance (a restart, a deploy, a backend hiccup) happens to all of them at once. These rules stop that from becoming a synchronized flood:

- **Reconnect with jittered backoff.** After a dropped connection, the client waits a random time between 0 and the current backoff before reconnecting. The backoff starts at the SSE `retry:` value sent by the server (default 1 s), doubles after each failed attempt, and is capped at 30 s ("full jitter"). Every drop counts as a failed attempt, including one after a hello. A `retry:` value changes the base for later delays without resetting the count. A connection that stays open for 60 s resets the backoff. A reconnect that only adds channels ([§2.2.1](#221-changing-the-channel-set)) is no drop: it connects at once and neither counts as an attempt nor resets the backoff.
- **Stagger recovery refreshes.** A recovery refresh caused by a gap or an invalid channel batch waits a random time between 0 and `recoveryWindow` (from the hello) before it's sent. Duplicate refreshes of one view inside the window are merged. Recovery refreshes of one view that follow each other closely, whatever caused them, SHOULD be spread ever wider (the official client: up to 1, 2, 4, then 8 s), so a recovery that doesn't help can't become a loop.
- **Refresh only what's visible.** Views that aren't currently visible (for example deeper in a navigation stack) are marked stale instead of refreshed, and refresh when they become visible again.
- **Spread server-initiated refreshes.** A `refresh` action MAY carry `within` (ms): the client performs it at a random time between 0 and `within`. Servers broadcasting a refresh to a large channel (a new app config, a forced logout) SHOULD set it.
- **Honor overload responses.** `429` and `503` with `Retry-After` apply to stream connects and view loads alike ([HTTP §6](http.md#6-errors)). For a stream connect, `Retry-After` (plus up to 50% jitter) is a minimum on the backoff delay.

### 2.6 Compression

- SSE responses SHOULD be compressed (`Content-Encoding: br` or `gzip`), flushing after each message so the message isn't delayed. Later messages should compress against earlier ones, which matters for the small, repetitive messages channels carry. The client sees one ordinary gzip (or brotli) stream; how the server produces it is up to the server.
- **Compress once, not once per connection.** Every subscriber in a variant is sent byte-identical messages (no `id:` field, §2.2), so the official SDKs compress each message once and write the same bytes to all of them:
  - A gzip body is a header, a series of sync-flushed raw deflate **segments**, and a trailer. A segment may refer back only into bytes the client's decoder already holds, so a segment compressed against some history is valid for every connection whose client received exactly that history.
  - A connection's **history state** is the last 4 KB of plaintext it was sent. Connections that were sent the same messages in the same order share a state, and the next message's segment (compressed with the state's history as a preset dictionary: level 6, `windowBits` 13) is computed once for all of them. Per connection, the SDK keeps only its state, the gzip CRC-32, and the length.
  - An idle connection **forgets** its history (the ping cycle) and shares the empty state. This is always valid: the decoder keeps its window, and later segments just don't refer to it.
- The official SDKs use gzip on SSE when the client accepts it and send uncompressed otherwise. They never use brotli there, because its streams can't be continued from shared segments.
- NDJSON progressive documents are compressed like any HTTP response, flushing after each line.

### 2.7 Deployment

Streaming needs long-lived connections, so it does not run on request-scoped serverless platforms. A typical deployment has two tiers:

| Tier | Serves | Runs on |
|---|---|---|
| **Request tier** | Views, events (and the optional [section endpoints](sections.md#6-section-manifest-for-editors)) | Anything: serverless, edge, containers. Stateless and horizontally scaled. |
| **Stream tier** | `/_viewdat/stream` | Long-running async processes (Node, Bun, Deno, Rust, Python asyncio). One process holds many thousands of idle connections. |

Both tiers share the channel backend. Publishers (request handlers, jobs, webhooks) write to the backend and never talk to stream instances directly.

**Backends.** The in-memory backend lives inside one process: publishers and the stream connections they reach must run in the same process, and the stream tier is one instance. The two tiers above need the Redis backend ([Appendix A](#appendix-a-redis-channel-backend)). Serve both tiers over HTTP/2 or HTTP/3: browsers allow only about six HTTP/1.1 connections per origin, and a permanently open stream would take one of them.

### 2.8 Limits

A stream connection holds server resources for hours, so servers MUST bound them. The official SDKs use these defaults, configurable where an option is named (the TypeScript names are shown; Python uses snake_case, and seconds for durations):

| Limit | Option | Default | When exceeded |
|---|---|---|---|
| Channels per connection | `maxChannelsPerConnection` | 100 | See below: `too_many_channels` per channel. |
| Connections per user identity, per instance | `maxConnectionsPerUser` | 10 | A new connect gets `429 too_many_connections`. Anonymous connections count only toward the per-process limit. |
| Connections per instance | `maxConnections` | 10,000 | A new connect gets `503 overloaded` with `Retry-After: 5`. |
| Concurrent `authorize` calls per request | (fixed) | 16 | Later calls wait their turn. |
| Time one `authorize` call may take | (fixed) | 10 s, from when it starts | The channel is `forbidden`, as when it throws. |
| Channel renders running at once, per instance | `maxConcurrentRenders` | 100 | Later renders wait their turn. The wait doesn't count toward a section's own limit (§2.2.2). |
| Batches replayed per channel on a reconnect | `maxReplay` | 1,000 | A channel that missed more gets its baseline instead (§2.3), and the client recovers. A replay's batches are rendered a few at a time, and not after the connection closes. |
| Connection age | `maxConnectionAge` | 1 h | The connection is closed after its age times a random factor between 0.9 and 1, so connections opened together don't all close together. The client reconnects with `Last-Event-ID`, which runs authentication and channel authorization again, so a revoked session stops streaming. |
| Unread bytes per connection | `maxBufferedBytes` | 1 MiB | The connection is closed at once (§2.2, slow clients). Batches queued behind its initial messages count too, with the size they were published in, unless there is only one. |

- **Channels per connection.** The cap counts the channels a connection holds, and slots are counted **before** authorization, so a request can never make the server authorize more than the cap. On connect, the channel list (with duplicates and empty items removed, §2.2) is taken in request order: the first `maxChannelsPerConnection` are handled as usual (forbidden, baseline, or replay), and each later one gets the message `{ "channel": "...", "error": { "code": "too_many_channels" } }`, in request order, after the messages of the channels handled. A rejected channel isn't held, and the client drops it (it is reported like any channel error).
- **Shutting down.** A server that is draining (closing its stream connections for a restart or deploy) answers new stream connects with `503 shutting_down` and `Retry-After: 1`, and closes the open connections, whose clients reconnect to another instance.
- `429` and `503` on a connect are overload responses: the client backs off per §2.5 and doesn't treat them as authorization failures.

## 3. Use cases

| Use case | Mechanism |
|---|---|
| Home feed with slow recommendations | Progressive document: `Skeleton` then `replace` |
| Order tracking | Channel `order/{id}`: `replace` the status section (a section reference, so it's localized per subscriber), `insert` timeline entries |
| Chat | Channel `chat/{room}`: `insert` messages at `end`. Sending is a server event |
| Live scores or prices | Channel per entity: `update` the props |
| Long job ("Exporting… 40%") | The server event starts the job and returns `subscribe("job/{id}")`. The job publishes `update` progress, then `replace`s the progress UI with the result |
| Collaborative lists | Channel `list/{id}`: `insert`/`move`/`remove` from every collaborator's events |
| Force logout or new version | Channel `user/{id}`: `run` an app action, or `refresh` |

## 4. Optional streaming

Streaming is optional for both sides:

- A client enables progressive documents by sending `Accept: application/vnd.viewdat+ndjson`, and channels by connecting to `/_viewdat/stream`. There is no other negotiation.
- Servers that don't support streaming ignore `+ndjson` and return plain JSON, and return `404` for `/_viewdat/stream`. Clients then ignore `channels` and `subscribe` ops until the connection context changes.
- A document SHOULD remain correct, if staler, without its channels.

---

## Appendix A: Redis channel backend

**Status:** Normative. Optional: an SDK may ship only the in-memory backend. An SDK that ships a Redis backend MUST follow this appendix exactly, so that a tier can mix SDKs (a Python request tier publishing to a Rust stream tier) on one Redis. A client never sees any of it.

### A.1 Conventions

- **Server.** Redis 7.0 or later, or Valkey, as one primary (standalone, Sentinel, or a managed primary with replicas). Redis Cluster is out of scope: a publish touches two keys of a channel in one script.
- **Durability settings.** Set `maxmemory-policy noeviction` (an evicted `seq` key restarts its channel, A.3), and with replicas set `min-replicas-to-write` to at least 1. With asynchronous replication, a failover can lose the newest writes, so a channel's `seq` can go backwards or its log can lose batches. Clients recover through the resubscribe read (A.4) or as a gap ([§2.3](#23-ordering-and-gaps)), but a client drops batches whose `seq` is at or below the last one it saw, until the channel passes it. A channel that publishes more than 1,000 batches per second for long stretches runs its `seq` ahead of the clock, so losing all state of such a channel can restart it below a client's baseline for the same reason.
- **Prefix.** `{p}` is the key prefix, default `viewdat`, configurable. Every instance of one deployment uses the same value. Braces in this appendix mark placeholders: they aren't Redis hash tags, and no key contains a brace.
- **Names and text.** `{channel}` is used as it is, as UTF-8 bytes (Redis keys and pub/sub channels are binary-safe). All JSON is compact UTF-8. Integers are written in decimal.
- **Time.** The Redis server's clock is the only clock: the scripts read it with `TIME`, so publishers with skewed clocks agree.
- **Connections.** An instance uses one command connection (multiplexed or pooled) and **one dedicated subscriber connection**, which holds every subscription of the instance: the channels its connections listen to (A.4). Subscriptions are awaited: an SDK treats `SUBSCRIBE` as done only when Redis has confirmed it.
- **Clients.** Each official SDK uses its ecosystem's Redis client (`redis` for Node.js, `redis.asyncio` for Python, the `redis` crate with Tokio for Rust), and the two scripts below are loaded as registered scripts (`EVALSHA`, falling back to `EVAL` on `NOSCRIPT`, which all three do for you).

### A.2 Keys and channels

| Name | Type | Holds |
|---|---|---|
| `{p}:seq:{channel}` | string | The channel's current `seq`, as a decimal integer. |
| `{p}:log:{channel}` | stream | The replay buffer: one entry per batch with fields `seq` and `ops`. |
| `{p}:ch:{channel}` | pub/sub | Published batches, as `<seq>\n<ops JSON>` (A.3). |
| `{p}:exp:{h}` | string | A cached expansion, `M…` or `W…`, for 30 s (A.5, SHOULD). |
| `{p}:lock:{h}` | string | The single-flight lock of one expansion, for 5 s (A.5, SHOULD). |
| `{p}:widen:{h}` | set | Learned variant widenings (A.6, SHOULD). |

`{h}` is the lower-case hexadecimal SHA-256 (64 characters) of a UTF-8 string defined in A.5 and A.6.

### A.3 Publishing and sequence numbers

A batch is published by running this script (the **publish script**). It is the only writer of `seq` and `log`, and it is atomic, so every listener sees one channel's batches in `seq` order:

```lua
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
local seq = string.format('%d', redis.call('INCR', KEYS[1]))
redis.call('XADD', KEYS[2], '*', 'seq', seq, 'ops', ARGV[1])
local listeners = redis.call('PUBLISH', ARGV[2], seq .. '\n' .. ARGV[1])
local cutoff = string.format('%d', now - tonumber(ARGV[3]))
if listeners > 0 then
  local len = redis.call('XLEN', KEYS[2])
  local keep = tonumber(ARGV[4])
  if len > keep then
    redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff, 'LIMIT', len - keep)
  end
  redis.call('PEXPIRE', KEYS[2], 86400000)
else
  redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff)
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
redis.call('PEXPIRE', KEYS[1], 604800000)
return tonumber(seq)
```

Called with `KEYS = [{p}:seq:{channel}, {p}:log:{channel}]` and `ARGV = [ops, {p}:ch:{channel}, "120000", "1000"]`, where `ops` is the **source batch's `ops` array** as compact JSON (section references unexpanded, [§2.1.1](#211-published-batches-are-expanded-per-subscriber)). It returns the batch's `seq`, an integer.

- **`seq`** comes from `INCR`, so it is strictly increasing and usually grows by 1. When the key doesn't exist, it first starts at the Redis time in milliseconds, so the first `seq` is that value plus 1 ([§2.3](#23-ordering-and-gaps), restarting a channel's numbering). Redis can't tell a channel it never saw from one whose key it lost (expiry, eviction, `FLUSHALL`), so **every** unknown channel starts there, and a client holding an older number sees a gap and recovers. The key expires after 7 days without a publish or a baseline read.
- **Message.** The pub/sub message is the `seq` in decimal, one line feed (`0x0A`), and the `ops` JSON, exactly as stored in the log's `ops` field. A listener splits at the **first** line feed. Nothing else is in the message: the channel name is in the pub/sub channel, and the expansion for each subscriber happens in the listener.
- **Log entry.** Each batch is also appended to `{p}:log:{channel}` with fields `seq` and `ops` (the same two strings), under an automatic entry id. Entries are in `seq` order and, until the log is trimmed or the key is lost, consecutive.
- **Retention** ([§2.3](#23-ordering-and-gaps)) follows from whether the channel has listeners, which the script learns from `PUBLISH`'s reply (the number of subscribers that received the message, across all instances):
  - *With listeners:* entries are dropped only when they are older than the window (`ARGV[3]`, 2 minutes) **and** the log holds more than the minimum (`ARGV[4]`, 1,000 entries), which is the "larger of the two" rule. `LIMIT` keeps the trim from going below the minimum. Trimming is approximate (`~`), so it may keep a little more. The log key is kept for 24 hours after the last publish.
  - *Without listeners:* entries older than the window are dropped, and the log key expires after the window, so an idle channel leaves only its `seq` behind.
- A publisher doesn't know who listens, and doesn't wait for anyone: delivery to instances is what `PUBLISH` does.

### A.4 Listening, baselines, and replay

An instance listens to a channel while at least one of its stream connections is subscribed to it:

1. On the first local subscriber of `{channel}`, `SUBSCRIBE {p}:ch:{channel}` on the subscriber connection, and **wait for the confirmation**. On the last one leaving, `UNSUBSCRIBE`.
2. Then read the channel's current `seq` and any replay by running this script (the **read script**), which also creates `{p}:seq:{channel}` at the Redis time in milliseconds when it is missing, so that the first publish after a baseline is `baseline + 1` and not a gap:

```lua
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
redis.call('PEXPIRE', KEYS[1], 604800000)
local cur = tonumber(redis.call('GET', KEYS[1]))
local out = { cur }
local n = cur - tonumber(ARGV[1])
if tonumber(ARGV[1]) < 0 or n <= 0 or n > tonumber(ARGV[2]) then return out end
local es = redis.call('XREVRANGE', KEYS[2], '+', '-', 'COUNT', n)
if #es ~= n then return out end
for i = 1, n do
  local f, s, o = es[i][2]
  for j = 1, #f, 2 do
    if f[j] == 'seq' then s = f[j + 1] elseif f[j] == 'ops' then o = f[j + 1] end
  end
  if tonumber(s) ~= cur - (i - 1) or o == nil then return { cur } end
  out[2 * (n - i + 1)] = s
  out[2 * (n - i + 1) + 1] = o
end
return out
```

Called with `KEYS = [{p}:seq:{channel}, {p}:log:{channel}]` and `ARGV = [last, maxReplay]`: `last` is the highest `seq` the client reported for the channel in `Last-Event-ID`, or `-1` when it reported none, and `maxReplay` is the server's replay limit ([§2.8](#28-limits), default 1,000). It returns an array whose first element is the channel's current `seq`. When it has replay, the rest is `seq1, ops1, seq2, ops2, …`, oldest first, covering exactly `last + 1` through the current `seq` (the `ops` are the source `ops` JSON strings of A.3). Otherwise the array has one element, and the caller decides from `last` ([§2.3](#23-ordering-and-gaps)):

| `last` | Result | Send the client |
|---|---|---|
| `-1` | current `seq` | the baseline `{ "channel", "seq": current, "ops": [] }` |
| equal to the current `seq` | current `seq` | nothing (it is up to date) |
| above the current `seq` | current `seq` | the baseline (the backend lost its state) |
| below it, replay returned | the batches | each batch, expanded for that client, in order |
| below it, none returned | current `seq` | the baseline (more than `maxReplay` behind, or the log no longer holds every batch) |

For a `last` of `-1`, the baseline's `age` ([§2.2.1](#221-changing-the-channel-set)) comes from the **age script**, run after the read script with `KEYS = [{p}:log:{channel}]`. It returns the ms since the newest log entry, or `-1` when the log is gone:

```lua
local t = redis.call('TIME')
local e = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
if #e == 0 then return -1 end
return math.max(0, t[1] * 1000 + math.floor(t[2] / 1000) - tonumber(string.match(e[1][1], '^%d+')))
```

Because the subscription is confirmed before the read, nothing published after the read's snapshot is missed. A message can arrive on the subscriber connection while a read is still pending, though, and it may or may not be covered by that read. The rule, for **every** local connection that subscribes to the channel (not only the one that caused the `SUBSCRIBE`, since a later connection's read starts after earlier messages were delivered to the others):

- Messages of the channel that arrive while a connection's read is pending MUST be **held for that connection**, in arrival order.
- When the read returns, the connection is sent the replay or baseline, then the held messages whose `seq` is above the returned `cur` (a held message at or below `cur` is covered by the read and dropped), and from then on every message directly. Batches are expanded for the connection only when they are sent.

Listeners also discard any message whose `seq` is not above the connection's baseline ([§2.3](#23-ordering-and-gaps)).

**Pub/sub is not durable.** When the subscriber connection drops and reconnects, the instance MUST resubscribe to every channel it listens to (awaiting each), and then run the read script for each of them with the highest `seq` it has delivered, delivering what comes back to its connections that are behind. What can't be replayed becomes a gap, which clients recover from.

### A.5 Expansion cache and single-flight

**SHOULD.** This section and A.6 are performance only: an instance that skips them renders its own expansions, and everything else in this appendix is unaffected. An instance that implements them MUST follow them exactly. An SDK that caches expansions in a different format MUST NOT use the keys `{p}:exp:*`, `{p}:lock:*`, and `{p}:widen:*` under the same prefix as an SDK that follows this appendix, because it would read values it can't parse: it uses a different `{p}` for them.

A published batch is rendered once per variant across the whole tier ([§2.1.1](#211-published-batches-are-expanded-per-subscriber)). Instances share the result through Redis. An instance asks for `expansion(key, render)`, where:

- `key` is the compact JCS (RFC 8785) string of `[channel, seq, variant]`, where `variant` is an object from each dimension of the variant ([§2.1.1](#211-published-batches-are-expanded-per-subscriber): `catalog`, `locale`, `platform`, `timezone`, `user`) to the connection's string for it: the effective `Viewdat-Catalog` (`name@version`), the resolved locale, the platform and time zone headers, and the user's identity ([protocol §14](protocol.md#14-user-identity)). An absent header is `""`. Only the dimensions of the key's variant appear.
- **A variant that includes `user` doesn't use the shared cache.** Such a message is per user, so sharing it would only copy personal content into Redis for nothing. The instance renders it locally (collapsing concurrent identical renders in the process).
- `{h}` is the lower-case hexadecimal SHA-256 of `key`.
- A cached **value** is `M` followed by the message exactly as it is sent to the client (`{"channel":…,"seq":…,"ops":[…]}`, the text of the `data:` line), or `W` followed by the dimensions of a wider variant, comma-separated in alphabetical order (`W` + `catalog,locale`). `W` means that the render of this key turned out to vary on more than the key says, so the message was stored under the wider key and readers follow it ([§2.1.1](#211-published-batches-are-expanded-per-subscriber): the union of `varies` is only known after rendering). A `W` that adds `user` is an answer for this key, and the instance renders the wider variant locally.

The procedure:

1. `GET {p}:exp:{h}`. A value is the answer.
2. Otherwise `SET {p}:lock:{h} 1 NX PX 5000`. If it succeeds, this instance renders, after one more `GET {p}:exp:{h}` (the previous winner may have stored its value and released the lock between step 1 and this `SET`): a value is the answer, and the lock is deleted (step 2.3).
   1. Run `render()` to get a value. (If the render finds a wider variant, it first stores the message under the wider key with this same procedure, and its value for this key is the `W` value.)
   2. `SET {p}:exp:{h} <value> NX PX 30000`. If that doesn't set the key (another writer was first), `GET` it and use what is there, so every instance sends the same bytes.
   3. `DEL {p}:lock:{h}`. If the render failed, only `DEL` the lock and raise the error.
3. If the lock is held, another instance is rendering. Poll `GET {p}:exp:{h}` every 25 ms. If the lock is gone and the value is still missing (the winner failed), start again at step 1. After 5 seconds of waiting, render locally without storing.

An instance MAY keep the values it reads in a short-lived local cache, and MUST collapse concurrent requests for one key within the process into one.

### A.6 Learned widenings

**SHOULD** (see A.5). A section's declared `varies` can be narrower than what its output really depends on, because of nested sections ([sections §2](sections.md#2-registering-sections)). An instance that finds out records it, so that the whole tier keys later publishes of the same sections correctly from the start:

- `{sections-key}` is the compact JCS string of the sorted, de-duplicated array of the names of the sections written **directly** in the batch's ops (for example `["orderStatus","recs"]`). `{h}` is its SHA-256.
- Learning `dims` is `SADD {p}:widen:{h} <dimension>…` followed by `PEXPIRE {p}:widen:{h} 86400000`. The members are dimension names from A.5.
- When planning a batch, an instance reads `SMEMBERS {p}:widen:{h}` and adds them to the dimensions it keys the batch by. It MAY cache the result in memory for a few seconds.

### A.7 Conformance

The Redis backend is tested by each SDK against a real Redis, and by a cross-SDK test: one SDK publishes and another delivers (including replay). The `stream` fixtures ([conformance](conformance/README.md)) run against the in-memory backend. Their `seq` numbers start at 1, which this backend doesn't do (A.3), so a Redis run compares messages after replacing each `seq` with its offset from the channel's first baseline.
