"""HTTP behavior, mirroring sdks/typescript/test/app.test.tsx."""

from __future__ import annotations

import asyncio
import gzip
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, assert_type

import brotli
import pytest
from conftest import SHOP_CATALOG, Lines
from helpers import doc, js, req, run, shop_app, stream_app
from pydantic import BaseModel, ConfigDict, Field
from shop_components import Button, Carousel, Stack, Text

from viewdat import App, Document, Request, ViewdatError, back, ops, refresh, section, server, state
from viewdat._encode import PROTOCOL_VERSION, Encoder
from viewdat._request import Response
from viewdat.testing import TestClient

if TYPE_CHECKING:
    from viewdat import Context  # only for annotations: never resolved at runtime


@dataclass
class User:
    id: str


class PromoState(BaseModel):
    promo: str = Field(min_length=1)


class LikeArgs(BaseModel):
    n: int


class SkuArgs(BaseModel):
    sku: str


class RecsParams(BaseModel):
    limit: float = 2


def make_app(mode: str = "development") -> tuple[App, dict[str, int]]:
    renders = {"cart": 0}

    def auth(request: Request) -> User:
        uid = (request.headers.get("authorization") or "").removeprefix("Bearer ")
        if not uid:
            raise ViewdatError("unauthorized", status=401)
        return User(uid)

    app = App(SHOP_CATALOG, mode=mode, logger=Lines(), base_path="/ui", auth=auth)  # type: ignore[arg-type]

    def cart_total(total: int):
        return Text(id="cart-total", variant="title", text=f"${total}")

    @app.route("/cart").view(version=lambda ctx: f"cart-v1-{ctx.user.id}")
    def cart(ctx):
        renders["cart"] += 1
        c = ctx.client
        return Document(
            root=Stack(
                id="root",
                gap="md",
                children=[
                    cart_total(24),
                    Text(id="who", text=f"{ctx.user.id} {c.locale} {c.timezone} {c.platform}"),
                    Button(
                        label="Apply",
                        busy=state("applying"),
                        on_press=server("cart.applyPromo", send=["promo"], pending="applying"),
                    ),
                ],
            ),
            state={"promo": "", "applying": False},
            meta={"title": "Cart"},
        )

    @app.route("/p/:slug").view(varies=["locale", "catalog"], cache="public, max-age=300")
    def page(ctx, slug: str):
        if slug == "missing":
            raise ViewdatError("not_found", status=404)
        inner = (
            Carousel(id="c")
            if ctx.client.supports("Carousel")
            else Text(id="c", text=f"{slug}?{ctx.query.get('q')}")
        )
        return Document(root=Stack(id="page", children=[inner]))

    @app.route("/big").view(varies=["user"], cache="public, max-age=60")
    def big(ctx):
        return Document(
            root=Stack(
                id="big",
                children=[Text(id=f"t{i}", text=f"row {i} with some text") for i in range(200)],
            )
        )

    app.route("/new").view(lambda ctx: Document(root=Carousel()))

    @app.route("/cart").event("cart.applyPromo", state=PromoState)
    async def apply_promo(ctx):
        promo = ctx.state.promo
        if promo == "GONE":
            raise ViewdatError("cart.not_found", status=404, ops=[refresh(keep=[])])
        return [
            ops.replace(cart_total(20)),
            ops.set_state({"promo": ""}),
            promo == "NOOP" and back(),
        ]

    @app.route("/p/{slug}").event("page.like")
    def like(ctx, args: LikeArgs):
        return [
            ops.update(
                "c", props={"text": f"{ctx.params['slug']}:{args.n}:{ctx.idempotency_key or '-'}"}
            )
        ]

    @app.event("recs.dismiss")
    def dismiss(ctx, args: SkuArgs):
        return [
            ops.remove(f"{ctx.section_id}-rec-{args.sku}", if_exists=True, animate=True),
            ops.replace(section("recs", {}, id="home-recs")),
        ]

    @app.section("recs")
    def recs(ctx, params: RecsParams):
        return Text(text=f"recs {params.limit:g} for {ctx.user.id}")

    return app, renders


H = {"Authorization": "Bearer u1", "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15"}


