"""The ASGI adapter: under FastAPI, plain Starlette, and on its own."""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
from asgi_driver import request
from conftest import SHOP_CATALOG, Lines
from fastapi import FastAPI
from helpers import doc, run
from shop_components import Button, Stack, Text
from starlette.applications import Starlette
from starlette.routing import Mount

from viewdat import App, Document, ops

H = {"Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15"}


class Client:
    """A sync wrapper over httpx's ASGI transport."""

    def __init__(self, asgi: Any) -> None:
        self.transport = httpx.ASGITransport(app=asgi)

    def request(self, method: str, url: str, **kw: Any) -> httpx.Response:
        async def go() -> httpx.Response:
            async with httpx.AsyncClient(transport=self.transport, base_url="http://test") as c:
                return await c.request(method, url, **kw)

        return asyncio.run(go())

    def get(self, url: str, **kw: Any) -> httpx.Response:
        return self.request("GET", url, **kw)

    def post(self, url: str, **kw: Any) -> httpx.Response:
        return self.request("POST", url, **kw)


def make_app() -> App:
    app = App(SHOP_CATALOG, logger=Lines())

    @app.route("/p/:slug").view
    def page(ctx, slug: str):
        return Document(
            root=Stack(id="root", children=[Text(id="t", text=f"{slug} {ctx.query.get('q')}")])
        )

    @app.route("/").view
    def home(ctx):
        return Document(root=Text(text="home"))

    @app.route("/p/:slug").event("p.go")
    def go(ctx, args: dict):
        return [ops.update("t", props={"text": f"{ctx.params['slug']} {args['n']}"})]

    return app


def test_mounted_in_fastapi() -> None:
    api = FastAPI()

    @api.get("/health")
    def health() -> dict[str, bool]:
        return {"ok": True}

    api.mount("/ui", make_app().asgi())
    c = Client(api)
    assert c.get("/health").json() == {"ok": True}
    r = c.get("/ui/p/a%2Fb?q=1", headers=H)
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/vnd.viewdat+json"
    assert r.json()["path"] == "/p/a%2Fb?q=1"
    assert r.json()["root"]["children"][0]["props"]["text"] == "a/b 1"
    assert c.get("/ui/", headers=H).json()["root"]["props"]["text"] == "home"
    ev = c.post("/ui/p/x", json={"event": "p.go", "args": {"n": 2}}, headers=H)
    assert ev.json() == {"ops": [{"op": "update", "id": "t", "props": {"text": "x 2"}}]}
    assert (
        c.post(
            "/ui/p/x",
            content=b"x" * (1024 * 1024 + 1),
            headers={**H, "Content-Type": "application/json"},
        ).status_code
        == 413
    )
    assert c.get("/ui/p/x", headers={"Viewdat-Protocol": "9.0"}).status_code == 426


def test_mounted_in_starlette() -> None:
    star = Starlette(routes=[Mount("/viewdat", app=make_app().asgi())])
    c = Client(star)
    r = c.get("/viewdat/p/z", headers={**H, "Accept-Encoding": "gzip"})
    assert r.json()["root"]["children"][0]["props"]["text"] == "z None"
    assert r.headers["viewdat-protocol"] == "1.0"


def test_served_directly_with_a_base_path() -> None:
    app = make_app()
    app.base_path = "/ui"
    c = Client(app.asgi())
    assert c.get("/ui/p/q", headers=H).json()["path"] == "/p/q"
    assert c.get("/elsewhere", headers=H).status_code == 404


# ── The mount point ─────────────────────────────────────────────────────────


def _scope(path: str, raw: bytes | None, root: str) -> dict[str, Any]:
    s: dict[str, Any] = {"path": path, "root_path": root}
    if raw is not None:
        s["raw_path"] = raw
    return s


