"""Remote sections (spec/sections.md §8) in-process: a platform, hosts that show its views, and the
requests between them, for the test_remote_*.py files."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit

import pydantic
from helpers import req

from viewdat import App, Request, ViewdatError, _json, defer, node, ops, server
from viewdat.remote import RemoteKey, RemoteResponse, sign_batch

_LABEL = {"type": "object", "properties": {"label": {"type": "string"}}}


MENU_CATALOG: dict[str, Any] = {
    "name": "acme-menu",
    "version": 3,
    "minProtocol": "1.0",
    "components": {
        "MenuList": {"since": 1, "props": {"type": "object", "properties": {}}, "children": True},
        "MenuItem": {
            "since": 2,
            "props": _LABEL,
            "events": {"press": {"since": 2}},
            "children": False,
        },
    },
}


# shop@2 adopted acme-menu@3 (catalog-format §4).
SHOP_CATALOG: dict[str, Any] = {
    "name": "shop",
    "version": 5,
    "minProtocol": "1.0",
    "components": {
        "Page": {"since": 1, "props": {"type": "object", "properties": {}}, "children": True},
        "MenuList": {"since": 2, "props": {"type": "object", "properties": {}}, "children": True},
        "MenuItem": {
            "since": 2,
            "props": _LABEL,
            "events": {"press": {"since": 2}},
            "children": False,
        },
    },
    "parts": {"acme-menu": {"3": 2}},
}


SECRET = "remote-test-secret-0123456789abcdef0123456789"


KEY = RemoteKey("k1", SECRET)


AT: Any = {"base_url": "https://menu.acme.test", "part": "acme-menu"}


H = {"Viewdat-Protocol": "1.0", "Viewdat-Locale": "en", "Viewdat-Catalog": "shop@5"}


class AddArgs(pydantic.BaseModel):
    sku: str


class Note(pydantic.BaseModel):
    note: str | None = None


class BuyArgs(pydantic.BaseModel):
    cents: int


class Store(pydantic.BaseModel):
    store: str


# ── Two apps, connected ─────────────────────────────────────────────────────


def to_app(app: App, seen: list[dict[str, Any]] | None = None) -> Any:
    """A transport that sends requests to ``app`` in-process."""

    async def send(
        method: str, url: str, headers: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        if seen is not None:
            entry: dict[str, Any] = {"headers": {k.lower(): v for k, v in headers.items()}}
            if body:
                entry["body"] = _json.loads(body)
            seen.append(entry)
        u = urlsplit(url)
        res = await app.handle(
            Request(method, u.path, query_string=u.query, headers=headers, body=body)
        )
        return RemoteResponse(res.status, {k.lower(): v for k, v in res.headers}, res.body)

    return send


class Platform:
    def __init__(self, cache: str | None = None, empty: bool = False) -> None:
        self.app = App(MENU_CATALOG, mode="production", seal_keys=[("p1", SECRET)])
        self.seen: list[dict[str, Any]] = []
        self.transport = to_app(self.app, self.seen)
        menu = self.app.route("/menu/:store")

        @menu.view(varies=["locale", "catalog"], cache=cache)
        def view(ctx: Any, store: str) -> Any:
            if empty:
                return None
            return {
                "root": node(
                    "MenuList",
                    id="list",
                    children=[
                        node(
                            "MenuItem",
                            id="i1",
                            props={"label": {"$state": "label"}},
                            on={
                                "press": server(
                                    "menu.add", args={"sku": "tea"}, pending="adding", send=["note"]
                                )
                            },
                        ),
                        node(
                            "MenuItem",
                            id="i2",
                            on={"press": server("menu.buy", args={"cents": 300}, seal=True)},
                        ),
                    ],
                ),
                "state": {"label": f"Tea ({store})"},
                "channels": [f"menu:{store}"],
            }

        @menu.event("menu.add", state=Note)
        def add(ctx: Any, args: AddArgs) -> Any:
            return [
                ops.update("i1", props={"label": f"{args.sku} added {ctx.state.note or ''}"}),
                ops.set_state({"adding": False}),
            ]

        @menu.event("menu.buy", sealed=True)
        def buy(ctx: Any, args: BuyArgs) -> Any:
            if args.cents > 100:
                raise ViewdatError("menu.sold_out", "Sold out", status=409, ops=[ops.remove("i2")])
            return []


def host(p: Platform, cache: str = "max-age=300", **kw: Any) -> App:
    app = App(SHOP_CATALOG, mode="production", **kw)
    acme = app.remote(
        "acme",
        base_url="https://menu.acme.test",
        part="acme-menu",
        headers=lambda ctx: {"Authorization": "Bearer visitor-token"},
        publish_keys=[KEY],
        transport=p.transport,
    )

    @app.section("menu")
    async def menu(ctx: Any, params: Store) -> Any:
        return await acme.view(ctx, f"/menu/{params.store}")

    @app.route("/home").view(varies=["locale", "catalog"], cache=cache)
    def home(ctx: Any) -> Any:
        return {
            "root": node(
                "Page",
                id="page",
                children=[{"section": "menu", "params": {"store": "5"}, "id": "menu"}],
            )
        }

    return app


def host_with(p: Platform, mode: Any = "production") -> App:
    app = App(SHOP_CATALOG, mode=mode)
    acme = app.remote(
        "acme", base_url="https://menu.acme.test", part="acme-menu", transport=p.transport
    )

    # Declares that it varies on nothing of its own: what the platform's answer varies on is added.
    @app.section("menu", varies=[])
    async def menu(ctx: Any, params: Store) -> Any:
        return await acme.view(ctx, f"/menu/{params.store}")

    @app.route("/whole").view(varies=["catalog"])
    def whole(ctx: Any) -> Any:
        return {"root": {"section": "menu", "params": {"store": "5"}}}

    home = app.route("/home")

    @home.view(varies=["catalog"], cache="max-age=300")
    def view(ctx: Any) -> Any:
        ref = {
            "section": "menu",
            "params": {"store": "5"},
            "id": "menu",
            "fallback": node("Page", id="menu"),
        }
        return {"root": node("Page", id="page", children=[ref])}

    @home.event("reload")
    def reload(ctx: Any) -> Any:
        return [ops.replace("menu", {"section": "menu", "params": {"store": "5"}, "id": "menu"})]

    return app


async def forwarded(app: App) -> None:
    """Waits for the batches ``app.publish`` is forwarding in the background."""
    while posts := app._forwarder._last.values():
        await asyncio.wait(posts)


async def get(app: App, headers: Mapping[str, str] = H) -> tuple[Any, Any]:
    res = await app.handle(req("GET", "/home", headers))
    return res, _json.loads(res.body) if res.body else None


async def post(app: App, body: Any, headers: Mapping[str, str] | None = None) -> Any:
    return await app.handle(req("POST", "/home", {**H, **(headers or {})}, body))


async def deliver(app: App, batch: Any, signature: str | None = "") -> Any:
    """Posts a platform's batch to the publish endpoint of ``app``: signed with ``KEY``, or with
    another signature or none."""
    body = _json.dumps(batch)
    signature = sign_batch(body, KEY) if signature == "" else signature
    headers = {} if signature is None else {"Viewdat-Signature": signature}
    return await app.handle(req("POST", "/_viewdat/remote/acme/publish", headers, body))


# ── A platform that answers what a test says ────────────────────────────────


def answering(status: int, doc: Any = None, headers: Mapping[str, str] | None = None) -> Any:
    """A transport that answers every request with ``doc`` (as JSON), recording the requests."""
    seen: list[tuple[str, str, dict[str, str]]] = []

    async def send(
        method: str, url: str, h: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        seen.append((method, url, dict(h)))
        raw = b"" if doc is None else _json.dumps(doc)
        return RemoteResponse(status, dict(headers or {}), raw)

    send.seen = seen  # type: ignore[attr-defined]
    return send


def fallback_host(transport: Any, path: str = "/menu/5") -> App:
    app = App(SHOP_CATALOG, mode="production")
    acme = app.remote(
        "acme", base_url="https://menu.acme.test", part="acme-menu", transport=transport
    )

    @app.section("menu", varies=[])
    async def menu(ctx: Any) -> Any:
        return await acme.view(ctx, path)

    @app.route("/home").view(varies=["catalog"])
    def home(ctx: Any) -> Any:
        ref = {"section": "menu", "fallback": node("Page", id="fb")}
        return {"root": node("Page", id="page", children=[ref])}

    @app.event("page.go")
    def go(ctx: Any) -> Any:
        return []

    return app


def answered(status: int, body: Any, headers: Mapping[str, str] | None = None) -> Any:
    async def answer(*_: Any) -> RemoteResponse:
        raw = body if isinstance(body, bytes) else _json.dumps(body)
        return RemoteResponse(status, dict(headers or {}), raw)

    p = Platform()
    p.transport = answer
    return host_with(p)


# ── A host with many ways to show a view ────────────────────────────────────


def items(n: int) -> dict[str, Any]:
    return {"root": {"type": "MenuList", "children": [{"type": "MenuItem"}] * n}}


ANSWERS: dict[str, Any] = {
    "/list": {"root": {"type": "MenuList", "id": "list"}},
    "/big": items(7000),
    "/huge": items(10_000),
    "/nested": {
        "root": {"type": "Page", "id": "r", "children": [{"type": "MenuList", "id": "list"}]}
    },
    "/plain": {"root": {"type": "Page", "children": [{"type": "MenuList", "id": "list"}]}},
}


class At(pydantic.BaseModel):
    path: str


def part(name: str, path: str = "/list") -> dict[str, Any]:
    return {
        "section": name,
        "params": {"path": path},
        "fallback": node("Page", id=f"fb-{name}"),
    }


def host_of(children: list[Any], status: int = 200, body: Any = None) -> App:
    async def transport(_m: str, url: str, _h: Any, _b: Any) -> RemoteResponse:
        doc = ANSWERS[urlsplit(url).path] if body is None else body
        return RemoteResponse(status, {}, doc if isinstance(doc, bytes) else _json.dumps(doc))

    app = App(SHOP_CATALOG, mode="production")
    acme = app.remote(
        "acme",
        base_url="https://menu.acme.test",
        part="acme-menu",
        publish_keys=[KEY],
        transport=transport,
    )

    @app.section("menu")
    async def menu(ctx: Any, p: At) -> Any:
        return await acme.view(ctx, p.path)

    @app.section("other")
    async def other(ctx: Any, p: At) -> Any:
        return await acme.view(ctx, p.path)

    @app.section("twice")
    async def twice(ctx: Any, p: At) -> Any:
        await acme.view(ctx, p.path)
        return await acme.view(ctx, p.path)

    @app.section("fails")
    async def fails(ctx: Any, p: At) -> Any:
        await acme.view(ctx, p.path)
        raise ValueError("no")

    @app.section("wraps")
    async def wraps(ctx: Any, p: At) -> Any:
        return node("Page", id="w", children=[await ctx.section("menu", {"path": p.path})])

    home = app.route("/home")

    @home.view()
    def view(ctx: Any) -> Any:
        return {"root": node("Page", children=children)}

    async def direct(ctx: Any, name: str = "menu", path: str = "/list") -> Any:
        return await ctx.section(name, {"path": path})

    @home.event("again")
    async def again(ctx: Any) -> Any:
        pages = [node("Page", children=[await direct(ctx, n)]) for n in ("menu", "other")]
        return [
            *({"op": "replace", "id": "host", "node": p} for p in pages),
            {"op": "remove", "id": "host"},
            {"op": "insert", "parent": "page", "nodes": [await direct(ctx)]},
        ]

    @home.event("swapDefer")
    def swap_defer(ctx: Any) -> Any:
        d = defer("d", node("Page"), lambda: node("Page"))
        return [{"op": "replace", "id": "host", "node": d}]

    @home.event("swapChild")
    def swap_child(ctx: Any) -> Any:
        return [{"op": "replace", "id": "acme/list", "node": part("menu", "/plain")}]

    @home.event("swapChildDirectly")
    async def swap_child_directly(ctx: Any) -> Any:
        shown = await direct(ctx, "menu", "/plain")
        return [{"op": "replace", "id": "acme/list", "node": shown}]

    @app.route("/dropped").view()
    def dropped(ctx: Any) -> Any:
        async def later() -> Any:
            await asyncio.sleep(0.02)
            return part("other", "/nested")

        gone = defer("x1", node("Page"), lambda: part("menu", "/nested"))
        kept = defer("x2", node("Page"), later)
        return {"root": node("Page", children=[node("Nope", children=[gone]), kept])}

    @app.route("/unencodable").view()
    def unencodable(ctx: Any) -> Any:
        def shown() -> Any:
            return node("Nope", children=[part("menu", "/nested")])

        d = defer("u", node("Page"), shown, fallback=part("other", "/nested"))
        return {"root": node("Page", children=[d])}

    @home.event("directly")
    async def directly(ctx: Any) -> Any:
        return [
            {"op": "insert", "parent": "page", "nodes": [await direct(ctx)]},
            {"op": "insert", "parent": "page", "nodes": [await direct(ctx, "other")]},
            {"op": "setState", "values": {"a": 1}},
        ]

    @home.event("swapDirectly")
    async def swap_directly(ctx: Any) -> Any:
        return [{"op": "replace", "id": "host", "node": await direct(ctx)}]

    @home.event("swapNested")
    def swap_nested(ctx: Any) -> Any:
        return [{"op": "replace", "id": "acme/list", "node": part("menu", "/nested")}]

    @home.event("swapTwo")
    def swap_two(ctx: Any) -> Any:
        return [
            {"op": "replace", "id": i, "node": part(n)} for i, n in (("a", "menu"), ("b", "other"))
        ]

    @app.route("/direct").view()
    async def direct_view(ctx: Any) -> Any:
        return {"root": node("Page", children=[await direct(ctx), await direct(ctx, "other")])}

    @app.route("/deferred").view()
    def deferred(ctx: Any) -> Any:
        async def loaded() -> Any:
            return node("Page", children=[await acme.view(ctx, "/nested")])

        return {
            "root": node(
                "Page",
                children=[
                    defer("d1", part("menu", "/nested"), lambda: part("other", "/nested")),
                    defer("d2", node("Page"), lambda: part("menu", "/nested")),
                    defer("d3", node("Page"), loaded),
                ],
            )
        }

    @home.event("swap")
    def swap(ctx: Any) -> Any:
        return [{"op": "replace", "id": "host", "node": part("menu")}]

    @home.event("both")
    def both(ctx: Any) -> Any:
        return [{"op": "insert", "parent": "page", "nodes": [part("menu"), part("other")]}]

    return app