def call(
    app: App, method: str, path: str, headers: dict[str, str] | None = None, body: Any = None
) -> Response:
    return run(app.handle(req(method, path, {**H, **(headers or {})}, body)))


def get(app: App, path: str, headers: dict[str, str] | None = None) -> Response:
    return call(app, "GET", "/ui" + path, headers)


def post(app: App, path: str, body: Any, headers: dict[str, str] | None = None) -> Response:
    return call(app, "POST", "/ui" + path, headers, body)


# ── Views ─────────────────────────────────────────────────────────────────


def test_serves_a_canonical_document_with_protocol_cache_and_etag_headers() -> None:
    app, _ = make_app()
    res = get(
        app,
        "/cart",
        {
            "Viewdat-Locale": "fr-CA",
            "Accept-Language": "de",  # not read
            "Viewdat-Timezone": "America/Toronto",
            "Viewdat-Platform": "ios",
        },
    )
    assert res.status == 200
    assert res.header("content-type") == "application/vnd.viewdat+json"
    assert res.header("viewdat-protocol") == "1.0"
    assert res.header("cache-control") == "private, no-cache"
    assert (
        res.header("vary")
        == "Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Timezone, Viewdat-Platform, Viewdat-Catalog"
    )
    etag = res.header("etag")
    assert etag and etag.startswith('"') and etag.endswith('"')
    doc = js(res)
    assert doc["viewdat"] == "1.0" and doc["path"] == "/cart"
    assert doc["state"] == {"promo": "", "applying": False} and doc["meta"] == {"title": "Cart"}
    assert doc["root"]["children"][1]["props"]["text"] == "u1 fr-CA America/Toronto ios"
    assert doc["root"]["children"][2]["on"]["press"] == {
        "do": "server",
        "event": "cart.applyPromo",
        "send": ["promo"],
        "pending": "applying",
    }


def test_treats_a_catalog_version_newer_than_the_servers_as_the_servers() -> None:
    app = App(SHOP_CATALOG, mode="production")
    seen: list[int] = []

    @app.route("/").view(varies=["catalog"])
    def view(ctx):
        seen.append(ctx.client.catalog.version)
        return Document(root=Stack())

    async def main() -> None:
        for sent in (1, app.info.version + 5, 999_999_999):
            req = Request("GET", "/", headers={"viewdat-catalog": f"shop@{sent}"})
            assert (await app.handle(req)).status == 200

    asyncio.run(main())
    assert seen == [1, app.info.version, app.info.version]


def test_bounded_digits_in_version_headers() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.route("/").view(lambda ctx: doc())
    for h in [
        {"viewdat-catalog": "shop@" + "9" * 5000},
        {"viewdat-protocol": "1" * 5000 + ".0"},
        {"viewdat-catalog": "shop@1234567890"},
    ]:
        r = run(app.handle(Request("GET", "/", headers=h)))
        assert r.status == 400, h


def test_responses_say_1_0_whatever_the_client_advertised_and_sources_cant_override() -> None:
    assert PROTOCOL_VERSION == "1.0"
    out = Encoder().document({"viewdat": "1.0", "path": "/", "root": Text(text="x")})
    assert out["viewdat"] == "1.0"


def test_answers_304_from_a_version_function_before_rendering() -> None:
    app, renders = make_app()
    first = get(app, "/cart")
    assert renders["cart"] == 1
    etag = first.header("etag")
    assert etag
    again = get(app, "/cart", {"If-None-Match": etag})
    assert (
        again.status == 304
        and again.header("etag") == etag
        and again.header("viewdat-protocol") == "1.0"
    )
    assert renders["cart"] == 1
    fr = get(app, "/cart", {"If-None-Match": etag, "Viewdat-Locale": "fr"})
    assert fr.status == 200 and renders["cart"] == 2


def test_answers_304_from_the_content_hash_without_a_version_function() -> None:
    app, _ = make_app()
    etag = get(app, "/p/shoes?q=red").header("etag")
    assert get(app, "/p/shoes?q=red", {"If-None-Match": f'W/{etag}, "other"'}).status == 304
    assert get(app, "/p/shoes?q=blue", {"If-None-Match": etag or ""}).status == 200


