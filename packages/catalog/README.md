# @viewdat/catalog

Define the components and actions a [Viewdat](https://github.com/jayson-clark/viewdat) app supports, with zod. Clients and servers both get their types from it.

```sh
npm install @viewdat/catalog zod
```

```ts
import { z } from "zod";
import { action, component, defineCatalog, token } from "@viewdat/catalog";

export const catalog = defineCatalog({
  name: "shop",
  version: 1,
  tokens: { tone: ["neutral", "danger"], space: ["sm", "md", "lg"] },
  components: {
    Text: component({ props: z.object({ text: z.string(), tone: token("tone").optional() }) }),
    TextField: component({ props: z.object({ value: z.string() }), bindable: ["value"], events: ["change"] }),
  },
  actions: { "toast.show": action({ params: z.object({ text: z.string() }) }) },
});
```

- `exportCatalog(catalog)` returns the [`catalog.json`](https://jayson-clark.github.io/viewdat/spec/catalog-format) that other languages read.
- `checkCatalog(json)` and `checkCatalogCompat(old, next)` find mistakes and breaking changes. The [`viewdat` CLI](https://www.npmjs.com/package/@viewdat/cli) wraps all three.
- `defineTheme(catalog, values)` type-checks a theme.
- `@viewdat/catalog/runtime` has what clients need, without zod: `catalogFromJson`, `defineTheme`, and the helpers for breakpoint maps (`isBreakpointMap`, `valueAtLevel`, `levelOf`, `levelsIn`). `@viewdat/catalog/internal` is for the other Viewdat packages, with no stability promise.

See the [catalogs guide](https://jayson-clark.github.io/viewdat/guide/catalogs).

MIT licensed.
