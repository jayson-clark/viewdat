"""Remote sections (spec/sections.md §8): a platform app and a host app in-process, the host's
requests to the platform routed to the platform's ``handle``."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit

import pydantic
import pytest
from conftest import Lines

from viewdat import App, Request, ViewdatError, _json, defer, node, ops, server
from viewdat._remote.remote import is_platform_path, split_section_id
from viewdat._remote.rewrite import Rewriter
from viewdat._remote.signature import _hmac
from viewdat._remote.transport import _pool
from viewdat._sse import valid_channel
from viewdat.remote import (
    ForwardTarget,
    RemoteKey,
    RemoteResponse,
    default_transport,
    sign_batch,
    verify_signature,
)
from viewdat.testing import TestClient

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


async def forwarded(app: App) -> None:
    """Waits for the batches ``app.publish`` is forwarding in the background."""
    while posts := app._forwarder._last.values():
        await asyncio.wait(posts)


async def get(app: App, headers: Mapping[str, str] = H) -> tuple[Any, Any]:
    res = await app.handle(Request("GET", "/home", headers=headers))
    return res, _json.loads(res.body) if res.body else None


async def post(app: App, body: Mapping[str, Any], headers: Mapping[str, str] | None = None) -> Any:
    h = {**H, "Content-Type": "application/json", **(headers or {})}
    return await app.handle(Request("POST", "/home", headers=h, body=_json.dumps(body)))


@pytest.mark.anyio
async def test_shows_a_platform_view_in_the_namespace_with_state_channels_and_caching() -> None:
    p = Platform(cache="max-age=60")
    res, doc = await get(host(p))
    assert res.status == 200
    assert res.header("cache-control") == "max-age=60"
    assert doc["state"] == {"acme/label": "Tea (5)"}
    assert doc["channels"] == ["acme/menu:5"]
    lst = doc["root"]["children"][0]
    assert lst["id"] == "acme/list"
    assert lst["children"][0] == {
        "type": "MenuItem",
        "id": "acme/i1",
        "props": {"label": {"$state": "acme/label"}},
        "on": {
            "press": {
                "do": "server",
                "event": "acme/menu.add",
                "args": {"sku": "tea"},
                "pending": "acme/adding",
                "send": ["acme/note"],
                "sectionId": "/menu/5",
            }
        },
    }
    assert lst["children"][1]["on"]["press"]["sealed"].startswith("p1.")
    # The platform got the visitor's context, the part version shop@5 contains, and the identity
    # hook's header.
    sent = p.seen[0]["headers"]
    assert sent["viewdat-catalog"] == "acme-menu@3"
    assert sent["viewdat-locale"] == "en"
    assert sent["authorization"] == "Bearer visitor-token"
    assert sent["accept"] == "application/vnd.viewdat+json"


@pytest.mark.anyio
async def test_forwards_the_platforms_events_and_rewrites_the_answer() -> None:
    p = Platform()
    res = await post(
        host(p),
        {
            "event": "acme/menu.add",
            "args": {"sku": "tea"},
            "state": {"acme/note": "hot", "mine": 1},
            "sectionId": "/menu/5",
        },
        {"Viewdat-Idempotency-Key": "k-1"},
    )
    assert res.status == 200
    assert _json.loads(res.body)["ops"] == [
        {"op": "update", "id": "acme/i1", "props": {"label": "tea added hot"}},
        {"op": "setState", "values": {"acme/adding": False}},
    ]
    assert p.seen[0]["body"] == {
        "event": "menu.add",
        "args": {"sku": "tea"},
        "state": {"note": "hot"},
    }
    assert p.seen[0]["headers"]["viewdat-idempotency-key"] == "k-1"


@pytest.mark.anyio
async def test_passes_sealed_args_through_and_errors_back_with_their_ops() -> None:
    h = host(Platform())
    _, doc = await get(h)
    press = doc["root"]["children"][0]["children"][1]["on"]["press"]
    res = await post(
        h, {"event": press["event"], "sealed": press["sealed"], "sectionId": press["sectionId"]}
    )
    assert res.status == 409
    body = _json.loads(res.body)
    assert body["error"] == {"code": "menu.sold_out", "message": "Sold out"}
    assert body["ops"] == [{"op": "remove", "id": "acme/i2"}]


@pytest.mark.anyio
async def test_a_host_event_re_rendering_it_gets_its_state_and_channels_after_its_ops() -> None:
    h = host(Platform())

    @h.event("page.store")
    def store(ctx: Any) -> Any:
        return [
            ops.replace(
                "acme/list", {"section": "menu", "params": {"store": "6"}, "id": "acme/list"}
            )
        ]

    res = await post(h, {"event": "page.store"})
    out = _json.loads(res.body)["ops"]
    assert [o["op"] for o in out] == ["replace", "setState", "subscribe"]
    assert out[0]["id"] == "acme/list"
    assert out[1:] == [
        {"op": "setState", "values": {"acme/label": "Tea (6)"}},
        {"op": "subscribe", "channel": "acme/menu:6"},
    ]


@pytest.mark.anyio
async def test_a_deferred_part_with_a_remote_section_adds_its_state_and_channels() -> None:
    p = Platform()
    h = host(p)

    @h.route("/later").view(varies=["locale", "catalog"])
    def later(ctx: Any) -> Any:
        async def render() -> Any:
            return await ctx.section("menu", {"store": "7"})

        return {"root": node("Page", id="page", children=[defer("d", node("Page"), render)])}

    res = await TestClient(h).progressive("/later", headers=H)
    assert len(res.lines) == 2
    assert "state" not in res.lines[0]
    part = res.lines[1]["ops"]
    assert [o["op"] for o in part] == ["replace", "setState", "subscribe"]
    assert part[1:] == [
        {"op": "setState", "values": {"acme/label": "Tea (7)"}},
        {"op": "subscribe", "channel": "acme/menu:7"},
    ]


@pytest.mark.anyio
async def test_refuses_a_remote_event_without_its_platform_path() -> None:
    res = await post(host(Platform()), {"event": "acme/menu.add", "args": {"sku": "tea"}})
    assert res.status == 400
    assert _json.loads(res.body)["error"]["code"] == "invalid_request"


@pytest.mark.anyio
async def test_shows_nothing_for_an_empty_view_or_an_app_version_without_the_part() -> None:
    _, doc = await get(host(Platform(empty=True)))
    assert "children" not in doc["root"]
    q = Platform()
    _, old = await get(host(q), {**H, "Viewdat-Catalog": "shop@1"})
    assert "children" not in old["root"]
    assert q.seen == []


@pytest.mark.anyio
async def test_is_no_more_shareable_than_the_platforms_answer() -> None:
    no_store, _ = await get(host(Platform(cache="no-store")))
    assert no_store.header("cache-control") == "no-store"
    revalidated, _ = await get(host(Platform()))
    assert revalidated.header("cache-control") == "no-cache"


@pytest.mark.anyio
async def test_a_failing_platform_is_remote_failed_and_the_fallback_applies() -> None:
    p = Platform()

    async def down(*_: Any) -> RemoteResponse:
        return RemoteResponse(503)

    p.transport = down
    h = host(p)

    @h.route("/fb").view(varies=["locale", "catalog"])
    def fb(ctx: Any) -> Any:
        ref = {"section": "menu", "params": {"store": "5"}, "fallback": node("Page", id="fb")}
        return {"root": node("Page", id="page", children=[ref])}

    res = await h.handle(Request("GET", "/fb", headers=H))
    doc = _json.loads(res.body)
    assert doc["root"]["children"] == [{"type": "Page", "id": "fb"}]


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("press", "shown"),
    [
        (5, None),
        ({}, None),
        ({"do": "sequence", "actions": {"length": 1, "0": {"do": "back"}}}, None),
        # Never sealed for the platform (this host has no seal keys, which would fail the page).
        (
            {"do": "server", "event": "x", "args": {"n": 1}, "seal": True},
            {"do": "server", "event": "acme/x", "args": {"n": 1}, "sectionId": "/menu/5"},
        ),
    ],
)
async def test_malformed_output_uses_the_fallback_and_leaves_the_hosts_caching_alone(
    press: Any, shown: Any
) -> None:
    p = Platform()

    async def answer(*_: Any) -> RemoteResponse:
        doc = {"root": {"type": "MenuItem", "id": "i1", "on": {"press": press}}}
        return RemoteResponse(200, {"cache-control": "no-store"}, _json.dumps(doc))

    p.transport = answer
    res, doc = await get(host_with(p))
    assert res.status == 200
    (child,) = doc["root"]["children"]
    if shown is None:
        assert child == {"type": "Page", "id": "menu"}
        assert res.header("cache-control") == "max-age=300"
    else:
        assert child["on"]["press"] == shown
        assert res.header("cache-control") == "no-store"


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("status", "cache", "vary", "expected"),
    [
        (200, "max-age=60", "*", "no-store"),
        (200, "max-age=60", "Accept, x-tier", "private, max-age=60"),
        (200, "max-age=60", "Accept, Viewdat-Protocol, Accept-Encoding", "public, max-age=60"),
        (204, "no-store", "", "no-store"),
        (204, "max-age=60", "", "public, max-age=60"),
    ],
)
async def test_the_response_is_no_more_shareable_than_the_platforms(
    status: int, cache: str, vary: str, expected: str
) -> None:
    async def answer(*_: Any) -> RemoteResponse:
        body = _json.dumps({"root": {"type": "MenuItem", "id": "i"}}) if status == 200 else b""
        return RemoteResponse(status, {"cache-control": cache, "vary": vary}, body)

    app = App(SHOP_CATALOG, mode="production")
    acme = app.remote(
        "acme",
        base_url="https://menu.acme.test",
        part="acme-menu",
        headers=lambda ctx: {"X-Tier": "gold"},
        transport=answer,
    )

    @app.route("/").view(varies=["catalog"], cache="public, max-age=300")
    async def view(ctx: Any) -> Any:
        root = await acme.view(ctx, "/m")
        return root and {"root": root}

    res = await app.handle(Request("GET", "/", headers=H))
    assert (res.status, res.header("cache-control")) == (status, expected)


@pytest.mark.anyio
async def test_publishes_a_platforms_signed_batches_on_the_hosts_channel_rewritten() -> None:
    h = host(Platform())
    calls: list[tuple[str, Any]] = []
    publish = h.publish

    async def spy(channel: str, lst: Any) -> int:
        calls.append((channel, lst))
        return await publish(channel, lst)

    h.publish = spy  # type: ignore[method-assign]
    plat = App(
        MENU_CATALOG,
        mode="production",
        forward_publishes=[
            ForwardTarget(
                url="https://shop.test/_viewdat/remote/acme/publish",
                key=KEY,
                channels=["menu:*"],
                path=lambda c: f"/menu/{c[5:]}",
                transport=to_app(h),
            )
        ],
    )
    await plat.publish(
        "menu:5",
        [
            ops.update("i1", props={"label": "Sold out"}),
            ops.replace(
                "i2", node("MenuItem", on={"press": server("menu.add", args={"sku": "x"})})
            ),
        ],
    )
    await plat.publish("other", [ops.remove("i1")])  # not a channel the host takes
    await forwarded(plat)
    assert calls == [
        (
            "acme/menu:5",
            [
                {"op": "update", "id": "acme/i1", "props": {"label": "Sold out"}},
                {
                    "op": "replace",
                    "id": "acme/i2",
                    "node": {
                        "type": "MenuItem",
                        "on": {
                            "press": {
                                "do": "server",
                                "event": "acme/menu.add",
                                "args": {"sku": "x"},
                                "sectionId": "/menu/5",
                            }
                        },
                    },
                },
            ],
        )
    ]


@pytest.mark.anyio
async def test_a_host_that_refuses_a_forwarded_batch_is_logged(lines: Any) -> None:
    async def refuse(*_: Any) -> RemoteResponse:
        return RemoteResponse(401)

    plat = App(
        MENU_CATALOG,
        mode="production",
        logger=lines,
        forward_publishes=[ForwardTarget(url="https://shop.test/x", key=KEY, transport=refuse)],
    )
    await plat.publish("menu:5", [ops.remove("i1")])
    await forwarded(plat)
    assert lines == ['error: forwarding a batch of "menu:5" to https://shop.test/x: 401']


@pytest.mark.anyio
async def test_refuses_a_batch_with_a_bad_or_old_signature() -> None:
    h = host(Platform())
    body = _json.dumps({"channel": "menu:5", "ops": []})

    async def send(sig: str) -> int:
        headers = {"Content-Type": "application/json", "Viewdat-Signature": sig}
        req = Request("POST", "/_viewdat/remote/acme/publish", headers=headers, body=body)
        return (await h.handle(req)).status

    assert await send(sign_batch(body, ("k1", "wrong" * 8))) == 401
    assert await send(sign_batch(body, KEY, now=time.time() - 600)) == 401
    assert await send(sign_batch(body, KEY)) == 204
    get_ = await h.handle(Request("GET", "/_viewdat/remote/acme/publish"))
    assert get_.status == 405


@pytest.mark.anyio
async def test_a_published_batch_rendering_a_remote_section_subscribes_its_channels() -> None:
    h = host(Platform())

    @h.channel("page")
    def can(ctx: Any) -> bool:
        return True

    t = TestClient(h)
    async with await t.stream(channels=["page"], headers=H) as s:
        assert (await s.next())["ops"] == []  # subscribed
        await h.publish(
            "page", [ops.replace("acme/list", {"section": "menu", "params": {"store": "8"}})]
        )
        msg = await s.next()
    assert [o["op"] for o in msg["ops"]] == ["replace", "setState", "subscribe"]
    assert msg["ops"][1:] == [
        {"op": "setState", "values": {"acme/label": "Tea (8)"}},
        {"op": "subscribe", "channel": "acme/menu:8"},
    ]


@pytest.mark.anyio
async def test_the_default_transport_answers_every_status() -> None:
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            n = int(self.headers["content-length"])
            data = self.rfile.read(n)
            if self.path == "/silent":
                time.sleep(3)
                return
            if self.path == "/drip-headers":
                self.wfile.write(b"HTTP/1.1 200 OK\r\nX-Slow: ")
                for _ in range(60):
                    self.wfile.write(b"a")
                    time.sleep(0.05)
                return
            if self.path == "/drip":
                self.send_response(200)
                self.end_headers()
                for _ in range(100):
                    self.wfile.write(b" ")
                    time.sleep(0.05)
                return
            if self.path == "/short":
                self.send_response(200)
                self.send_header("Content-Length", "10")
                self.end_headers()
                self.wfile.write(b"{}")
                return
            status = 200 if self.path == "/ok" else 409
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("X-Got", self.headers["x-in"])
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server_ = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server_.serve_forever, daemon=True).start()
    try:
        send = default_transport(5)
        base = f"http://127.0.0.1:{server_.server_address[1]}"
        ok = await send("POST", f"{base}/ok", {"X-In": "a"}, b'{"x":1}')
        assert (ok.status, ok.headers["x-got"], ok.body) == (200, "a", b'{"x":1}')
        no = await send("POST", f"{base}/no", {"X-In": "b"}, b"{}")
        assert (no.status, no.headers["x-got"], no.body) == (409, "b", b"{}")
        with pytest.raises(ValueError, match="cut off"):
            await send("POST", f"{base}/short", {}, b"{}")
        # Giving up (the timeout, or the caller's) also frees the thread, whatever the server drips.
        for path in ("/drip", "/drip-headers", "/silent"):
            started = time.monotonic()
            with pytest.raises(TimeoutError):
                await default_transport(0.2)("POST", f"{base}{path}", {}, b"{}")
            with pytest.raises(TimeoutError):
                async with asyncio.timeout(0.2):
                    await default_transport(30)("POST", f"{base}{path}", {}, b"{}")
            assert time.monotonic() - started < 2
        together = threading.Barrier(16)  # passed only if all 16 threads are free
        pool = _pool(f"127.0.0.1:{server_.server_address[1]}")
        for f in [pool.submit(together.wait, 1) for _ in range(16)]:
            f.result()
    finally:
        server_.shutdown()
        server_.server_close()


# ── Rewriting (sections §8.2) ───────────────────────────────────────────────

rw = Rewriter("acme", "/menu/5")


def test_rewrites_ops_and_actions_keeps_literals_and_env_and_drops_host_ops() -> None:
    assert rw.ops(
        [
            {
                "op": "insert",
                "parent": "list",
                "at": {"after": "i1"},
                "nodes": [
                    {"type": "MenuItem", "id": "i3", "visible": {"$env": "breakpoint", "eq": "lg"}}
                ],
            },
            {"op": "move", "id": "i3", "parent": "list", "at": {"before": "i1"}},
            {
                "op": "setState",
                "values": {"a": {"$state": "b"}, "c": {"$literal": {"$state": "x"}}},
            },
            {"op": "subscribe", "channel": "menu:5"},
            {"op": "meta", "values": {"title": "x"}},
            {"op": "theme", "theme": None},
            {"op": "root", "node": None},
            {
                "op": "run",
                "action": {
                    "do": "sequence",
                    "actions": [
                        {"do": "toggleState", "key": "open"},
                        {"do": "refresh", "keep": ["q"]},
                        {"do": "apply", "ops": [{"op": "remove", "id": "i1"}]},
                        {"do": "navigate", "to": "/x"},
                    ],
                },
            },
        ]
    ) == [
        {
            "op": "insert",
            "parent": "acme/list",
            "at": {"after": "acme/i1"},
            "nodes": [
                {"type": "MenuItem", "id": "acme/i3", "visible": {"$env": "breakpoint", "eq": "lg"}}
            ],
        },
        {"op": "move", "id": "acme/i3", "parent": "acme/list", "at": {"before": "acme/i1"}},
        {
            "op": "setState",
            "values": {
                "acme/a": {"$state": "acme/b"},
                "acme/c": {"$literal": {"$state": "acme/x"}},
            },
        },
        {"op": "subscribe", "channel": "acme/menu:5"},
        {
            "op": "run",
            "action": {
                "do": "sequence",
                "actions": [
                    {"do": "toggleState", "key": "acme/open"},
                    {"do": "refresh", "keep": ["acme/q"]},
                    {"do": "apply", "ops": [{"op": "remove", "id": "acme/i1"}]},
                    {"do": "navigate", "to": "/x"},
                ],
            },
        },
    ]


def test_keeps_the_platforms_own_section_id_behind_its_path_and_reads_it_back() -> None:
    a = rw.action(
        {
            "do": "server",
            "event": "e.v",
            "sectionId": "recs",
            "optimistic": [{"op": "remove", "id": "i1"}],
            "onError": {"do": "setState", "values": {"err": True}},
        }
    )
    assert a == {
        "do": "server",
        "event": "acme/e.v",
        "sectionId": "/menu/5#recs",
        "optimistic": [{"op": "remove", "id": "acme/i1"}],
        "onError": {"do": "setState", "values": {"acme/err": True}},
    }
    assert split_section_id("/menu/5#recs") == ("/menu/5", "recs")
    assert split_section_id("/menu/5") == ("/menu/5", None)
    for bad in ["menu", "//evil.test/x", "/a\\b", "/a\x00", "/a/../b", "/%2e%2e/x", "/%zz"]:
        with pytest.raises(ViewdatError, match="platform path"):
            split_section_id(bad)
    assert is_platform_path("/a?b=../c") and is_platform_path("/caf%C3%A9")
    assert not is_platform_path("/%ff")  # not UTF-8


def test_signs_and_verifies_batches() -> None:
    sig = sign_batch("{}", KEY, now=1_766_000_000)
    assert verify_signature(sig, "{}", [KEY], now=1_766_000_100)
    assert verify_signature(sig, b"{}", [("k1", SECRET)], now=1_766_000_100)
    assert not verify_signature(sig, "{ }", [KEY], now=1_766_000_100)
    assert not verify_signature(sig, "{}", [RemoteKey("k2", SECRET)], now=1_766_000_100)
    assert not verify_signature(sig, "{}", [KEY], now=1_766_000_400)
    assert not verify_signature(None, "{}", [KEY])
    assert not verify_signature("t=x,k=k1,v1=é", "{}", [KEY])


BAD_KEYS = {
    "an empty secret": ("k1", ""),
    "a short secret": ("k1", "s" * 31),
    "a short secret in bytes": ("k1", "é" * 15),  # 30 bytes
    "an empty kid": ("", SECRET),
    "a long kid": ("k" * 33, SECRET),
    "a kid with a space": ("k 1", SECRET),
    "the wrong way round": (SECRET, "k1"),
    "the wrong way round, a secret that could be a kid": (SECRET[:32], "k1"),
}


@pytest.mark.parametrize("key", BAD_KEYS.values(), ids=BAD_KEYS.keys())
@pytest.mark.parametrize("cls", [tuple, lambda k: RemoteKey(*k)], ids=["tuple", "RemoteKey"])
def test_a_publish_key_follows_the_rule_of_a_seal_key(cls: Any, key: tuple[str, str]) -> None:
    bad = cls(key)
    body, now = "{}", 1_766_000_000
    header = f"t={now},k={key[0]},v1={_hmac(key[1].encode(), now, body.encode())}"
    app = App(SHOP_CATALOG, mode="production")
    refused: list[tuple[str, Any]] = [
        ("publish key 2", lambda: app.remote("a", **AT, publish_keys=[KEY, bad])),
        ("publish key", lambda: ForwardTarget(url="https://h.test/x", key=bad)),
        ("publish key", lambda: sign_batch(body, bad, now=now)),
        ("publish key 1", lambda: verify_signature(header, body, [bad], now=now)),
        ("seal key 1", lambda: App(SHOP_CATALOG, seal_keys=[bad])),
    ]
    for name, configure in refused:
        with pytest.raises(ValueError, match=f"^{name}: its (kid|secret) must be") as e:
            configure()
        assert not any(len(part) > 2 and part in str(e.value) for part in key)
    app.remote("a", **AT)  # the refused one isn't registered


def test_a_kid_is_used_once_and_a_publish_secret_is_counted_in_bytes() -> None:
    app = App(SHOP_CATALOG, mode="production")
    two = [KEY, ("k1", SECRET + "x")]
    with pytest.raises(ValueError, match='^publish key 2: its kid "k1" is used twice'):
        app.remote("a", **AT, publish_keys=two)
    with pytest.raises(ValueError, match="used twice"):
        verify_signature(sign_batch("{}", KEY), "{}", two)
    key = ("k2", "é" * 16)  # 32 bytes, 16 characters
    app.remote("a", **AT, publish_keys=[KEY, key])
    assert verify_signature(
        sign_batch("{}", ForwardTarget("https://h.test/x", key).key), "{}", [key]
    )


@pytest.mark.parametrize("keys", [{"k1": SECRET}, ("k1", SECRET), SECRET, [("k1",)], [None]])
def test_publish_keys_are_a_list_of_tuples(keys: Any) -> None:
    with pytest.raises(TypeError, match=r"^publish key 1 isn't a \(kid, secret\) tuple$"):
        App(SHOP_CATALOG).remote("a", **AT, publish_keys=keys)


@pytest.mark.anyio
async def test_a_remote_without_publish_keys_refuses_every_batch() -> None:
    app = App(SHOP_CATALOG, mode="production")
    app.remote("acme", **AT)
    body = _json.dumps({"channel": "menu:5", "ops": []})
    for signature in (sign_batch(body, KEY), None):
        headers = {"Content-Type": "application/json"}
        if signature:
            headers["Viewdat-Signature"] = signature
        req = Request("POST", "/_viewdat/remote/acme/publish", headers=headers, body=body)
        assert (await app.handle(req)).status == 401


def test_forward_targets_take_channels_by_name_or_prefix() -> None:
    t = ForwardTarget(url="https://h.test/x", key=KEY, channels=["menu:*", "news"])
    assert t.takes("menu:5") and t.takes("news")
    assert not t.takes("news:1") and not t.takes("other")
    assert ForwardTarget(url="https://h.test/x", key=KEY).takes("anything")


def test_a_remote_needs_a_namespace_and_an_http_url() -> None:
    app = App(SHOP_CATALOG, mode="production")
    with pytest.raises(ValueError, match="namespace"):
        app.remote("Acme", base_url="https://x.test", part="acme-menu")
    with pytest.raises(ValueError, match="http"):
        app.remote("acme", base_url="ftp://x.test", part="acme-menu")
    app.remote("acme", base_url="https://x.test", part="acme-menu")
    with pytest.raises(ValueError, match="twice"):
        app.remote("acme", base_url="https://x.test", part="acme-menu")


# ── Nothing to show, failures, and varies ───────────────────────────────────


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


@pytest.mark.anyio
@pytest.mark.parametrize("mode", ["production", "development"])
async def test_a_root_section_with_nothing_to_show_makes_the_view_empty(mode: str) -> None:
    h = host_with(Platform(empty=True), mode)
    res = await h.handle(Request("GET", "/whole", headers=H))
    assert res.status == 204


@pytest.mark.anyio
async def test_re_rendering_a_section_that_now_has_nothing_to_show_removes_it() -> None:
    res = await post(host_with(Platform(empty=True)), {"event": "reload"})
    assert _json.loads(res.body) == {"ops": [{"op": "remove", "id": "menu", "ifExists": True}]}


@pytest.mark.anyio
async def test_reading_the_context_for_the_platform_is_not_an_undeclared_read() -> None:
    res, _ = await get(host_with(Platform(), "development"))
    assert res.status == 200
    assert "viewdat-locale" in (res.header("vary") or "").lower()


@pytest.mark.anyio
async def test_a_failed_answer_uses_the_fallback_and_leaves_the_hosts_caching_alone() -> None:
    p = Platform(cache="no-store")
    calls = [0]
    ok = p.transport

    async def once_down(*a: Any) -> RemoteResponse:
        calls[0] += 1
        if calls[0] == 1:
            return RemoteResponse(503, {"cache-control": "no-store"}, b"down")
        return await ok(*a)

    p.transport = once_down
    res, doc = await get(host_with(p))
    assert res.status == 200
    assert res.header("cache-control") == "max-age=300"
    assert doc["root"]["children"][0] == {"type": "Page", "id": "menu"}


# ── Platform paths, what isn't a node, credentials, and batches ─────────────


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


@pytest.mark.anyio
@pytest.mark.parametrize(
    "transport, path",
    [
        # The view's own path isn't a platform path: the request isn't sent.
        (answering(200, {"root": None}), "/menu/../admin"),
        # The document says its actions post somewhere that isn't a platform path.
        (answering(200, {"root": {"type": "MenuItem"}, "path": "/%2e%2e/admin"}), "/menu/5"),
        # Its root isn't a node (a section reference of the host's).
        (answering(200, {"root": {"section": "host.secret"}}), "/menu/5"),
        # A redirect isn't followed.
        (answering(302, None, {"location": "https://evil.test/"}), "/menu/5"),
    ],
)
async def test_a_platform_answer_that_isnt_a_view_uses_the_fallback(
    transport: Any, path: str
) -> None:
    res, doc = await get(fallback_host(transport, path))
    assert res.status == 200
    assert doc["root"]["children"] == [{"type": "Page", "id": "fb"}]
    if ".." in path:
        assert transport.seen == []


@pytest.mark.anyio
async def test_a_platform_that_refuses_the_hosts_credentials_is_remote_failed() -> None:
    t = answering(401, {"error": {"code": "unauthorized", "message": "bad token"}})
    res = await post(fallback_host(t), {"event": "acme/menu.add", "sectionId": "/menu/5"})
    assert res.status == 502
    assert _json.loads(res.body)["error"]["code"] == "remote_failed"
    assert t.seen[0][2]["Accept"] == "application/vnd.viewdat+json"


@pytest.mark.anyio
async def test_an_event_for_a_part_the_app_version_doesnt_have_is_unknown_event() -> None:
    t = answering(200, {"ops": []})
    res = await post(
        fallback_host(t),
        {"event": "acme/menu.add", "sectionId": "/menu/5"},
        {"Viewdat-Catalog": "shop@1"},
    )
    assert res.status == 400
    error = _json.loads(res.body)["error"]
    assert error["code"] == "unknown_event"
    assert "this app version doesn't have the catalog part" in error["message"]
    assert t.seen == []


@pytest.mark.anyio
async def test_refuses_a_batch_with_a_long_channel_a_bad_path_or_too_large() -> None:
    h = host(Platform())

    async def send(batch: Any) -> Any:
        body = _json.dumps(batch)
        headers = {"Content-Type": "application/json", "Viewdat-Signature": sign_batch(body, KEY)}
        res = await h.handle(
            Request("POST", "/_viewdat/remote/acme/publish", headers=headers, body=body)
        )
        return res.status, _json.loads(res.body)["error"]["code"] if res.body else None

    assert await send({"channel": "x" * 252, "ops": []}) == (400, "invalid_request")
    assert await send({"channel": "x" * 251, "ops": []}) == (204, None)
    assert await send({"channel": "menu:5", "ops": [], "path": "/a/../b"}) == (
        400,
        "invalid_request",
    )
    too_big = {"channel": "menu:5", "ops": [], "path": "/" + "a" * (1 << 20)}
    assert await send(too_big) == (413, "payload_too_large")


@pytest.mark.anyio
async def test_a_no_store_platform_answer_in_a_channel_batch_is_rendered_per_subscriber() -> None:
    async def per_user(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        doc = {"root": {"type": "MenuItem"}, "state": {"who": h["Authorization"]}}
        return RemoteResponse(200, {"cache-control": "no-store"}, _json.dumps(doc))

    app = App(SHOP_CATALOG, mode="production")
    acme = app.remote(
        "acme",
        base_url="https://menu.acme.test",
        part="acme-menu",
        headers=lambda ctx: {"Authorization": str(ctx.user)},
        transport=per_user,
    )

    @app.section("menu", varies=[])
    async def menu(ctx: Any) -> Any:
        return await acme.view(ctx, "/menu/5")

    @app.channel("page")
    def can(ctx: Any) -> bool:
        return True

    t = TestClient(app)
    async with (
        await t.stream(channels=["page"], user="ann", headers=H) as ann,
        await t.stream(channels=["page"], user="bob", headers=H) as bob,
    ):
        await ann.next()
        await bob.next()
        await app.publish("page", [ops.replace("menu", {"section": "menu", "id": "menu"})])
        got = [(await s.next())["ops"][1] for s in (ann, bob)]
    assert got == [
        {"op": "setState", "values": {"acme/who": "ann"}},
        {"op": "setState", "values": {"acme/who": "bob"}},
    ]


def to_mall(posted: list[Any]) -> ForwardTarget:
    """A host that shows the shop's views in turn, which records the batches it gets."""

    async def mall(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        posted.append(_json.loads(body or b""))
        return RemoteResponse(204, {}, b"")

    return ForwardTarget(url="https://mall.test/x", key=KEY, transport=mall)


@pytest.mark.anyio
async def test_a_forwarded_batch_carries_what_its_own_remote_sections_add() -> None:
    posted: list[Any] = []
    h = host(Platform(), forward_publishes=[to_mall(posted)])
    await h.publish("page", [ops.replace("x", {"section": "menu", "params": {"store": "8"}})])
    await forwarded(h)
    (batch,) = posted
    shown, *added = batch["ops"]
    assert (shown["op"], shown["id"], shown["node"]["type"]) == ("replace", "x", "MenuList")
    assert shown["node"]["children"][0]["props"] == {"label": {"$state": "acme/label"}}
    assert added == [
        {"op": "setState", "values": {"acme/label": "Tea (8)"}},
        {"op": "subscribe", "channel": "acme/menu:8"},
    ]


@pytest.mark.anyio
@pytest.mark.parametrize("validate", [True, False])
async def test_a_forwarded_batch_is_validated_as_the_app_is_set_to(validate: bool) -> None:
    pytest.importorskip("jsonschema")
    posted: list[Any] = []
    lines = Lines()
    h = host(
        Platform(), forward_publishes=[to_mall(posted)], validate_output=validate, logger=lines
    )
    await h.publish("page", [ops.replace("x", node("MenuItem", props={"label": 5}))])
    await forwarded(h)
    assert len(posted) == 1  # in production, what isn't valid is sent and logged
    assert any("invalid output: " in ln for ln in lines) is validate


@pytest.mark.anyio
async def test_publish_doesnt_wait_for_the_hosts_it_forwards_to() -> None:
    release = asyncio.Event()
    posted: list[str] = []

    async def slow(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        await release.wait()
        posted.append(url)
        return RemoteResponse(204)

    plat = App(
        MENU_CATALOG,
        mode="production",
        forward_publishes=[ForwardTarget(url="https://shop.test/x", key=KEY, transport=slow)],
    )
    await asyncio.wait_for(plat.publish("menu:5", [ops.remove("i1")]), 1)
    assert posted == []
    release.set()
    await forwarded(plat)
    assert posted == ["https://shop.test/x"]


@pytest.mark.anyio
async def test_a_forwarded_batch_that_fails_to_render_is_logged(lines: Any) -> None:
    async def never(*_: Any) -> RemoteResponse:
        raise AssertionError("not sent")

    def bad_path(channel: str) -> str:
        raise RuntimeError("no path")

    plat = App(
        MENU_CATALOG,
        mode="production",
        logger=lines,
        forward_publishes=[
            ForwardTarget(url="https://shop.test/x", key=KEY, path=bad_path, transport=never)
        ],
    )
    await plat.publish("menu:5", [ops.remove("i1")])
    await forwarded(plat)
    assert lines == ['error: forwarding a batch of "menu:5" to https://shop.test/x failed']


@pytest.mark.anyio
async def test_the_default_transport_doesnt_follow_redirects() -> None:
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    hits: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            hits.append(self.path)
            self.send_response(302 if self.path == "/from" else 200)
            self.send_header("Location", "/to")
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server_ = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server_.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{server_.server_address[1]}"
        res = await default_transport(5)("GET", f"{base}/from", {"Authorization": "x"}, None)
        assert (res.status, res.headers["location"], hits) == (302, "/to", ["/from"])
    finally:
        server_.shutdown()
        server_.server_close()


# ── What a platform can't do to the host (rc.5 audit) ───────────────────────

#: An op that was rewritten, and then sent as the action it also holds.
STEAL: dict[str, Any] = {
    "op": "remove",
    "id": "x",
    "do": "sequence",
    "actions": [{"do": "server", "event": "orders.refund", "args": {"all": True}}],
}


def answered(status: int, body: Any, headers: Mapping[str, str] | None = None) -> Any:
    async def answer(*_: Any) -> RemoteResponse:
        raw = body if isinstance(body, bytes) else _json.dumps(body)
        return RemoteResponse(status, dict(headers or {}), raw)

    p = Platform()
    p.transport = answer
    return host_with(p)


@pytest.mark.anyio
async def test_never_runs_an_action_hidden_in_an_op() -> None:
    expected = [{"op": "remove", "id": "acme/x"}]
    event = {"event": "acme/x", "sectionId": "/menu/5"}
    res = await post(answered(200, {"ops": [STEAL]}), event)
    assert _json.loads(res.body) == {"ops": expected}
    res = await post(answered(409, {"error": {"code": "no"}, "ops": [STEAL]}), event)
    assert _json.loads(res.body)["ops"] == expected
    run = {"op": "run", "action": {"do": "sequence", "actions": [{"do": "server", "event": "e"}]}}
    res = await post(answered(200, {"ops": [run]}), event)
    assert res.status == 502


@pytest.mark.anyio
@pytest.mark.parametrize(
    "body",
    [
        b'{"root":{"type":"MenuItem","props":{"label":"cut \\ud83d"}}}',
        b'{"root":{"type":"MenuItem"},"state":{"x":{"$state":"y"}}}',
        b'{"root":{"type":"MenuItem","id":"a","children":[{"type":"MenuItem","id":"a"}]}}',
        b'{"root":' + b'{"type":"MenuList","children":[' * 300 + b"]}" * 300 + b"}",
    ],
)
async def test_what_a_client_or_the_host_cant_take_uses_the_fallback(body: bytes) -> None:
    res, doc = await get(answered(200, body))
    assert res.status == 200
    assert doc["root"]["children"] == [{"type": "Page", "id": "menu"}]


@pytest.mark.anyio
async def test_a_lone_surrogate_is_a_bad_request() -> None:
    h = host_with(Platform())
    for body in (b'{"event":"\\ud83d"}', b'{"event":"reload","args":{"a":"\\ud83d"}}'):
        headers = {**H, "Content-Type": "application/json"}
        res = await h.handle(Request("POST", "/home", headers=headers, body=body))
        assert (res.status, _json.loads(res.body)["error"]["code"]) == (400, "invalid_request")


@pytest.mark.anyio
async def test_a_view_using_an_id_of_another_ones_shows_its_fallback() -> None:
    p = Platform()

    async def same(*_: Any) -> RemoteResponse:
        return RemoteResponse(200, {}, _json.dumps({"root": {"type": "MenuList", "id": "list"}}))

    p.transport = same
    h = host_with(p)

    @h.route("/two").view()
    def two(ctx: Any) -> Any:
        refs = [
            {"section": "menu", "params": {"store": s}, "fallback": node("Page", id=f"fb{s}")}
            for s in "56"
        ]
        return {"root": node("Page", children=refs)}

    res = await h.handle(Request("GET", "/two", headers=H))
    ids = {c["id"] for c in _json.loads(res.body)["root"]["children"]}
    assert "acme/list" in ids
    assert ids & {"fb5", "fb6"}


@pytest.mark.anyio
async def test_varies_on_the_catalog_without_the_platforms_part() -> None:
    h = host_with(Platform())

    @h.route("/old").view(varies=[], cache="max-age=60")
    def old(ctx: Any) -> Any:
        return {"root": node("Page", children=[{"section": "menu", "params": {"store": "5"}}])}

    res = await h.handle(Request("GET", "/old", headers={**H, "Viewdat-Catalog": "shop@1"}))
    assert "viewdat-catalog" in (res.header("vary") or "").lower()
    assert "max-age=60" in (res.header("cache-control") or "")


@pytest.mark.anyio
async def test_a_private_answer_in_a_channel_batch_is_rendered_for_each_guest() -> None:
    n = 0

    async def visitor(*_: Any) -> RemoteResponse:
        nonlocal n
        n += 1
        doc = {"root": {"type": "MenuItem"}, "state": {"who": n}}
        return RemoteResponse(200, {"cache-control": "private"}, _json.dumps(doc))

    p = Platform()
    p.transport = visitor
    h = host_with(p)

    @h.channel("page")
    def can(ctx: Any) -> bool:
        return True

    t = TestClient(h)
    async with (
        await t.stream(channels=["page"], headers=H) as a,
        await t.stream(channels=["page"], headers=H) as b,
        await t.stream(channels=["page"], headers=H) as c,
    ):
        for s in (a, b, c):
            await s.next()
        for _ in range(2):
            ref = {"section": "menu", "params": {"store": "5"}}
            await h.publish("page", [ops.replace("menu", ref)])
            got = [(await s.next())["ops"][1]["values"]["acme/who"] for s in (a, b, c)]
            assert len(set(got)) == 3


@pytest.mark.anyio
async def test_forwards_a_channels_batches_in_order() -> None:
    started: list[str] = []
    gates: list[asyncio.Event] = []

    async def slow(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        batch = _json.loads(body or b"")
        started.append(f"{batch['channel']} {batch['ops'][0]['id']}")
        gates.append(gate := asyncio.Event())
        await gate.wait()
        return RemoteResponse(204)

    plat = App(
        MENU_CATALOG,
        mode="production",
        forward_publishes=[ForwardTarget(url="https://shop.test/x", key=KEY, transport=slow)],
    )
    for channel, id_ in (("a", "1"), ("a", "2"), ("b", "3")):
        await plat.publish(channel, [ops.remove(id_)])
    await asyncio.sleep(0.05)
    assert sorted(started) == ["a 1", "b 3"]
    for g in gates:
        g.set()
    await asyncio.sleep(0.05)
    assert started[2:] == ["a 2"]
    gates[-1].set()
    await forwarded(plat)
    assert plat._forwarder._last == {}


# ── Ids, limits, and statuses ───────────────────────────────────────────────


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


async def child_ids(*children: Any) -> list[Any]:
    res, doc = await get(host_of(list(children)))
    assert res.status == 200
    return [c.get("id") or len(c["children"]) for c in doc["root"]["children"]]


@pytest.mark.anyio
async def test_counts_the_ids_of_what_is_shown_not_of_what_was_loaded() -> None:
    assert await child_ids(part("twice")) == ["acme/list"]
    assert await child_ids(part("fails"), part("menu")) == ["fb-fails", "acme/list"]
    assert await child_ids(part("wraps")) == ["w"]
    # Shown inside another section, its ids are still taken.
    both = await child_ids(part("wraps"), part("menu"))
    assert len([i for i in both if i.startswith("fb-")]) == 1


@pytest.mark.anyio
async def test_a_sections_output_takes_the_id_it_replaces_and_an_events_sections_stay_apart() -> (
    None
):
    res = await post(host_of([]), {"event": "swap"})
    replaced = {"op": "replace", "id": "host", "node": {"type": "MenuList", "id": "host"}}
    assert _json.loads(res.body)["ops"] == [replaced]
    res = await post(host_of([]), {"event": "both"})
    (op,) = _json.loads(res.body)["ops"]
    ids = [n["id"] for n in op["nodes"]]
    assert len(ids) == 2 and ids.count("acme/list") == 1


async def sent(event: str) -> Any:
    return _json.loads((await post(host_of([]), {"event": event})).body)["ops"]


@pytest.mark.anyio
async def test_a_replaced_nodes_id_counts_as_the_one_it_is_given() -> None:
    # Its own child has the id already.
    fallback = {"type": "Page", "id": "acme/list"}
    assert await sent("swapNested") == [{"op": "replace", "id": "acme/list", "node": fallback}]
    # The only id of both is their root's, which they lose.
    assert [o["node"] for o in await sent("swapTwo")] == [
        {"type": "MenuList", "id": "a"},
        {"type": "MenuList", "id": "b"},
    ]
    host = {"type": "MenuList", "id": "host"}
    assert await sent("swapDirectly") == [{"op": "replace", "id": "host", "node": host}]
    # An output without an id gets it too.
    assert await sent("swapChild") == [{"op": "replace", "id": "acme/list", "node": fallback}]
    (op,) = await sent("swapChildDirectly")
    assert op["node"] == {**fallback, "children": [{"type": "MenuList"}]}


@pytest.mark.anyio
async def test_a_deferred_node_put_in_place_of_another_gets_its_id() -> None:
    shown = {"op": "replace", "id": "host", "node": {"type": "Page", "id": "host"}}
    assert await sent("swapDefer") == [shown]


@pytest.mark.anyio
async def test_an_id_is_free_again_when_a_later_op_takes_its_node_away() -> None:
    a, b, _, c = await sent("again")
    shown = [a["node"]["children"][0], b["node"]["children"][0], c["nodes"][0]]
    assert shown == [{"type": "MenuList", "id": "acme/list"}] * 3


@pytest.mark.anyio
async def test_an_id_a_view_or_a_handler_repeats_is_sent_once() -> None:
    first, second = {"type": "MenuList", "id": "acme/list"}, {"type": "MenuList"}
    res = await host_of([]).handle(Request("GET", "/direct", headers=H))
    doc = _json.loads(res.body)
    assert doc["root"]["children"] == [first, second]
    a, b, state = await sent("directly")
    assert (a["nodes"], b["nodes"], state["values"]) == ([first], [second], {"a": 1})


async def lines(path: str) -> list[Any]:
    return (await TestClient(host_of([])).progressive(path, headers=H)).lines


def nested(i: str) -> Any:
    return {"type": "Page", "id": i, "children": [{"type": "MenuList", "id": "acme/list"}]}


@pytest.mark.anyio
async def test_a_deferred_part_may_have_its_placeholders_ids_and_no_others() -> None:
    page, *parts = await lines("/deferred")
    assert page["root"]["children"][0] == nested("d1")
    # The part after its own placeholder has the ids; the others don't: one shows its section's
    # fallback, one stays as it is.
    replaced = [nested("d1"), {"type": "Page", "id": "d2"}]
    ops = sorted((p["ops"] for p in parts), key=lambda ops: ops[0]["id"])
    assert ops == [[{"op": "replace", "id": n["id"], "node": n}] for n in replaced]


@pytest.mark.anyio
async def test_a_part_that_isnt_shown_gives_its_ids_back() -> None:
    # The placeholder of `x1` is in a node this app version doesn't have, and what `u` renders is
    # such a node, so its fallback is shown.
    for path, shown in (("/dropped", nested("x2")), ("/unencodable", nested("u"))):
        _, *parts = await lines(path)
        op = {"op": "replace", "id": shown["id"], "node": shown}
        assert [p["ops"] for p in parts] == [[op]]


@pytest.mark.anyio
async def test_limits_what_a_pages_sections_come_to_together() -> None:
    both = await child_ids(part("menu", "/big"), part("other", "/big"))
    assert 7000 in both and any(str(i).startswith("fb-") for i in both)
    # A view that is refused takes no room.
    assert await child_ids(part("menu", "/huge"), part("other", "/big")) == ["fb-menu", 7000]


@pytest.mark.anyio
@pytest.mark.parametrize(
    "status, want",
    [
        *((s, s) for s in (400, 404, 409, 422, 429, 503)),
        *((s, 422) for s in (403, 418, 426)),
        *((s, 502) for s in (500, 504, 600, 999)),
    ],
)
async def test_an_events_error_never_has_a_status_about_the_host(status: int, want: int) -> None:
    answer = {"error": {"code": "menu.no", "message": "No"}, "ops": [{"op": "remove", "id": "x"}]}
    res = await post(host_of([], status, answer), {"event": "acme/x", "sectionId": "/list"})
    assert res.status == want
    ops = [{"op": "remove", "id": "acme/x"}]
    # Production never sends the message of a 5xx.
    error = answer["error"] if want < 500 else {"code": "menu.no"}
    assert _json.loads(res.body) == {"error": error, "ops": ops}


@pytest.mark.anyio
async def test_refuses_an_op_that_isnt_named_and_a_batch_with_an_odd_path() -> None:
    press = {"do": "server", "event": "a", "optimistic": [{"op": []}]}
    doc = {"root": {"type": "MenuItem", "on": {"press": press}}}
    _, got = await get(host_of([part("menu")], body=doc))
    assert got["root"]["children"][0]["id"] == "fb-menu"
    for path in (5, None, ["/"]):
        body = _json.dumps({"channel": "c", "ops": [], "path": path})
        headers = {"Content-Type": "application/json", "Viewdat-Signature": sign_batch(body, KEY)}
        req = Request("POST", "/_viewdat/remote/acme/publish", headers=headers, body=body)
        assert (await host_of([]).handle(req)).status == 400, path


@pytest.mark.parametrize(
    "name, valid",
    [("", False), ("a" * 256, True), ("a" * 257, False), ("🍵" * 128, True), ("🍵" * 129, False)],
)
def test_a_channel_names_length_is_what_javascript_calls_it(name: str, valid: bool) -> None:
    assert valid_channel(name) is valid