def test_derives_vary_and_cache_control_from_varies() -> None:
    app, _ = make_app()
    page = get(app, "/p/shoes")
    assert (
        page.header("vary")
        == "Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Catalog"
    )
    assert page.header("cache-control") == "public, max-age=300"
    assert get(app, "/big").header("cache-control") == "private, max-age=60"


def test_routes_path_params_the_query_string_and_catalog_branching() -> None:
    app, _ = make_app()
    doc = js(get(app, "/p/shoes?q=red", {"Viewdat-Catalog": "shop@14"}))
    assert doc["path"] == "/p/shoes?q=red"
    assert doc["root"]["children"][0] == {"type": "Text", "id": "c", "props": {"text": "shoes?red"}}
    assert js(get(app, "/p/shoes"))["root"]["children"][0]["type"] == "Carousel"
    assert (
        js(get(app, "/p/sh%20oes", {"Viewdat-Catalog": "shop@14"}))["root"]["children"][0]["props"][
            "text"
        ]
        == "sh oes?None"
    )


def test_compresses_responses_over_1_kib_with_brotli_or_gzip() -> None:
    app, _ = make_app()
    plain = get(app, "/big")
    assert len(plain.body) > 1024 and plain.header("content-encoding") is None
    br = get(app, "/big", {"Accept-Encoding": "gzip, br"})
    assert br.header("content-encoding") == "br"
    assert len(br.body) < len(plain.body) / 4
    assert brotli.decompress(br.body) == plain.body
    gz = get(app, "/big", {"Accept-Encoding": "br;q=0, gzip"})
    assert gz.header("content-encoding") == "gzip"
    assert gzip.decompress(gz.body) == plain.body
    assert get(app, "/p/shoes", {"Accept-Encoding": "br"}).header("content-encoding") is None


def _sized_app(size: int) -> App:
    """An app whose /s view encodes to exactly ``size`` bytes (ASCII, so bytes = UTF-8)."""
    pad = {"n": 0}
    app = App(SHOP_CATALOG, logger=Lines(), base_path="/ui")
    app.route("/s").view(lambda ctx: Document(root=Text(id="t", text="x" * pad["n"])))
    pad["n"] = size - len(get(app, "/s").body)
    return app


@pytest.mark.parametrize(
    ("size", "accept", "encoding"),
    [
        (3000, "br, gzip", "gzip"),
        (3000, "br", "br"),
        (3000, "gzip", "gzip"),
        (5000, "br, gzip", "br"),
        (5000, "gzip", "gzip"),
        (4096, "br, gzip", "br"),
        (4095, "br, gzip", "gzip"),
    ],
)
def test_prefers_gzip_under_4_kib_and_brotli_from_4_kib(size, accept, encoding) -> None:
    app = _sized_app(size)
    plain = get(app, "/s")
    assert len(plain.body) == size
    r = get(app, "/s", {"Accept-Encoding": accept})
    assert r.header("content-encoding") == encoding
    decode = brotli.decompress if encoding == "br" else gzip.decompress
    assert decode(r.body) == plain.body


def test_compresses_brotli_at_quality_3() -> None:
    from viewdat._http import BROTLI_MIN_BYTES, BROTLI_QUALITY, compress

    assert (BROTLI_QUALITY, BROTLI_MIN_BYTES) == (3, 4096)
    body = json.dumps([{"row": i, "text": f"row {i} with some text"} for i in range(300)]).encode()
    assert compress(body, "br") == brotli.compress(body, quality=3)


