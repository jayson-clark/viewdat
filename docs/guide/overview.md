# What is Viewdat?

## What Viewdat is

Viewdat is a protocol and a set of libraries that put **your server in charge of the views, the mutations, and the live updates**, with the client reduced to a renderer:

1. **Loading.** The server builds a tree of nodes for a view. Each node names a component type, gives it props, and wires its events to actions. The client renders that tree with components from a **registry** compiled into the app.
2. **Interacting.** User interactions dispatch **actions**. Some run locally from a fixed, compiled-in set. Others are **server events**: the server does the work and returns **ops**, which patch the tree.
3. **Live updates.** The server publishes op batches on **channels**, and every subscribed client applies them the same way.

You bring the components (your design system) and the backend. Viewdat is the protocol between them and the renderer on each platform.

## What it replaces

Server-driven UI is usually pitched as a way to change layouts without an app release. Viewdat does that, but the bigger effect is on everything *behind* the view. A typical app builds three layers between the server and the UI and keeps them in sync by hand:

| You'd usually build | With Viewdat |
|---|---|
| **Read endpoints** that return data, plus client code that turns the data into views | A **view** handler returns the UI tree directly ([server guide](server.md)) |
| **Write endpoints**, plus a client cache (React Query, Redux, SWR) with invalidation or refetch logic | An **event** handler does the mutation and returns the ops that update the view ([interactivity](interactivity.md)) |
| **A realtime layer** (sockets, a push service) and client code that merges pushed data into local state | **Channels** push op batches with ordering, gap recovery, and fan-out across instances ([streaming spec](../../spec/streaming.md)) |

The three share one format: a document on the first load, ops after that. Because the client never holds data apart from the UI, there is no client data layer to keep consistent, no response shapes to version for the app, and no "which queries does this mutation invalidate" question. A feature is a view handler and its event handlers, in one place on the server.

This puts Viewdat in the same family as Phoenix LiveView, Hotwire, and htmx: the server renders and the client applies changes. The differences are that Viewdat targets native components on web and React Native rather than the DOM, the contract between server and client is a typed [catalog](catalogs.md), and the server keeps no per-client view state (see [non-goals](#non-goals)).

### What it doesn't replace

Viewdat is the layer your app talks to, not your **data API**. Keep (or build) one for:

- **Other consumers:** partner integrations, webhooks, CLIs, and clients that aren't built on Viewdat.
- **Data the device itself needs:** offline sync with conflict resolution, search or filtering over large datasets, charts and editors that compute over raw data. Components in your registry are ordinary app code, so one can call your API for these while the rest of the view stays server-driven.
- **Your domain layer.** View and event handlers call your database and services like any API handler would. Viewdat sits at the edge, not in place of your business logic.

## Principles

1. **The client is dumb on purpose.** It resolves references and applies ops. It never evaluates expressions, runs templates, or executes downloaded code. If something needs logic, the logic goes on the server or into a compiled-in action.
2. **The protocol is the product.** Everything is specified as JSON with a JSON Schema and conformance fixtures. SDKs are conveniences, and any language can speak Viewdat. The protocol has its own version, separate from the packages'.
3. **One contract: the catalog.** Components, their props, their events, client actions, and design tokens are declared once. Types, validation, codegen, compatibility checks, and editor tooling all come from that declaration.
4. **Updates are ops, always.** The first load of a view is a document. Everything after that is a batch of ops. There is no "send the whole view again" mode.
5. **The server is stateless.** Every request carries what it needs. The server holds no per-client session state, so views and events run the same on serverless, behind load balancers, and in any language. Live channels need long-lived connections and run on a separate stream tier ([architecture](architecture.md#deployment), [deployment guide](deployment.md)).
6. **Semantic styling.** The server sends meaning (`tone="danger"`, `gap="md"`), not CSS. Each platform maps tokens to its native look, and a server can supply a theme that changes the values the app allows it to.
7. **Explicit over magic.** State keys, ids, events, and what each server event sends are all spelled out in the document.
8. **Performance is designed in, not bolted on.** Every update is a minimal op batch, every repeated cost (renders, reconnects, refreshes) has a rule that bounds it, and the budgets are written down and benchmarked ([performance](performance.md)).

## Non-goals

- **A template or expression language.** The server is the template engine, in whatever language you use. See [Design](design.md#the-server-is-the-template-engine).
- **Client-side data bindings or computation.** The client reads and writes `$state` and reads `$env` facts about its device, but it never fetches, transforms, or computes. Computed values arrive in the tree or in state, written by the server.
- **Binding or interpolation syntax in stored documents.** Dynamic content in data-authored documents comes from [section references](../../spec/sections.md), which are code on the server.
- **Built-in components.** The protocol and the runtimes define no buttons or layouts. Your catalog defines all of them. An optional standard catalog package exists for apps that want a starting point, but it is an ordinary catalog outside the protocol.
- **A visual editor.** Viewdat is designed so editors can be built *on top of* it ([guide](editors.md)), but it doesn't include one.
- **Stateful server sessions** in the style of LiveView. Live updates come from [streaming channels](../../spec/streaming.md), not from server-held view state.
- **Raw CSS or style objects in the protocol.** If an app wants an escape hatch, it declares one as a component prop in its own catalog.

## Vocabulary

| Term | Meaning |
|---|---|
| **View** | The unit Viewdat serves: a path that maps to a document, with its own state, events, subscriptions, and `ETag`. A **screen** is a view shown as a navigation route of the host app. A view may also be **empty** (its document has `root: null`, or the server answered `204`): it renders nothing until a `root` op fills it. |
| **Document** | The full description of one view: root node, initial state, subscriptions, metadata. Sent once per view load. |
| **Node** | `{ type, id?, props?, children?, slots?, on?, visible?, fallback? }`, one element in the tree. |
| **Component** | A named UI primitive declared in the catalog and implemented once per platform. |
| **Catalog** | The declared set of components, client actions, and tokens, with versions. Serialized as `catalog.json`. |
| **Registry** | One platform's implementation of the catalog's components, e.g. `Button` for web and for React Native. |
| **State** | A flat per-view map of `key → JSON value` that lives on the client. Inputs write to it, and props can read it with `$state`. |
| **Action** | Data describing something to do when an event fires: `navigate`, `setState`, `server`, `sequence`, or an app action. |
| **Server event** | The `server` action. The client posts it to the view's path, and the server's handler returns ops. |
| **Op** | One atomic change: `replace`, `insert`, `remove`, `move`, `update`, `setState`, `navigate`, `run`, ... |
| **Batch** | An ordered list of ops applied atomically as one render. |
| **Channel** | A named stream the server can push op batches on (live data). |
| **Section** | A server function that renders one subtree with a stable id. Used for initial render, for re-rendering in event responses and on channels, and through **section references** (`{ "section": "name", "params": {} }`) in stored documents, which the server expands before sending. |
| **Theme** | A set of token values and fonts a server names by an immutable id (`brand@7`). The client fetches it and applies as much as the app allows. |
| **Environment reference** | `{ "$env": "breakpoint" }`: a reference to a fact only the client knows (breakpoint, orientation, color scheme, reduced motion). It resolves like a state reference. |
| **Region** | A `ViewdatView` that is not a route: it sizes to its content and never scrolls, and sits inside a screen you wrote. |
| **Path** | A view's address, like `/products/42`. It is also where its events are posted. |
