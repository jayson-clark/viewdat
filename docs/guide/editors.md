# Building Editors on Viewdat

Viewdat doesn't include a visual editor, but it's designed to be the **rendering and data core** of one: page builders, CMS block editors, email and onboarding-flow designers, internal tools. Because a document is plain data, an editor is mostly a document-manipulation UI wrapped around `<ViewdatEditorView>`. Everything it needs on top of the renderer is in `@viewdat/react/editor`.

## What the core provides

| Need | Provided by |
|---|---|
| Render the document being edited, with real components | `<ViewdatEditorView store={store} />` from `@viewdat/react/editor`, and your app's registry |
| Select nodes, draw outlines, add drop zones | `decorate(node, path, element)` on `ViewdatEditorView` |
| Show a site's own colors and fonts | `theme` on `ViewdatEditorView`: a theme resource, limited to what the app lets a server theme change. `onThemeIgnored` reports the rest |
| Clicking a button selects it instead of firing | `interceptAction(action, node) → "handled"` on `ViewdatEditorView` |
| Property panels | `catalog.json` prop schemas (JSON Schema) plus `meta` (labels, icons, categories) |
| Valid-structure rules (what can go where) | Catalog `children`, `slots`, `types` |
| Token pickers (spacing, tones) | Catalog `tokens` |
| Custom values next to tokens (37 px, a hex color, a font size) | `defineStd({ raw })` in the app's catalog: the props' schemas then offer the raw value as an alternative to the token |
| Per-breakpoint overrides | Props marked `x-viewdat-breakpoints` in `catalog.json` |
| Edit operations | The protocol's ops: `insert`, `move`, `remove`, `update`, `replace` |
| Undo/redo, history, collaboration | Op batches are data, so you can log, invert, and broadcast them |
| Validation | `@viewdat/protocol` and catalog validators |
| Dynamic content (data, personalization) | [Section references](../../spec/sections.md) plus the [section manifest and preview](../../spec/sections.md#6-section-manifest-for-editors) |

## Edits are ops

The same ops the server uses to update clients are the editor's command set:

```ts
import { ViewdatEditorView, useEditorStore } from "@viewdat/react/editor";

const store = useEditorStore(initialDoc);   // created once, like useState; render it with <ViewdatEditorView store={store} />

// drag a Button into the hero section
store.apply([{ op: "insert", parent: "hero", at: { after: "hero-title" }, nodes: [{ type: "Button", id: newId(), props: { label: "Shop now" } }] }]);

// edit a prop in the panel
store.apply([{ op: "update", id: selectedId, props: { tone: "primary" } }]);
```

For undo, keep the document before each batch (stores are immutable, so that's cheap) and restore it. Collaborative editors can broadcast batches over a channel to other editors. The protocol's atomic batch semantics make each user gesture a single undo step.

## Saving and serving

The editor saves the document JSON. Your server serves it, either as-is through `view(path)` returning the stored document, or composed into a larger view:

```ts
app.view("/promo/:slug", async (ctx, { slug }) => {
  const page = await pages.get(slug);          // edited document
  return { root: <Stack>{AppHeader(ctx.user)}{page.root}{AppFooter()}</Stack> };
});
```

## Dynamic content in edited documents

Editors get dynamic content through **[section references](../../spec/sections.md)**. Developers register sections on the server (`recommendedProducts`, `userGreeting`, `orderSummary`), each with a params schema and editor `meta`. The editor:

1. Loads the **section manifest** and shows sections in the palette next to catalog components.
2. Inserts a reference when the user drops a section in: `{ "section": "recommendedProducts", "params": { "limit": 6 }, "id": "recs" }`. The params form is generated from the section's JSON Schema.
3. Renders a live preview of the section, or a placeholder box if previews are disabled.

The manifest and preview ([sections §6](../../spec/sections.md#6-section-manifest-for-editors)) come from every official SDK, and both are off until you enable them:

- **Build time:** `viewdat sections export --app ./src/app.ts > sections.json` (TypeScript), `python -m viewdat sections export module:app`, or `app.sections_manifest()` in Rust. The manifest is `{ "sections": { name: { params, meta? } } }`, with `params` as a JSON Schema.
- **Runtime:** `GET /_viewdat/sections` serves the manifest, and `POST /_viewdat/sections/{name}/preview` with `{ "params": {...} }` returns `{ "node": ... }`, the section rendered with the request's own context. Enable them by passing the `authorize` function: `authorizePreview: authorize` (TypeScript), `authorize_preview=authorize` (Python), or `.authorize_preview(authorize)` (Rust). It is required, because anyone who passes it can render any section. See the [server guide](server.md#section-manifest-and-preview) and [deployment](deployment.md#security).

Without them, an editor can list sections from its own config and draw references as placeholder boxes.

### Previewing the whole document

Instead of one preview per reference, an editor can send the whole source document and get back what a client would be served:

```
POST {base}/_viewdat/preview
{ "document": { "path": "/home", "root": { "type": "Stack", "children": [ { "section": "recommendedProducts", "params": { "limit": 4 } } ] } } }
→ 200 { "document": { "viewdat": "1.0", "path": "/home", "root": { ... } } }
```

The same `authorize` enables it. It renders for the request's own user, locale, platform, and catalog version, so the editor sets the headers it wants to preview ([sections §6.3](../../spec/sections.md#63-whole-document-preview)). Render the returned document in a plain `ViewdatView` or `ViewdatEditorView` to see the page as users get it.

### Mapping output back to source

In the preview, the root node of every expanded section carries `$src`, which says where it came from:

```json
{ "section": "recommendedProducts", "ref": "home-recs", "path": "root.children.2" }
```

`ref` is the reference's `id`, and `path` is its place in the source document. When a user clicks something a section produced, the editor can select the reference behind it. Servers also add `$src` in development mode, and never in production ([protocol §3.3](../../spec/protocol.md#33-source-mapping), [sections §3.1](../../spec/sections.md#31-source-mapping)).

### References on the canvas

On the canvas, a reference is one more node to select, move, and delete. In **source mode** the store keeps references as they are, and the editor decides how to draw them, typically with the preview it fetched:

```tsx
const store = useEditorStore(doc, { sourceMode: true });
<ViewdatEditorView store={store} sectionRefs={{ render: (ref) => <Preview of={ref} /> }} />
```

Editors never need their own binding syntax, and anything dynamic is developer-written code with typed params. If an editor wants "the user's first name in this headline," a developer registers a small section for it (`userGreeting`) instead of the editor introducing `{{user.firstName}}`.

## Editor-only metadata

Use `meta` freely: catalog `meta` for palette categories, icons, and default props, and document `meta` for editor bookkeeping. Runtimes ignore it. Strip editor-only data on save if it shouldn't reach production clients.