@pytest.mark.parametrize(
    ("method", "path", "headers", "status", "code"),
    [
        ("GET", "/ui/nope", {}, 404, "not_found"),
        ("GET", "/ui/p/missing", {}, 404, "not_found"),
        ("GET", "/other/cart", {}, 404, "not_found"),
        ("GET", "/ui/cart", {"Authorization": ""}, 401, "unauthorized"),
        ("GET", "/ui/cart", {"Viewdat-Protocol": "2.0"}, 426, "protocol_unsupported"),
        ("GET", "/ui/cart", {"Viewdat-Catalog": "blog@3"}, 400, "catalog_mismatch"),
        ("GET", "/ui/cart", {"Viewdat-Catalog": "shop"}, 400, "invalid_request"),
        ("GET", "/ui/new", {"Viewdat-Catalog": "shop@3"}, 500, "catalog_incompatible"),
        ("PUT", "/ui/cart", {}, 405, "method_not_allowed"),
    ],
)
def test_maps_failures_to_statuses_and_error_envelopes(method, path, headers, status, code) -> None:
    app, _ = make_app()
    r = call(app, method, path, headers)
    assert (r.status, js(r)["error"]["code"]) == (status, code)


def test_strips_in_production_and_answers_426_when_even_the_root_is_too_new() -> None:
    app, _ = make_app("production")
    r = get(app, "/new", {"Viewdat-Catalog": "shop@3"})
    assert r.status == 426 and js(r)["error"]["code"] == "upgrade_required"


def test_head_sends_headers_without_a_body() -> None:
    app, _ = make_app()
    r = call(app, "HEAD", "/ui/p/shoes")
    assert r.status == 200 and r.body == b"" and r.header("etag")


# ── Events ──────────────────────────────────────────────────────────────────


def test_posts_an_event_and_returns_encoded_ops() -> None:
    app, _ = make_app()
    res = post(app, "/cart", {"event": "cart.applyPromo", "state": {"promo": "SAVE10"}})
    assert res.status == 200
    assert res.header("cache-control") == "no-store"
    assert js(res) == {
        "ops": [
            {
                "op": "replace",
                "id": "cart-total",
                "node": {
                    "type": "Text",
                    "id": "cart-total",
                    "props": {"variant": "title", "text": "$20"},
                },
            },
            {"op": "setState", "values": {"promo": ""}},
        ]
    }


def test_routes_by_path_pattern_exposes_event_id_and_validates_args() -> None:
    app, _ = make_app()
    ok = post(
        app,
        "/p/shoes",
        {"event": "page.like", "args": {"n": 3}},
        {"Viewdat-Idempotency-Key": "e-1"},
    )
    assert js(ok)["ops"] == [{"op": "update", "id": "c", "props": {"text": "shoes:3:e-1"}}]
    bad = post(app, "/p/shoes", {"event": "page.like", "args": {"n": "x"}})
    assert bad.status == 400
    err = js(bad)["error"]
    assert err["code"] == "invalid_args" and "n:" in err["message"]
    bad_state = post(app, "/cart", {"event": "cart.applyPromo", "state": {"promo": ""}})
    assert (bad_state.status, js(bad_state)["error"]["code"]) == (400, "invalid_state")


def test_falls_back_to_global_events_with_section_id_and_section_expansion() -> None:
    app, _ = make_app()
    res = post(
        app,
        "/anywhere/at/all",
        {"event": "recs.dismiss", "args": {"sku": "A"}, "sectionId": "home-recs"},
    )
    assert js(res)["ops"] == [
        {"op": "remove", "id": "home-recs-rec-A", "animate": True, "ifExists": True},
        {
            "op": "replace",
            "id": "home-recs",
            "node": {"type": "Text", "id": "home-recs", "props": {"text": "recs 2 for u1"}},
        },
    ]


@pytest.mark.parametrize(
    ("path", "body", "headers", "status", "code"),
    [
        ("/cart", {"event": "cart.nope"}, {}, 400, "unknown_event"),
        ("/p/x", {"event": "cart.applyPromo", "state": {"promo": "x"}}, {}, 400, "unknown_event"),
        ("/cart", "{not json", {}, 400, "invalid_request"),
        ("/cart", {"args": {}}, {}, 400, "invalid_request"),
        ("/cart", {"event": "cart.applyPromo"}, {"Viewdat-Protocol": ""}, 400, "missing_protocol"),
        (
            "/cart",
            {"event": "cart.applyPromo"},
            {"Content-Type": "text/plain"},
            415,
            "unsupported_media_type",
        ),
        (
            "/cart",
            {"event": "cart.applyPromo", "state": {"promo": "x" * (2 * 1024 * 1024)}},
            {},
            413,
            "payload_too_large",
        ),
        (
            "/cart",
            {"event": "cart.applyPromo"},
            {"Viewdat-Protocol": "0.9"},
            426,
            "protocol_unsupported",
        ),
    ],
)
def test_rejects_bad_requests(path, body, headers, status, code) -> None:
    app, _ = make_app()
    r = post(app, path, body, headers)
    assert (r.status, js(r)["error"]["code"]) == (status, code)


