# @viewdat/cli

The `viewdat` command for [Viewdat](https://github.com/jayson-clark/viewdat): generate server builders from a catalog, check and compare catalogs, export `catalog.json`, and run the devtools.

```sh
npm install -D @viewdat/cli
```

```sh
viewdat gen catalog.json --out app/components.py                # typed builders (language from .py / .rs)
viewdat gen ./src/catalog.ts --lang rust --export shopCatalog   # to stdout; --lang python|rust
viewdat check ./src/catalog.ts                                  # one catalog on its own
viewdat compat old/catalog.json catalog.json                    # is the new version compatible?
viewdat export ./src/catalog.ts --out catalog.json              # TypeScript catalog → catalog.json
viewdat export ./src/catalog.ts --client --out catalog.client.json   # only what clients read, for their bundle
viewdat sections export --app ./src/app.ts > sections.json      # the app's sections manifest
viewdat devtools [--port 7357]                                  # the devtools web app
viewdat snapshot --base-url $API --catalog catalog.json --locale en /home   # snapshots to bundle (createClient({ seed }))
```

- `<catalog>` is a `catalog.json` or a module (`.ts`, `.js`) that exports a catalog. `--export <name>` picks the export (default `catalog`, then `default`, then the only export that is a catalog).
- `check` and `compat` exit 1 on a violation. Wrong usage exits 2. `viewdat --help` lists every flag.
- `gen --sdk <module>` sets the module or crate path the generated code imports the SDK from (default `viewdat`), for code that vendors the SDK under another path.
- `gen` writes deterministic builders for the Python and Rust server SDKs. The TypeScript SDK imports the catalog directly and needs no generation. Code blocks in descriptions reach the Rust doc comments labelled `text` unless they name another language, so `cargo test` never runs them.
- `devtools` also needs `@viewdat/devtools` installed. See the [devtools guide](https://jayson-clark.github.io/viewdat/guide/devtools).

Requires Node.js 22 or later. MIT licensed.
