# viewdat (Python server SDK)

The Python server SDK for [Viewdat](https://github.com/jayson-clark/viewdat), a server-driven UI protocol. Your server describes views as JSON built from a typed component catalog, and native and web clients render them.

## Install

```sh
pip install "viewdat[serve]"     # or: uv add "viewdat[serve]"
```

Requires Python 3.12 or newer.

| Extra | Adds |
|---|---|
| `serve` | `app.serve()`, through uvicorn |
| `fastapi`, `starlette` | The framework to mount the app in |
| `brotli` | Brotli responses (gzip is always available) |
| `validate` | Full schema checks of props in development |
| `redis` | `RedisBackend`, to run several stream instances |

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

Generate typed Python builders from it, and again whenever it changes:

```sh
npm install @viewdat/catalog zod @viewdat/cli
npx viewdat gen catalog.ts --out components.py
```

Then write the server. An event handler returns the changes to make:

```python
# main.py
from pydantic import BaseModel
from viewdat import App, Document, ops, server
from components import CATALOG, Button, Stack, Text

app = App(catalog=CATALOG)
hello = app.route("/")


@hello.view
def hello_view(ctx):
    return Document(Stack(children=[
        Text(id="greeting", text="Hello, Viewdat"),
        Button(label="Wave", on_press=server("wave", args={"times": 2})),
    ]))


class WaveArgs(BaseModel):
    times: int


@hello.event("wave")
def wave(ctx, args: WaveArgs):
    return [ops.replace(Text(id="greeting", text="👋" * args.times))]


if __name__ == "__main__":
    app.serve()  # http://127.0.0.1:8787
```

```sh
python main.py
curl -H 'Viewdat-Protocol: 1.0' localhost:8787/
```

## Generated builders

Each component is a keyword-only function. Names are snake_case (`a11y_label=`, `on_press=`), and slots are passed as `slots={"empty": [...]}`. Any prop also accepts a reference such as `state("key")`. App actions get builders too: `toast_show(text="Saved")`.

`App(catalog=...)` takes the generated `CATALOG` or the path of a `catalog.json`.

## FastAPI and Starlette

```python
api = FastAPI(lifespan=app.lifespan)     # starts the Redis backend, and closes streams on shutdown
api.mount("/ui", app.asgi())

app.serve(asgi=api)                      # or run your own ASGI server
```

Pass `app.lifespan` yourself, because mounted apps don't get lifespan events. In your own lifespan, use `async with app.lifespan():`.

uvicorn waits for open streams before it runs the lifespan shutdown. `app.serve()` handles that by closing them when the signal arrives, then giving other responses 10 s (`shutdown_timeout`). If you run uvicorn yourself, call `app.drain_streams()` from the signal handler, or set `timeout_graceful_shutdown`. The lifespan shutdown then waits up to as long again (10 s without `app.serve()`) for published batches that are still being forwarded to other hosts, and logs how many it dropped.

Without ASGI, `await app.handle(Request(...))` serves one request.

## Handlers

- **Path parameters** arrive by name: `app.route("/p/:slug")` with `def page(ctx, slug: str)`. Annotated ones are converted, and a value that doesn't convert is a `404`.
- **Event args** are typed by the annotation of the second parameter: a pydantic model, or any type pydantic validates. For the view's state, pass `@route.event(name, state=Model)` and read `ctx.state`. Validation is strict, so `"3"` is not an `int`.
- **Type hints must resolve** when the function is registered. A `TypeError` names the one that doesn't.
- **Plain `def` functions run in a worker thread**, so blocking code (a synchronous database driver, `requests`) doesn't stall other requests. The switch costs a small handler up to a fifth more time, so write `async def` for functions that await or only compute, `auth` above all: it runs on every request. `App(sync_handlers="inline")` runs plain functions on the event loop too, for an app where none of them block. Requests and published sections have 40 threads each, so they don't wait for one another. A thread can't be stopped, so give blocking calls a timeout of their own.
- **Publishing from a sync handler** uses `app.publish_threadsafe(channel, ops)`, which returns a `concurrent.futures.Future`. Async handlers use `await app.publish(...)`.

## Redis

```python
from viewdat import App, StreamOptions
from viewdat.redis import RedisBackend

app = App(catalog=CATALOG, stream=StreamOptions(backend=RedisBackend("redis://localhost:6379")))
```

`RedisBackend` takes a URL or your own `client=`, plus `prefix` (default `viewdat`), `replay_batches` (1,000), and `replay_seconds` (120).

## Testing

`viewdat.testing.TestClient` is async. The [server guide](https://jayson-clark.github.io/viewdat/guide/server#testing) shows how to use it. Streams are context managers:

```python
async with await TestClient(app).stream(channels=["order/881"], user=user) as s:
    message = await s.next()
```

An optional pytest plugin adds a `viewdat` fixture, which is a `TestClient` for the app your own `viewdat_app` fixture returns. Turn it on with `pytest_plugins = ["viewdat.pytest_plugin"]` in the top-level `conftest.py`. Async tests need a plugin such as anyio (`@pytest.mark.anyio`).

## Documentation

- [Server guide](https://jayson-clark.github.io/viewdat/guide/server): events, live updates, progressive loading, themes, and every option.
- [Deployment](https://jayson-clark.github.io/viewdat/guide/deployment) and [security](https://jayson-clark.github.io/viewdat/guide/security).
- [Example server](https://github.com/jayson-clark/viewdat/tree/main/examples/server-python) with FastAPI.
- [Protocol](https://jayson-clark.github.io/viewdat/spec/protocol).

## License

MIT