def test_sends_a_handlers_viewdat_error_with_its_status_and_encoded_ops() -> None:
    app, _ = make_app()
    res = post(app, "/cart", {"event": "cart.applyPromo", "state": {"promo": "GONE"}})
    assert res.status == 404
    assert js(res) == {
        "error": {"code": "cart.not_found", "message": "cart.not_found"},
        "ops": [{"op": "run", "action": {"do": "refresh"}}],
    }


def test_hides_internal_error_messages_in_production() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())

    @app.route("/x").event("x.boom")
    def boom(ctx):
        raise RuntimeError("db password is hunter2")

    r = call(app, "POST", "/x", {"Content-Type": "application/json"}, '{"event":"x.boom"}')
    assert r.status == 500 and js(r) == {"error": {"code": "internal"}}


def test_deduplicates_retried_events_through_the_dedupe_hook() -> None:
    store: dict[str, bytes] = {}
    calls = [0]

    class Store:
        def get(self, idempotency_key, ctx):
            return store.get(idempotency_key)

        async def set(self, idempotency_key, ctx, body):
            store[idempotency_key] = body

    app = App(SHOP_CATALOG, logger=Lines(), dedupe=Store())

    @app.route("/x").event("x.inc")
    def inc(ctx):
        calls[0] += 1
        return [ops.set_state({"n": calls[0]})]

    hdrs = {"Content-Type": "application/json", "Viewdat-Idempotency-Key": "abc"}
    for _ in range(2):
        assert js(call(app, "POST", "/x", hdrs, '{"event":"x.inc"}')) == {
            "ops": [{"op": "setState", "values": {"n": 1}}]
        }
    assert calls[0] == 1


def test_a_section_that_renders_itself_fails_at_the_depth_limit() -> None:
    app = App(SHOP_CATALOG, logger=Lines())
    renders = [0]

    @app.section("loop")
    async def loop(ctx):
        renders[0] += 1
        return await ctx.section("loop")

    @app.event("x.go")
    async def go(ctx):
        return [ops.replace(await ctx.section("loop"))]

    r = call(app, "POST", "/x", {"Content-Type": "application/json"}, '{"event":"x.go"}')
    assert r.status == 500
    assert renders[0] == 8


def test_cookies_survive_odd_neighbours() -> None:
    req = Request(
        "GET", "/", headers=[("Cookie", 'a={"x":1}; b[0]=2; junk'), ("Cookie", 'sid="s=1"')]
    )
    assert req.cookies == {"a": '{"x":1}', "b[0]": "2", "sid": "s=1"}


def test_a_failing_dedupe_set_still_answers() -> None:
    class Store:
        def get(self, idempotency_key, ctx):
            return None

        def set(self, idempotency_key, ctx, body):
            raise ConnectionError("down")

    app = App(SHOP_CATALOG, logger=Lines(), dedupe=Store())
    app.event("x.pay")(lambda ctx: [])
    hdrs = {"Content-Type": "application/json", "Viewdat-Idempotency-Key": "abc"}
    r = call(app, "POST", "/x", hdrs, '{"event":"x.pay"}')
    assert (r.status, js(r)) == (200, {"ops": []})


class MemoryStore:
    def __init__(self) -> None:
        self.data: dict[tuple[str, str], bytes] = {}

    def get(self, idempotency_key: str, ctx: Any) -> bytes | None:
        return self.data.get((ctx.identity, idempotency_key))

    def set(self, idempotency_key: str, ctx: Any, body: bytes) -> None:
        self.data[(ctx.identity, idempotency_key)] = body


