"""Remote sections (spec/sections.md §8): a platform app and a host app in-process, the host's
requests to the platform routed to the platform's ``handle``."""

from __future__ import annotations

import time
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit

import pydantic
import pytest

from viewdat import App, Request, ViewdatError, _json, defer, node, ops, server
from viewdat.remote import (
    ForwardTarget,
    RemoteKey,
    RemoteResponse,
    Rewriter,
    default_transport,
    parse_envelope,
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


def host(p: Platform, cache: str = "max-age=300") -> App:
    app = App(SHOP_CATALOG, mode="production")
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
    assert sent["accept"] == "application/json"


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
    assert lines == ['error: forwarding a batch of "menu:5" to https://shop.test/x: 401']


@pytest.mark.anyio
async def test_refuses_a_batch_with_a_bad_or_old_signature() -> None:
    h = host(Platform())
    body = _json.dumps({"channel": "menu:5", "ops": []})

    async def send(sig: str) -> int:
        headers = {"Content-Type": "application/json", "Viewdat-Signature": sig}
        req = Request("POST", "/_viewdat/remote/acme/publish", headers=headers, body=body)
        return (await h.handle(req)).status

    assert await send(sign_batch(body, ("k1", "wrong"))) == 401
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
            "values": {"acme/a": {"$state": "acme/b"}, "acme/c": {"$literal": {"$state": "x"}}},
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
    assert parse_envelope("/menu/5#recs") == ("/menu/5", "recs")
    assert parse_envelope("/menu/5") == ("/menu/5", None)
    for bad in ["menu", "//evil.test/x", "/a\\b", "/a\x00"]:
        with pytest.raises(ViewdatError, match="single"):
            parse_envelope(bad)


def test_signs_and_verifies_batches() -> None:
    sig = sign_batch("{}", KEY, now=1_766_000_000)
    assert verify_signature(sig, "{}", [KEY], now=1_766_000_100)
    assert verify_signature(sig, b"{}", [("k1", SECRET)], now=1_766_000_100)
    assert not verify_signature(sig, "{ }", [KEY], now=1_766_000_100)
    assert not verify_signature(sig, "{}", [RemoteKey("k2", SECRET)], now=1_766_000_100)
    assert not verify_signature(sig, "{}", [KEY], now=1_766_000_400)
    assert not verify_signature(None, "{}", [KEY])
    assert not verify_signature("t=x,k=k1,v1=é", "{}", [KEY])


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
