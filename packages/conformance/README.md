# @viewdat/conformance

The [Viewdat](https://github.com/jayson-clark/viewdat) conformance runner (not published): every fixture in `spec/conformance/fixtures` and the JSON Schemas in `spec/schema`, plus a runner for the client-core kinds (`apply`, `refresh`, `resolve`, `validate`, `dispatch`).

```ts
import { CLIENT_KINDS, fixtures, run } from "@viewdat/conformance";

for (const kind of CLIENT_KINDS)
  for (const f of fixtures(kind)) {
    const r = await run(f);
    if (!r.ok) throw new Error(`${f.name}: ${r.message}`);
  }
```

- `fixtures(kind, dir?)` loads one kind (array files yield one entry per fixture); `specDir()` is the repository's `spec/`.
- `conformanceCatalogs()` lists the shared catalogs in `spec/conformance/catalogs/`, and `conformanceCatalog(ref)` loads the one an `encode` or `http` fixture names (or returns its inline catalog).
- `run(f)` checks `@viewdat/client`. `refresh` fixtures run both through `refreshState` and through a real `View` refresh (`store.reload`), so the two paths can't diverge.
- Server-side kinds (`SERVER_KINDS`: serialize, expand, args, progressive, stream, encode, http, diff) are exported as data for SDKs in other languages to run in their own test frameworks. The format of each kind is described in `spec/conformance/README.md`.

MIT licensed.