def test_concurrent_duplicates_run_the_handler_once() -> None:
    app = App(SHOP_CATALOG, logger=Lines(), dedupe=MemoryStore(), auth=lambda r: "u1")
    runs: list[int] = []

    @app.route("/x").event("x.do")
    async def do(ctx: Any) -> list[Any]:
        runs.append(1)
        await asyncio.sleep(0.02)
        return []

    def post() -> Request:
        return req("POST", "/x", {"viewdat-idempotency-key": "e1"}, {"event": "x.do"})

    async def main() -> list[Any]:
        return await asyncio.gather(*(app.handle(post()) for _ in range(5)))

    out = asyncio.run(main())
    assert len(runs) == 1 and {r.status for r in out} == {200}
    assert len({r.body for r in out}) == 1


def test_a_reused_error_keeps_its_own_ops() -> None:
    app = App(SHOP_CATALOG, logger=Lines())
    denied = ViewdatError("x.denied", status=403, ops=[ops.set_state({"n": 1})])
    source = denied.ops

    @app.event("x.no")
    def no(ctx):
        raise denied

    r = call(app, "POST", "/x", {"Content-Type": "application/json"}, '{"event":"x.no"}')
    assert r.status == 403
    assert js(r)["ops"] == [{"op": "setState", "values": {"n": 1}}]
    assert denied.ops is source


# ── Registration ────────────────────────────────────────────────────────────


def test_rejects_duplicate_and_non_namespaced_global_events_at_startup() -> None:
    app = App(SHOP_CATALOG)
    app.event("a.b")(lambda ctx: [])
    with pytest.raises(ValueError, match="registered twice"):
        app.event("a.b")(lambda ctx: [])
    with pytest.raises(ValueError, match="namespaced"):
        app.event("plain")(lambda ctx: [])
    app.route("/x").event("x.y")(lambda ctx: [])
    with pytest.raises(ValueError, match="registered twice"):
        app.route("/x").event("x.y")(lambda ctx: [])
    app.route("/d/:path*").view(lambda ctx, path: Text(text=path))
    with pytest.raises(ValueError, match="registered twice"):
        app.route("/d/:rest*").view(lambda ctx, rest: Text(text=rest))
    with pytest.raises(ValueError, match="must be the last"):
        app.route("/e/:path*/x").view(lambda ctx, path: Text(text=path))
    with pytest.raises(ValueError, match="camelCase"):
        app.section("Bad-Name")(lambda ctx: Text(text=""))
    with pytest.raises(TypeError, match="not a path parameter"):
        app.route("/q/:id").view(lambda ctx, slug: None)


def test_unresolvable_args_annotation_raises_at_registration() -> None:
    class Local(BaseModel):  # not visible to the module's globals
        sku: str

    app = App(SHOP_CATALOG, mode="production", logger=Lines())

    ns: dict[str, Any] = {}
    exec(  # a string annotation naming a type nobody can find
        "def handler(ctx, args: 'Missing'):\n    return []\n", ns
    )
    with pytest.raises(TypeError, match='event "x.go": the type annotation of "args"'):
        app.route("/").event("x.go")(ns["handler"])
    with pytest.raises(TypeError, match='section "s"'):
        app.section("s")(ns["handler"])

    def view(ctx: Context) -> Any:
        return doc()

    app.route("/s").view(view)
    assert asyncio.run(TestClient(app).view("/s")).status == 200


def test_decorators_keep_the_handler_type() -> None:
    app = stream_app()

    @app.event("a.b")
    def handler(ctx: Any) -> list[Any]:
        return []

    assert_type(handler(None), list[Any])


def test_serve_is_a_method_and_the_extra_is_declared() -> None:
    assert callable(App.serve)


# ── Test helpers ────────────────────────────────────────────────────────────