def test_rel_strips_a_non_ascii_mount_whole_segments_only() -> None:
    from viewdat._asgi import _rel

    # root_path is decoded, path and raw_path are percent-encoded or decoded alike.
    assert _rel(_scope("/café/x", b"/caf%C3%A9/x", "/café")) == "/x"
    assert _rel(_scope("/café/x", None, "/café")) == "/x"
    assert _rel(_scope("/café", b"/caf%C3%A9", "/café")) == "/"
    assert _rel(_scope("/a/é/x", b"/a/%C3%A9/x", "/a/é")) == "/x"
    assert _rel(_scope("/app/x", b"/app/x", "/app/")) == "/x"
    assert _rel(_scope("/x%2Fy", b"/x%252Fy", "")) == "/x%252Fy"
    # No boundary, no mount.
    assert _rel(_scope("/application", b"/application", "/app")) == "/application"
    assert _rel(_scope("/application/x", None, "/app")) == "/application/x"


def test_a_sealed_event_under_a_non_ascii_mount() -> None:
    from viewdat import server

    app = App(
        SHOP_CATALOG,
        logger=Lines(),
        seal_keys=[("k1", "viewdat-test-secret-0123456789abcdef0123456789")],
    )

    @app.route("/cart").view
    def cart(ctx):
        return Document(
            path="/cart",
            root=Stack(
                id="root",
                children=[
                    Button(id="b", label="x", on_press=server("cart.rm", args={"n": 1}, seal=True))
                ],
            ),
        )

    @app.route("/cart").event("cart.rm", sealed=True)
    def rm(ctx, args: dict):
        return [ops.update("b", props={"label": "gone"})]

    c = Client(Starlette(routes=[Mount("/café", app=app.asgi())]))
    r = c.get("/café/cart", headers=H | {"Viewdat-Protocol": "1.0"})
    assert r.status_code == 200
    sealed = r.json()["root"]["children"][0]["on"]["press"]["sealed"]
    body = {"event": "cart.rm", "sealed": sealed}
    r = c.post("/café/cart", json=body, headers=H | {"Viewdat-Protocol": "1.0"})
    assert r.status_code == 200, r.text
    r = c.post("/café/other", json=body, headers=H | {"Viewdat-Protocol": "1.0"})
    assert r.status_code in (400, 404)
    r = c.post(
        "/café/cart",
        json={"event": "cart.rm", "args": {"n": 2}},
        headers=H | {"Viewdat-Protocol": "1.0"},
    )
    assert r.status_code == 400


# ── Messages ────────────────────────────────────────────────────────────────


def test_no_content_length_on_head_or_304_and_websocket_is_closed() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, mode="production", logger=Lines())
        app.route("/").view(lambda ctx: doc())
        asgi = app.asgi()
        ex = await request(asgi, "GET", "/")
        await ex.done()
        assert "content-length" in ex.headers
        etag = ex.headers["etag"]
        head = await request(asgi, "HEAD", "/")
        await head.done()
        assert head.status == 200 and "content-length" not in head.headers and not head.chunks
        nm = await request(asgi, "GET", "/", headers={"if-none-match": etag})
        await nm.done()
        assert nm.status == 304 and "content-length" not in nm.headers

        sent: list[Any] = []

        async def receive() -> Any:
            return {"type": "websocket.connect"}

        async def send(msg: Any) -> None:
            sent.append(msg)

        await asgi({"type": "websocket", "path": "/"}, receive, send)
        assert sent == [{"type": "websocket.close", "code": 1008}]

    run(main())


def test_mid_body_disconnect_never_reaches_the_handler() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, mode="production", logger=Lines())
        calls: list[Any] = []
        app.route("/").event("x.go")(lambda ctx: calls.append(1) or [])
        msgs = iter(
            [
                {"type": "http.request", "body": b'{"event":', "more_body": True},
                {"type": "http.disconnect"},
            ]
        )
        sent: list[Any] = []

        async def receive() -> Any:
            return next(msgs)

        async def send(msg: Any) -> None:
            sent.append(msg)

        scope = {
            "type": "http",
            "method": "POST",
            "path": "/",
            "query_string": b"",
            "headers": [(b"content-type", b"application/json"), (b"viewdat-protocol", b"1.0")],
        }
        await app.asgi()(scope, receive, send)
        assert sent[0]["status"] == 400 and not calls

    run(main())
