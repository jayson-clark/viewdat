# viewdat (Rust server SDK)

The Rust server SDK for [Viewdat](https://github.com/jayson-clark/viewdat), a server-driven UI protocol. Your server describes views as JSON built from a typed component catalog, and native and web clients render them.

## Install

```sh
cargo add viewdat --features axum
cargo add tokio --features macros,rt-multi-thread
cargo add serde --features derive
```

Requires Rust 1.88 or newer, and tokio.

| Feature | Default | Adds |
|---|---|---|
| `axum` | no | `serve()`, `into_service()`, and `into_router()`, for axum 0.8 |
| `compression` | yes | Gzip and brotli responses |
| `schema` | yes | `Args<A>`, `SectionParams<P>`, and `ctx.state_validated()`, which check input against a JSON Schema |
| `redis` | no | `RedisBackend`, to run several stream instances |
| `remote` | no | [Remote sections](https://jayson-clark.github.io/viewdat/guide/server#sections-from-another-server) |
| `render-worker` | no | `RenderWorker`, for [HTML pages](https://jayson-clark.github.io/viewdat/guide/client#server-rendering) |

Each thread that compresses keeps 1 to 2 MiB of reusable buffers. Turn `compression` off when a proxy compresses for you.

## Quick start

A catalog lists the components your clients can render. It is written in TypeScript, because the clients share it:

```ts
// catalog.ts
import { z } from "zod";
import { component, defineCatalog } from "@viewdat/catalog";

export const catalog = defineCatalog({
  name: "hello",
  version: 1,
  components: {
    Stack: component({ children: true }),
    Text: component({ props: z.object({ text: z.string() }) }),
    Button: component({ props: z.object({ label: z.string() }), events: ["press"] }),
  },
});
```

Generate typed Rust builders from it, and again whenever it changes:

```sh
npm install @viewdat/catalog zod @viewdat/cli
npx viewdat gen catalog.ts --out src/components.rs
```

Then write the server. An event handler returns the changes to make:

```rust
mod components;

use components::{Button, Stack, Text, catalog};
use serde::Deserialize;
use viewdat::{App, Ctx, Document, Op, Route, ops, server};

async fn hello(_ctx: Ctx) -> viewdat::Result<Document> {
    Ok(Document::new(
        Stack::new()
            .child(Text::new("Hello, Viewdat").id("greeting"))
            .child(Button::new("Wave").on_press(server("wave").arg("times", 2))),
    ))
}

#[derive(Deserialize)]
struct WaveArgs {
    times: usize,
}

async fn wave(_ctx: Ctx, args: WaveArgs) -> viewdat::Result<Vec<Op>> {
    Ok(ops![ops::replace(Text::new("👋".repeat(args.times)).id("greeting"))])
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    App::new(catalog())
        .view("/", Route::new(hello).event("wave", wave))
        .serve() // http://127.0.0.1:8787
        .await
}
```

```sh
cargo run
curl -H 'Viewdat-Protocol: 1.0' localhost:8787/
```

## Builders

- **Components** are structs. `new` takes the required props, and setters take the rest. Props accept a value, `state("key")`, or `literal(..)`. Tokens and enum props are enums (`Space::Md`).
- **Mixed lists** use `ops![..]` and `actions![..]`, which convert each item. `ops![..]` takes actions too: `ops![ops::remove("item-A"), navigate("/cart")]`.
- **Without generated code**, `node("Text").with_prop("text", "Hi")` builds the same node, and `Catalog::from_file("catalog.json")?` loads the catalog.
- **Names:** types you build and then read (`Document`, `Node`, `Error`) set with `with_*`. Types you only build (components, ops, actions, `App`) use bare setters. The op for moving a node is `ops::move_to`, because `move` is a keyword.

## Handlers

- **Views** are `async fn(Ctx)`, and return a `Document`. An `Option<Document>` of `None` is an empty view (`204`).
- **Events** are `async fn(Ctx)` or `async fn(Ctx, A)`, where `A: Deserialize` is the args. Read the view's state with `ctx.state::<S>()?`.
- **Ranges and patterns.** Serde checks types only. Take `Args<A>` to also check ranges, lengths, patterns, and formats:

  ```rust
  #[derive(Deserialize, JsonSchema)]     // viewdat::JsonSchema
  struct Item {
      #[schemars(regex(pattern = r"^[A-Z]+$"))] sku: String,
      #[schemars(range(min = 1))] qty: u32,
  }

  async fn add(ctx: Ctx, Args(item): Args<Item>) -> viewdat::Result<Vec<Op>> { /* .. */ }
  ```

  The derive needs `schemars` 1 in your own dependencies.
- **Errors.** Any `std::error::Error` converts with `?` into a `500`. Use `Error::new("cart.not_found").with_status(404)` to choose the code and status.
- **The user.** `ctx.user::<U>()?` returns what `.auth(..)` returned, and `ctx.identity()?` its id. The type implements `ViewdatUser`; `viewdat::impl_viewdat_user!(Account, id)` writes that for a struct with an id field. Strings, integers, and `serde_json::Value` claims already implement it.

## Serving

`.serve()` reads `HOST` and `PORT`, and `.serve_at(":3000")` takes an address. Both shut down on ctrl-c and `SIGTERM`, and give running requests 10 seconds (`App::shutdown_timeout`). They don't time out clients that send a request slowly, so on the internet put them behind a proxy or load balancer.

To mount the app in an axum router:

```rust
let app = App::new(catalog()).view("/", hello).build();
let router = axum::Router::new().nest_service("/ui", app.clone().into_service());
```

With your own server, call `app.drain_streams()` when the shutdown signal arrives. Open streams never end by themselves, so the server would wait for them forever.

For any other framework, `app.handle(request).await` takes an `http::Request<Bytes>`. The response body is a `Stream` of `Bytes`. Send it as it is produced, and drop it when the client disconnects.

## Logging

Messages go to stderr. Implement `Logger` to send them elsewhere, and pass it to `App::logger`:

```rust
struct Tracing;
impl viewdat::Logger for Tracing {
    fn warn(&self, m: &str) { tracing::warn!("{m}") }
    fn error(&self, m: &str) { tracing::error!("{m}") }
}
```

## Redis

```rust
let backend = RedisBackend::connect("redis://127.0.0.1:6379", "viewdat").await?;
let app = App::new(catalog()).stream(StreamOptions::new().backend(backend.clone()));
```

The second argument is the key prefix. `RedisBackend::builder(url, prefix)` also sets `.replay(window, batches)` (2 minutes, 1,000) and `.logger(..)`. On shutdown, call `backend.close().await` after `app.drain_streams()`.

## Documentation

- [Server guide](https://jayson-clark.github.io/viewdat/guide/server): events, live updates, progressive loading, themes, testing, and every option.
- [Deployment](https://jayson-clark.github.io/viewdat/guide/deployment) and [security](https://jayson-clark.github.io/viewdat/guide/security).
- [Example server](https://github.com/jayson-clark/viewdat/tree/main/examples/server-rust).
- [Protocol](https://jayson-clark.github.io/viewdat/spec/protocol).

## License

MIT