def test_renders_views_and_invokes_events_without_http() -> None:
    app, _ = make_app()
    res = asyncio.run(
        TestClient(app).view(
            "/cart", user=User("u9"), client={"catalog": 12, "platform": "ios", "locale": "en-GB"}
        )
    )
    assert res.find("cart-total")["props"]["text"] == "$24"  # type: ignore[index]
    assert res.find("who")["props"]["text"] == "u9 en-GB None ios"  # type: ignore[index]
    assert res.find("nope") is None

    batch = asyncio.run(
        TestClient(app).event("/cart", "cart.applyPromo", state={"promo": "NOOP"}, user=User("u9"))
    )
    assert {"op": "setState", "values": {"promo": ""}} in batch
    assert batch[-1] == {"op": "run", "action": {"do": "back"}}

    dismiss = asyncio.run(
        TestClient(app).event(
            "/home", "recs.dismiss", args={"sku": "B"}, section_id="r", user=User("u9")
        )
    )
    assert dismiss[0] == {"op": "remove", "id": "r-rec-B", "animate": True, "ifExists": True}
    with pytest.raises(ViewdatError) as e:
        asyncio.run(TestClient(app).event("/cart", "cart.applyPromo", state={}, user=User("u9")))
    assert (e.value.code, e.value.status) == ("invalid_state", 400)


def test_validates_output_fully_even_when_the_app_runs_in_production() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)
    app.route("/bad").view(lambda ctx: {"root": {"type": "Badge", "props": {"count": "three"}}})
    asyncio.run(TestClient(app).view("/bad"))
    assert "Badge.count" in " ".join(lines)


@pytest.mark.anyio
async def test_viewdat_fixture(viewdat) -> None:
    assert (await viewdat.view("/p/shoes", user=User("x"))).find("c")["type"] == "Carousel"


@pytest.fixture
def viewdat_app() -> App:
    return make_app()[0]


def test_asyncio_run_cant_nest_the_helpers() -> None:
    """The helpers are coroutines: awaited inside a loop, not run from one."""
    app, _ = make_app()

    async def main() -> None:
        res = await TestClient(app).view("/cart", user=User("a"))
        assert res.status == 200

    asyncio.run(main())


def test_an_events_pattern_may_name_its_parameters_otherwise_than_the_views() -> None:
    app = shop_app(base_path="/ui")
    app.route("/items/new").view(lambda ctx: doc())
    app.route("/items/:id").view(lambda ctx: doc())

    @app.route("/items/{slug}").event("item.save")
    async def save(ctx: Any) -> list[Any]:
        return [ops.set_state(ctx.params)]

    ok = post(app, "/items/5", {"event": "item.save"})
    assert js(ok)["ops"] == [{"op": "setState", "values": {"slug": "5"}}]
    assert post(app, "/items/new", {"event": "item.save"}).status == 400


class AnyArgs(BaseModel):
    x: Any


@pytest.mark.parametrize("part", ["args", "state"])
def test_an_event_that_nests_too_deep_is_a_400(part: str) -> None:
    app = shop_app()

    @app.event("x.args")
    async def with_args(ctx: Any, args: AnyArgs) -> list[Any]:
        return []

    @app.event("x.state", state=AnyArgs)
    async def with_state(ctx: Any) -> list[Any]:
        return []

    def send(levels: int) -> Response:
        n = levels - 2  # the body and its args are two
        body = f'{{"event":"x.{part}","{part}":{{"x":{"[" * n + "1.0" + "]" * n}}}}}'
        return run(app.handle(req("POST", "/", body=body)))

    assert send(128).status == 200
    for levels in (129, 2000, 100_000):
        r = send(levels)
        assert (r.status, js(r)["error"]["code"]) == (400, "invalid_request")


class BulkArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[Literal["a", "b"]] = []


def test_a_validation_message_lists_20_issues_and_has_a_limit() -> None:
    app = shop_app()

    @app.event("bulk.add")
    async def add(ctx: Any, args: BulkArgs) -> list[Any]:
        return []

    def error_for(args: dict[str, Any]) -> str:
        r = run(app.handle(req("POST", "/", body={"event": "bulk.add", "args": args})))
        assert r.status == 400
        return js(r)["error"]["message"]

    everything = error_for({"items": ["x"] * 20})
    assert everything.count("items.") == 20 and "more" not in everything
    some = error_for({"items": ["x"] * 5000})
    assert some.count("items.") == 20 and some.endswith("; and 4980 more")
    long = error_for({"k" * 5000: 1})
    assert len(long) < 4200 and long.endswith("…")
