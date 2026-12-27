# @viewdat/std

The standard [Viewdat](https://github.com/jayson-clark/viewdat) catalog: what nearly every app needs, built once for the web and React Native. It lives outside the protocol and the runtimes; use it as is, extend it, or read it as a reference for your own registry.

| | Components |
| --- | --- |
| Layout | `Stack`, `Scroll`, `Spacer`, `Divider`, `Region` |
| Content | `Text`, `RichText`, `Image`, `Video`, `Embed`, `Icon` |
| Input | `Button`, `TextField`, `Select`, `DateField`, `Checkbox`, `Switch` |

- `@viewdat/std`: the catalog (`std`, `defineStd()`) and the schemas custom components can reuse (`inlineText()`, `richText()`, `media()`, `video()`, `sizeProps`), for defining catalogs. Brings zod.
- `@viewdat/std/client`: the default theme (`stdTheme`, `stdBreakpoints`) and helpers for components that show media (`pickSource`, `focalCrop`, `focalPosition`, `placeholderColor`, `placeholderImage`). Without zod, like the registries.
- `@viewdat/std/web`: `createStdRegistry({ icons, embeds })` for `@viewdat/react-dom`.
- `@viewdat/std/native`: `createStdRegistry({ icons, embeds })` for `@viewdat/react-native`.

```sh
npm install @viewdat/std @viewdat/catalog zod
```

## Use it

```tsx
import { stdBreakpoints, stdTheme } from "@viewdat/std/client";
import { createStdRegistry } from "@viewdat/std/web"; // or "@viewdat/std/native"
import { ViewdatProvider, ViewdatView, createClient } from "@viewdat/react-dom";

const registry = createStdRegistry({ icons });
const client = createClient({ baseUrl: "https://api.example.com", catalog: registry.catalog, breakpoints: stdBreakpoints });

<ViewdatProvider client={client} registry={registry} theme={stdTheme}>
  <ViewdatView path="/" />
</ViewdatProvider>;
```

`icons` maps names to glyphs the app supplies: `{ star: ({ size, color }) => <StarSvg width={size} fill={color} /> }`. `Icon` and `Button.icon` show nothing for a name that isn't there.

Components read their values from `useTheme()`. `stdTheme` has light and dark values. Where your own theme lacks a value, `stdTheme`'s is used.

## Composing it into an app catalog

An app [includes](https://jayson-clark.github.io/viewdat/guide/catalogs#composing-catalogs) `std` and adds its own components:

```ts
import { defineCatalog, component } from "@viewdat/catalog";
import { std } from "@viewdat/std";

export const catalog = defineCatalog({
  name: "shop",
  version: 1,
  include: [{ catalog: std, adopted: { 1: 1 } }],
  tokens: { space: ["none", "xs", "sm", "md", "lg", "xl"] /* and the other std groups; add your own values */ },
  components: { ProductCard: component({ /* ... */ }) },
});
```

If your catalog declares a token group that `std` uses (`space`, `radius`, `tone`, `surface`, `shadow`, `gradient`, `textStyle`, `breakpoint`), it must list every value `std` defines. Groups you leave out come from `std`.

Then build the registry, with `stdComponents` from the same module as `createStdRegistry`:

```ts
const registry = createRegistry(catalog, { ...stdComponents({ icons }), ProductCard });
```

Your own components can be built from std's: `const { Stack, Text } = stdComponents()`, then `<Stack props={{ gap: "sm" }}><Text props={{ text: name }} /></Stack>`. `props` are type-checked; `events`, `bind`, and `children` are optional.

## Raw values

std's props take tokens: the theme names every color, space, and radius, and a server can only choose among them. An app whose documents are written by the brand owner (a visual site or page builder) can let them take raw values too, for one-offs, by including `defineStd({ raw })` in its catalog instead of `std`:

```ts
import { defineStd } from "@viewdat/std";

export const catalog = defineCatalog({
  name: "sites",
  version: 1,
  include: [{ catalog: defineStd({ raw: ["space", "radius", "color", "font"] }), adopted: { 1: 1 } }],
  components: {},
});
```

| Group | Where | Raw value |
| --- | --- | --- |
| `space` | wherever a `space` token goes: padding, gaps, `Spacer.size` | a number of px: `{ "padding": 37 }` |
| `radius` | wherever a `radius` token goes, the corners too | a number of px |
| `color` | wherever a `surface` or `tone` token goes: `background`, borders, text and icon tones, `Button.tone`, a text run's `tone` and `highlight` | a hex color (`"#1a2b3c"`, `#rgb`, `#rrggbbaa`), or `{ "light": "#...", "dark": "#..." }` |
| `font` | `Text` and `RichText`: `fontFamily`, `fontSize`, `fontWeight` (`"100"` to `"900"`), `lineHeight`, `letterSpacing`; a text run: the same but `lineHeight` | over the text's `textStyle`, field by field |

Each takes breakpoint maps where the token does (`{ "base": 12, "md": "lg" }` mixes them). A raw `Button.tone` gets black or white text, whichever contrasts more. A `fontSize` without a `lineHeight` keeps the text style's proportion. A `fontFamily` names a family the theme loads (its `fonts`), or `monospace`, which works on every platform; a name the device doesn't have falls back to its default font.

Raw values are deliberately narrow: never CSS text, so nothing can be injected and React Native shows the same thing. A value that isn't one (a malformed hex) renders like no value. A single hex color is the same in both color schemes: give `{ light, dark }` where dark mode matters, and mind the contrast, which a token would have guaranteed. A value used twice belongs in the theme. In `catalog.json`, a raw value is an alternative to the token in the prop's schema, so an editor can offer a token picker with a custom value next to it.

The registries render raw values whichever catalog they are built from; the app's catalog decides whether a server may send them. Plain `std` stays token-only.

## Layout

`Stack` is a flex container: `direction` (`row`, `column`, or `layers`), `reverse`, `gap` (`gapX`, `gapY`), `padding` (`paddingX`, `paddingY`, and the sides), `align`, `justify`, `wrap`, `background`, `gradient`, `border`, `shadow`, `radius` (and per corner), `clip`, `opacity`. `space`, `radius`, `surface`, `shadow`, `gradient`, and `tone` props are tokens; the theme gives their values.

`gapX` is the space between children side by side and `gapY` between children one above another, which in a `wrap` row is the space between its lines: `{ "gap": "sm", "gapY": "lg" }` is a grid with tight columns and well-spaced rows. Either wins over `gap`.

Padding (on `Stack` and `Scroll`) is `padding` all round, `paddingX` and `paddingY` on an axis, or `paddingTop`, `paddingBottom`, `paddingStart`, and `paddingEnd` on one side. The most specific wins: `{ "padding": "md", "paddingTop": "none" }` pads every side but the top. `start` and `end` follow the text direction (left and right in English, the other way round in Arabic or Hebrew). With breakpoint maps, each prop resolves at the breakpoint first, so a side given at `base` still beats `padding` given at `md`.

`gradient` paints a `gradient` token over the `background` color. Its theme value is a CSS `linear-gradient(...)` (React Native takes the same text, on the New Architecture), so the theme decides the colors and direction, with dark values for the dark scheme. std's are `primary` (a wash of the primary tone), `subtle` (the base surface into the raised one), `scrim` (darkens the bottom of a photo, for a caption), and `none`. Add your own to the group in your catalog and theme. A theme value that isn't a linear gradient, or loads a `url(...)`, is ignored.

`backgroundImage` puts a [media value](#images) behind the content, cropped to cover the `Stack` around its focal point. `overlay` (0 to 1) covers it with that much of the `background` color, to keep text readable. For light text on a photo, whatever the page's scheme: `{ "backgroundImage": ..., "overlay": 0.5, "background": "base", "colorScheme": "dark" }`. A `gradient` goes over the image and its overlay: `{ "backgroundImage": ..., "gradient": "scrim", "colorScheme": "dark", "justify": "end" }` puts a readable caption at the bottom of a photo.

For a card, `border` draws a hairline in a `surface` color (`borderTop`, `borderBottom`, `borderStart`, and `borderEnd` on one side, over `border`; `none` for no line, so `{ "border": "border", "borderBottom": "none" }` leaves the bottom open and `{ "borderEnd": { "base": "none", "md": "border" } }` rules off a sidebar only once it sits beside the content), `shadow` is `none`, `sm`, `md`, or `lg`, and `clip` cuts the children off at the rounded corners (a photo at the top of a card), but not the card's own shadow. On React Native, shadows need the New Architecture.

`colorScheme` gives a `Stack` and everything in it the theme's `light` or `dark` values, whatever the page uses, or the opposite of what is around it (`inverse`). That makes a dark band on a light page: text, links, dividers, borders, and inputs all follow, as do your own components that read `useTheme()`. It needs a theme with dark values (`stdTheme` has them). `$env.colorScheme` is still the device's.

`reverse` shows the children in the opposite order. `{ "direction": { "base": "column", "md": "row" }, "reverse": { "base": false, "md": true } }` puts an image above its text on a phone and to the right of it on a wide screen. Only the look changes: screen readers and the Tab key follow the document's order, so use it where either order reads well, and not to reorder several buttons or fields.

`direction: "layers"` puts the children on top of each other, the way a design tool stacks layers: the first child sets the size, and each later one covers it edge to edge, in document order (later ones on top). A later layer places its own content with its own `align`, `justify`, and `padding`, so a caption over a photo is `{ "direction": "layers" }` with an `Image` and then `{ "justify": "end", "padding": "md" }` around the text. Like any direction it takes a breakpoint map: `{ "base": "column", "md": "layers" }` puts the caption under the photo on a phone and over it on a wide screen. `gap`, `reverse`, `align`, `justify`, and `order` don't apply to layers. Lower layers are for show: what can be pressed belongs in the top one, which covers them. A `backgroundImage` is simpler when all you need is a photo behind content: layers are for when the content under is any node (a video, a map, a whole card). On React Native, layered Stacks need the New Architecture (`display: contents`).

`radius` rounds every corner; `radiusTopStart`, `radiusTopEnd`, `radiusBottomStart`, and `radiusBottomEnd` round one, over `radius` (`{ "radius": "lg", "radiusBottomStart": "none", "radiusBottomEnd": "none" }` for a tab). `start` and `end` follow the text direction. `opacity` (0 to 1, on `Stack` and `Image`) fades a node and everything in it; text has none of its own, because a faded label is how contrast gets lost.

`order` moves one child: siblings go in ascending `order` (0 by default), those with the same value in the document's order. `{ "order": { "base": -1, "md": 0 } }` on an image puts it above the text beside it on a phone, and back in its place from `md` up. It is a child's prop, next to `width` and `height`, so moving one child never means rewriting its siblings, and it takes a breakpoint map. It has no effect among layers or outside a `Stack` or `Scroll`. Like `reverse`, it moves what you see: on the web, screen readers and the Tab key follow the document's order, while on React Native they follow the order on screen. Every std component that takes `width` takes `order`; a custom component next to them keeps its place unless it applies `order` itself.

A `Stack` with a `press` action is pressable as a whole (a clickable card), and a real link when the action goes to a URL. Buttons and links inside it keep working: on the web the card's link sits behind its content, so nothing is nested. Screen readers name the card by its content. On native, give a card that has its own buttons an `a11yLabel`, or VoiceOver reads the whole card as one element and can't reach them.

A node sizes itself inside its parent `Stack` (or `Scroll`) with `width` and `height`: `"hug"` (the content), `"fill"` (the free space), `{ fixed: px }`, or `{ fraction: 0..1 }`, plus `minWidth`, `maxWidth`, `minHeight`, `maxHeight`. Fractions leave room for the parent's `gap`, so those that add up to 1 fill one line. For a grid that adapts to its width, give the children of a `wrap` row `"fill"` and a `minWidth`: as many fit on a line as their minimum allows, and they share the rest. Sizes follow the parent's axis, even when the parent's direction changes with the breakpoint. `Spacer` is a fixed gap (`size`) or all the free space; `Divider` is a hairline.

## Breakpoint maps

A prop that only changes how its own node looks takes a breakpoint map, `{ base, sm?, md?, lg? }` (`breakpointMap(schema)` from `@viewdat/catalog`): `{ "direction": { "base": "column", "md": "row" } }` stacks on narrow screens and lays out in a row from the `md` breakpoint (768 px in `stdBreakpoints`) up. Each level applies from its breakpoint until a wider one sets another value, in the catalog's breakpoint order. The widths are the client's `breakpoints`. Without any, the `base` values apply. On the web, maps become media queries, so server-rendered pages are laid out correctly before JavaScript runs.

That covers layout, sizing, spacing, and borders, and also `Stack`'s `background`, `gradient`, `overlay`, `shadow`, the radii, `clip`, and `opacity`, `Text`'s and `RichText`'s `textStyle` and `tone`, `Image`'s `fit`, `aspect`, `radius`, and `opacity`, `Button`'s `tone` and `variant`, and `Icon`'s `tone`. Props that change content (`text`, `label`, `icon`, `backgroundImage`, `media`), state (`busy`, `disabled`), or what a node's children inherit (`colorScheme`) don't: for those, render a variant per breakpoint with `visible` and `$env.breakpoint`. `Icon.size` doesn't either, because it is the pixel size the app's glyph is drawn at. A catalog editor can tell which props take maps from `x-viewdat-breakpoints` in `catalog.json`.

Custom components can take the same props: spread `sizeProps` into a `z.object`, wrap a prop in `breakpointMap(...)` from `@viewdat/catalog`, and resolve it with `valueAtLevel`/`levelOf` (`@viewdat/catalog/runtime`) and `useBreakpoints()`.

## Text and rich text

`Text` takes `textStyle` and `tone` tokens, `align`, `lines` (truncation), and `heading` (1 to 6: a real heading element on the web, the header role on native). `textStyle`, `tone`, and `align` take breakpoint maps, so a heading can be smaller on a phone: `{ "base": "title", "md": "display" }`.

A `Text`'s `text` is a string, or inline runs, the same as rich text's (below), for a line with some words bold, italic, colored, or linked. The runs are styled by the `Text` as a whole, with its `align`, `heading`, `lines`, and font props (where the catalog takes [raw](#raw-values) `font` values, as below):

```jsonc
{ "type": "Text", "props": { "textStyle": "display", "align": "center", "heading": 1, "fontFamily": "Brand", "text": [
  { "text": "Make it " },
  { "text": "yours", "marks": ["bold"] },
  { "text": ". " },
  { "text": "See how", "link": { "do": "navigate", "to": "/how" } }
] } }
```

- `Text` is a line or paragraph styled as a unit; `RichText` is flowing content (paragraphs, lists, quotes, headings of their own). Both render runs the same way, and take the same `textStyle`, `tone`, `align`, and font props, so a `Text` that needs a list becomes a `RichText` without losing its look.
- A line break (`\n`) in the text, or in a run, starts a new line, and spaces are kept as written, on both platforms. A `Text` of a few short lines needs no `RichText`; a list does.
- Bold is heavier than the text around it, whatever its weight (CSS's `bolder`: 400 becomes 700, 600 becomes 900), on both platforms.
- Links work as in rich text: inside a pressable `Stack` too, where they stay links of their own. A screen reader reaches each one on its own, except inside a pressable `Stack` on React Native, which it reads as one element unless the `Stack` has an `a11yLabel` (as with buttons in a card), and in a `Text` with an `a11yLabel`, which replaces its words, links included. On React Native, links aren't focusable from a keyboard.
- Screen readers don't announce bold, italic, or strikethrough. If a mark means something (an old price, struck through), say it in the words too.
- With `lines`, a link cut off by the truncation can still be reached with the Tab key on the web. Keep links where they won't be cut off.
- Runs don't take breakpoint maps: they are content. For different words per breakpoint, render a variant per breakpoint.
- `inlineText()` from `@viewdat/std` is the schema of `text`, for a custom component's prop. Pass the app's raw groups (`inlineText({ raw: ["color"] })`) for runs that take raw values where the app's `Text` does; `richText()` takes them too.

A run can also look different from the words around it, in `Text` and `RichText` alike:

```jsonc
[
  { "text": "Sale", "tone": "danger", "textStyle": "subheading" },
  { "text": " ends " },
  { "text": "tonight", "highlight": "warning", "marks": ["bold"] }
]
```

- `tone` colors the words, as a `Text`'s `tone` does. A link takes it too, in place of `primary`.
- `highlight` puts a tone's tint (its `subtle` value) behind the words, which keep their color. On the web it is a `<mark>`. It replaces the background of the `code` mark.
- `textStyle` sets the words' size, weight, family, and letter spacing from a text style. The line height stays the paragraph's, on both platforms: a run much larger than its paragraph needs a paragraph `textStyle` tall enough for it. The `code` mark keeps its family over it.
- With [raw](#raw-values) `color`, `tone` and `highlight` take hex colors (a hex highlight is the color itself, not a tint). With raw `font`, a run takes `fontFamily`, `fontSize`, `fontWeight`, and `letterSpacing`, over its `textStyle`.
- Runs are plain values, not breakpoint maps; vary the `Text`'s own props by breakpoint instead. A client on an older std shows the words in their paragraph's look.
- Mind contrast as with any color: a link, or `muted` words, on a highlight can be hard to read in the dark scheme, so give such a run a `tone` that reads on it. And don't let color alone carry meaning: screen readers don't announce it.

`RichText` renders its `content`, `{ blocks }`, on both platforms:

```jsonc
{ "blocks": [
  { "type": "heading", "level": 2, "content": [{ "text": "Welcome" }] },
  { "type": "paragraph", "content": [
    { "text": "Read the " },
    { "text": "docs", "marks": ["bold"], "link": { "do": "navigate", "to": "/docs" } }
  ] },
  { "type": "list", "ordered": true, "items": [[{ "type": "paragraph", "content": [{ "text": "First" }] }]] },
  { "type": "quote", "content": [{ "text": "..." }] },
  { "type": "divider" },
  { "type": "code", "language": "ts", "content": [{ "text": "const x = 1" }] }
] }
```

Blocks are `paragraph`, `heading` (`level` 1 to 6), `quote`, `code`, `list` (`ordered`, `items`: a list of block lists; lists nest three levels; an ordered list counts from `start`, default 1, for a list continued after a break), and `divider` (a rule between blocks, `<hr>` on the web). A paragraph, heading, or quote can take its own `align` (`start`, `center`, `end`) over the `RichText`'s. Inline runs have `text`, `marks` (`bold`, `italic`, `underline`, `strike`, `code`), an optional `link` (any Viewdat action, dispatched on the view when the link is activated), and their own `tone`, `highlight`, and `textStyle` (above). Headings use the `display`, `title`, `heading`, `subheading`, and `label` text styles by level.

`RichText`'s `textStyle` and font props set the body text (paragraphs, quotes, lists); headings keep their level's size, weight, and line height, and take the `RichText`'s `fontFamily`, `letterSpacing`, `tone`, and `align`. Code blocks keep the code style's family and stay aligned to the start. On the web, blocks are semantic elements, and a link that goes to a URL or path is a real `<a href>`.

## Images

`Image` shows a `media` value:

```jsonc
{ "src": "https://cdn.example.com/photo.jpg", "width": 2400, "height": 1600, "alt": "A lake at dawn",
  "focal": [0.62, 0.4], "placeholder": { "blurhash": "LKO2?U%2Tw=w]~RBVZRi};RPxuwH" },
  "sources": [{ "width": 640, "src": "...?w=640" }, { "width": 1280, "src": "...?w=1280" }] }
```

- The box keeps the aspect ratio of `width` x `height` (or `aspect`, width over height) before the image loads, so nothing shifts. `width` is `"fill"` (the default), `{ fixed: px }`, or `{ fraction }`; the height follows, in a row too, where an image isn't stretched to the height of the line but keeps the row's `align` (`start` for `stretch`).
- A `"fill"` image takes the free space. Beside text that fills a row that doesn't `wrap` (a long caption), none is left: give the text `"fill"` or a fraction too, the image a fraction, fixed width, or `minWidth`, or let the row `wrap`.
- The source is the smallest of `sources` (and `src`) at least as wide as the rendered width times the device pixel ratio.
- When `aspect` makes the box differ from the image, `cover` crops around `focal`. `fit: "contain"` shows the whole image.
- The placeholder is a `color` or a `blurhash`. A blurhash is decoded to a small blurred image (at most 32 px on its long side, scaled up by the platform) and shown until the image loads. Server-rendered output has its average color instead (stored in its first characters), which the decoded blur replaces once the page is hydrated. `placeholderImage(media)` from `@viewdat/std/client` gives custom components the same `data:` URI. An empty `alt` marks the image decorative.

## Video

`Video` plays a `video` value:

```jsonc
{ "sources": [{ "src": "https://cdn.example.com/tour.m3u8", "type": "application/x-mpegURL" }, { "src": "https://cdn.example.com/tour.mp4", "type": "video/mp4" }],
  "width": 1920, "height": 1080, "alt": "A walk through the shop",
  "poster": { "src": "https://cdn.example.com/tour.jpg", "width": 1920, "height": 1080, "alt": "" },
  "captions": [{ "src": "https://cdn.example.com/tour.en.vtt", "lang": "en", "label": "English", "default": true }] }
```

- The box keeps the video's aspect ratio (or `aspect`), like an `Image`, and takes `fit` (`contain` by default, `cover` to fill the box), `radius`, `opacity`, `width`, `maxWidth`, and `order`. The poster shows until it plays.
- `controls` (default `true`), `loop`, `muted`. `autoplay` plays it muted, which is what browsers and phones allow. Users who reduce motion don't get a video that plays by itself: for them `autoplay` is ignored and the controls show, so a background loop (`{ "autoplay": true, "loop": true, "controls": false }`) is still one they can start. If the device only says so once the video has started (when an app opens, or a server-rendered page hydrates), it stops and goes back to its poster.
- On the web, an autoplaying video plays before the page hydrates, and on a page that never does: server output has `muted`. Until then, CSS shows users who reduce motion its poster instead (a still they can't start on a page that never hydrates).
- `alt` is what the video shows, for screen readers; `""` marks it decorative.
- Events: `play` each time it starts playing, `end` when it ends, and `appear`.
- On the web it is `<video>` with every source (the browser takes the first it can play) and the `captions` as WebVTT tracks. Captions from another origin need CORS headers on the video and the captions, because the element then asks for them with `crossorigin`.
- On React Native it uses `expo-video` when the app has it (an optional peer, in Expo Go too): an HLS stream if there is one, else the first MP4 or QuickTime file. A native player shows the captions carried in the stream (HLS's); it has no separate caption files, so give HLS with subtitles where captions matter on a phone. Until it first plays, it shows the poster and a play button. Without `expo-video`, the poster opens the video with `openUrl`, through the app's URL allowlist.

## Embeds

`Embed` shows a page from another site, such as a map or a booking form, in a frame: `url`, a `title` for screen readers, and `aspect` (16:9 by default, unless it has a `height`), with `radius` and the size props.

A document can only embed what the app allows. The registry takes the list, and an `Embed` of any other page renders nothing and reports a `url_blocked` diagnostic:

```ts
createStdRegistry({ icons, embeds: ["https://www.google.com/maps/embed", "https://www.youtube-nocookie.com/embed"] });
```

An entry works like an entry of the client's `allowUrls`: a URL allows pages under its path (same scheme and host, and port if it has one), a scheme (`"https:"`) allows every page with it, and a function `(url) => boolean` decides for itself. Only `https:` and `http:` pages are ever embedded. The default is none.

- On the web it is an `<iframe>`, loaded lazily and sandboxed. The page runs scripts and submits forms in its own origin and opens popups, but it can't navigate the app. Allow only sites you trust with that, and never your app's own origin: a page from your own origin with scripts and its origin can lift its sandbox.
- On React Native it uses `react-native-webview` when the app has it (an optional peer, in Expo Go too). The page can move to other pages the list allows. A link anywhere else, or a new window, opens with `openUrl`, through the app's URL allowlist, as it would leave a frame on the web. Without `react-native-webview`, it is a link to the page.

## Regions

`Region` shows another view of the app's server, by `path`, inside the page. The page and the region are separate views, each loaded in its own request: the page can be cached for everyone while the region is per user or changes on its own schedule, such as stock levels on a product page or a cart badge.

```json
{ "type": "Region", "id": "stock", "props": { "path": "/products/42/stock", "minHeight": 48 } }
```

- **It is an ordinary view.** It has its own ETag and `varies`, its own `version` function, its own events (posted to its path), state, and channels. Its node ids are its own, so they can't collide with the page's.
- **It shows nothing until it loads,** and nothing on a view that fails to load or is [empty](https://jayson-clark.github.io/viewdat/guide/server#empty-views). Give it a `minHeight` so the page doesn't move when it arrives. It starts loading once the page has rendered.
- **It is not rendered on the server.** `renderDocumentToString` leaves it empty, and the page loads it once it hydrates, so a page that never hydrates doesn't show it. Put what a page needs before scripts run in the page itself.
- **It can't contain itself.** A region whose path is the page's, or any view it is inside, renders nothing, as does one more than four regions deep; both report a `nested_view_refused` diagnostic.

It takes the size props, and lays out its view in a column like a `Stack`'s.

## Inputs

`TextField`, `Select`, and `DateField` (`value`), `Checkbox` and `Switch` (`checked`) are bindable: bind them to state with `{ "$state": "key" }` and they write back as the user edits. Their `change` event fires after each edit, and `TextField` fires `submit` on Enter. Each takes `disabled` and an `error` message, which is shown under the field and announced by screen readers. A field bound to a literal rather than a state key is read-only. A `DateField`'s year typed on a keyboard passes through dates such as `0002-03-14` in browsers, each of them an edit: give an event sent on `change` a `debounce`, and check the range on the server.

`Select` is one of its `options` (`{ value, label, disabled? }`), bound by `value`: the chosen option's value, or `""` for none, which shows the `placeholder`. Once something is chosen there is no going back to none. On the web it is a real `<select>`; on React Native, a field that opens a dialog listing the options (no extra dependency).

`DateField` is a calendar date, bound by `value` as `YYYY-MM-DD` (`""` for none), between `min` and `max`. A date has no time or time zone, so it never shifts a day: read it as one. On the web it is `<input type="date">`. On React Native it uses `@react-native-community/datetimepicker` when the app has it (an optional peer, in Expo Go too): Android's date dialog, and on iOS a calendar in a dialog, where choosing a day is the answer. Without it, the date is typed as `YYYY-MM-DD`.

`Button` takes `label`, `tone`, `variant` (`solid`, `outline`, `text`), `icon`, `busy` (shows a spinner, which on the web fades instead of turning for users who reduce motion, and ignores presses), and `disabled`; its `press` event fires on click, tap, or keyboard. On the web, a button that goes to a URL or path is a real link. Every component takes the standard `a11yLabel`, `a11yHint`, `a11yRole`, and `a11yHidden` props.

## Server output

On the web, std renders on the server (`renderDocumentToString`) to markup that is right before the page hydrates. Where CSS can decide, it does, so a page that never hydrates (HTML a server returns as it is) shows the same:

- Layout, sizes, breakpoint maps, `order`, and `layers` are CSS, with media queries at the breakpoint widths.
- `Image` and `backgroundImage` give the browser a `srcset` to choose from (with `sizes="100vw"`, so a small image may load a larger source than it needs until the page hydrates).
- Links that go to a URL or path are real links: in `RichText` and `Text`, a `Button`, a pressable `Stack`.
- `Embed` frames its page, and `Video` autoplays muted, with a still for users who reduce motion.
- Theme fonts are `@font-face` rules in the markup.

What needs JavaScript: `Region`, actions that don't go to a URL (a server action, `setState`), inputs and their state, events (`appear`, `play`, `change`), the decoded blurhash (server output has its average color), and `$env` values other than the breakpoint, including the color scheme: a page gets the theme's values for the `initialEnv` it was rendered with (`colorScheme` is `light` unless the server says otherwise), and they follow the device only once it hydrates.
