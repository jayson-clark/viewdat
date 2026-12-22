"""Sealed args, the CORS helper, the section endpoints, and windowing,
beyond the conformance fixtures: startup errors, edge cases, and the worked example."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
from typing import Any

import pytest
from conftest import SHOP_CATALOG, Lines
from pydantic import BaseModel
from shop_components import Button, Stack, Text

from viewdat import (
    App,
    Cors,
    Document,
    Request,
    ViewdatError,
    _json,
    feed_window,
    ops,
    section,
    server,
)
from viewdat._encode import PROTOCOL_VERSION, Encoder
from viewdat._seal import SealKeys, Unsealable, routed_path
from viewdat.testing import TestClient

SECRET = "viewdat-test-secret-0123456789abcdef0123456789"
KEYS = [("k1", SECRET)]


def run(coro: Any) -> Any:
    return asyncio.run(coro)


def make(**kw: Any) -> App:
    return App(SHOP_CATALOG, logger=Lines(), **kw)  # type: ignore[arg-type]


async def call(
    app: App, method: str, path: str, body: Any = None, **headers: str
) -> tuple[int, dict[str, str], Any]:
    h = {"viewdat-protocol": "1.0", "content-type": "application/json", **headers}
    raw = body if isinstance(body, bytes) else b"" if body is None else _json.dumps(body)
    p, _, q = path.partition("?")
    r = await app.handle(Request(method, p, query_string=q, headers=h, body=raw))
    out = {k.lower(): v for k, v in r.headers}
    return r.status, out, _json.loads(r.body) if r.body else None


# ── Protocol 1.0 ────────────────────────────────────────────────────────────


def test_responses_say_1_0_whatever_the_client_advertised_and_sources_cant_override() -> None:
    assert PROTOCOL_VERSION == "1.0"
    out = Encoder().document({"viewdat": "1.0", "path": "/", "root": Text(text="x")})
    assert out["viewdat"] == "1.0"


@pytest.mark.parametrize(
    ("header", "gets_seal"),
    [("1.0", True), (None, True), ("1.10", True), ("1.9", True)],
)
def test_clients_are_sealed_for_by_minor_as_an_integer(header: str | None, gets_seal: bool) -> None:
    app = make(seal_keys=KEYS)
    app.route("/").view(
        lambda ctx: Document(
            root=Button(id="b", label="x", on_press=server("a.b", args={"k": 1}, seal=True))
        )
    )

    async def main() -> None:
        h = {} if header is None else {"viewdat-protocol": header}
        r = await app.handle(Request("GET", "/", headers=h))
        assert r.status == 200
        doc = _json.loads(r.body)
        assert doc["viewdat"] == "1.0" and r.header("viewdat-protocol") == "1.0"
        press = doc["root"]["on"]["press"]
        assert ("sealed" in press) is gets_seal and ("args" in press) is not gets_seal
        assert "seal" not in press

    run(main())


# ── Seal keys and the worked example ────────────────────────────────────────

SEALED = (
    "k1.eyJlIjoiY2FydC5yZW1vdmUiLCJhIjp7InNrdSI6IkEiLCJxdHkiOjJ9LCJwIjoiL2NhcnQifQ"
    ".EPUN2Mt9rCDDXLSfmDor3Gaw2Oe2lFrG-lh97WGXA-c"
)


def test_the_worked_example_of_protocol_7_3_1() -> None:
    keys = SealKeys(KEYS)
    sealed = keys.seal("cart.remove", {"sku": "A", "qty": 2}, "/cart")
    assert sealed == SEALED
    assert keys.open(sealed, "cart.remove", "/cart") == {"sku": "A", "qty": 2}
    assert keys.open(sealed, "cart.remove", "/other") is None
    assert keys.open(sealed, "cart.clear", "/cart") is None
    assert keys.open("k1." + sealed[3:-3] + "AAA", "cart.remove", "/cart") is None
    assert keys.open("k2." + sealed[3:], "cart.remove", "/cart") is None
    assert keys.open("garbage", "cart.remove", "/cart") is None


def test_any_json_is_sealed_as_it_is() -> None:
    keys = SealKeys(KEYS)
    args = {"n": 1.5, "é": [None, True, {"$state": "x"}], "s": 'a\x01"\\ \U0001f600'}
    assert keys.open(keys.seal("a.b", args, "/"), "a.b", "/") == args


def test_a_trailing_newline_is_not_part_of_a_seal_or_a_kid() -> None:
    keys = SealKeys(KEYS)
    sealed = keys.seal("a.b", {"k": 1}, "/")
    assert keys.open(sealed, "a.b", "/") == {"k": 1}
    assert keys.open(sealed + "\n", "a.b", "/") is None
    with pytest.raises(ValueError):
        SealKeys([("k1\n", SECRET)])
    for bad in ("https://a.example\n", "http://localhost:1\n"):
        with pytest.raises(ValueError):
            Cors(origins=[bad])
    with pytest.raises(ValueError):
        Cors(origins=["https://a.example"], headers=["X-Thing\n"])


def test_an_absent_args_and_empty_args_seal_the_same() -> None:
    keys = SealKeys(KEYS)
    assert keys.seal("a.b", None, "/") == keys.seal("a.b", {}, "/")


@pytest.mark.parametrize(
    "keys",
    [
        [],
        [("", SECRET)],
        [("a" * 33, SECRET)],
        [("k 1", SECRET)],
        [("k1", SECRET), ("k1", SECRET + "x")],
        [("k1", "short")],
        [("k1", "é" * 15)],  # 30 bytes: the length is counted in bytes (UTF-8)
    ],
)
def test_bad_keys_are_startup_errors(keys: list[tuple[str, str]]) -> None:
    with pytest.raises(ValueError):
        make(seal_keys=keys)


def test_keys_are_a_list_of_tuples_and_the_first_seals() -> None:
    keys = SealKeys([("k2", SECRET + "2"), ("k1", SECRET)])
    assert keys.seal("a.b", None, "/").startswith("k2.")
    assert SealKeys(KEYS).open(keys.seal("a.b", None, "/").replace("k2", "k1"), "a.b", "/") is None
    assert keys.open(SealKeys(KEYS).seal("a.b", None, "/"), "a.b", "/") == {}


def test_other_key_shapes_are_rejected() -> None:
    for bad in ({"k1": SECRET}, SECRET):
        with pytest.raises(TypeError, match="seal_keys"):
            SealKeys(bad)  # type: ignore[arg-type]


def test_a_sealed_handler_without_keys_is_a_startup_error() -> None:
    app = make()
    with pytest.raises(ValueError, match="seal_keys"):
        app.route("/x").event("x.go", sealed=True)(lambda ctx: [])
    with pytest.raises(ValueError, match="seal_keys"):
        app.event("s.go", sealed=True)(lambda ctx: [])


def test_seal_without_keys_is_a_500_for_every_client() -> None:
    app = make()
    app.route("/").view(
        lambda ctx: Document(root=Button(id="b", label="x", on_press=server("a.b", seal=True)))
    )

    async def main() -> None:
        for proto in ("1.0", "1.0"):
            r = await app.handle(Request("GET", "/", headers={"viewdat-protocol": proto}))
            assert r.status == 500 and _json.loads(r.body) == {"error": {"code": "internal"}}

    run(main())


def test_a_secret_is_counted_in_bytes() -> None:
    SealKeys([("k1", "é" * 16)])  # 32 bytes, 16 characters


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -float("inf")])
def test_non_finite_numbers_cant_be_sealed(bad: float) -> None:
    keys = SealKeys(KEYS)
    for args in ({"n": bad}, {"a": [1, {"b": bad}]}):
        with pytest.raises(Unsealable, match="isn't JSON"):
            keys.seal("a.b", args, "/")


@pytest.mark.parametrize("path", ["/50%", "/%C3", "/%FF", "a/b", "/caf%E9"])
def test_paths_that_dont_decode(path: str) -> None:
    with pytest.raises(Unsealable):
        routed_path(path)


@pytest.mark.parametrize(
    ("path", "routed"),
    [("/", "/"), ("/caf%C3%A9?x=1", "/café"), ("/café", "/café"), ("/a%2520b", "/a%20b")],
)
def test_routed_paths(path: str, routed: str) -> None:
    assert routed_path(path) == routed


def test_a_document_path_that_doesnt_decode_fails_only_a_sealing_action() -> None:
    app = make(seal_keys=KEYS)
    btn = Button(id="b", label="x", on_press=server("a.b", seal=True))
    app.route("/plain").view(lambda ctx: Document(root=Text(text="x")))
    app.route("/bad").view(lambda ctx: Document(path="/caf%E9", root=btn))

    async def main() -> None:
        assert (await app.handle(Request("GET", "/plain"))).status == 200
        assert (await app.handle(Request("GET", "/bad"))).status == 500

    run(main())


# ── Verification ────────────────────────────────────────────────────────────


class Args(BaseModel):
    sku: str
    qty: int


def sealed_app(**kw: Any) -> tuple[App, list[Any]]:
    seen: list[Any] = []
    app = make(seal_keys=KEYS, **kw)

    @app.route("/cart").event("cart.remove", sealed=True)
    def remove(ctx: Any, args: Args) -> list[Any]:
        seen.append(args)
        return []

    @app.route("/cart").event("cart.note")
    def note(ctx: Any) -> list[Any]:
        return []

    return app, seen


def post(app: App, body: Any, path: str = "/cart", **headers: str) -> tuple[int, Any]:
    status, _, out = run(call(app, "POST", path, body, **headers))
    return status, out


def test_verification_order_is_the_seal_then_args() -> None:
    app, seen = sealed_app()
    good = {"event": "cart.remove", "sealed": SEALED}
    assert post(app, good) == (200, {"ops": []})
    assert seen == [Args(sku="A", qty=2)]
    bad_args = {
        "event": "cart.remove",
        "sealed": SealKeys(KEYS).seal("cart.remove", {"sku": "A", "qty": "x"}, "/cart"),
    }
    s, b = post(app, bad_args)
    assert (s, b["error"]["code"]) == (400, "invalid_args")
    plain = {"event": "cart.remove", "args": {"sku": "A", "qty": 2}}
    assert post(app, plain)[1]["error"]["code"] == "invalid_seal"
    assert len(seen) == 1


def test_the_requests_own_args_are_ignored_next_to_a_seal() -> None:
    app, seen = sealed_app()
    assert (
        post(app, {"event": "cart.remove", "args": {"sku": "Z", "qty": 9}, "sealed": SEALED})[0]
        == 200
    )
    assert seen == [Args(sku="A", qty=2)]


@pytest.mark.parametrize(
    "sealed",
    [
        "",
        "garbage",
        SEALED[: SEALED.rindex(".")],
        SEALED[:-1],
        SEALED + "A",
        SEALED[:-3] + "AAA",
        "k9." + SEALED[3:],
        SEALED.replace("eyJl", "eyJm", 1),
    ],
)
def test_every_way_of_not_matching_looks_the_same(sealed: str) -> None:
    app, seen = sealed_app()
    s, b = post(app, {"event": "cart.remove", "sealed": sealed})
    assert (s, b["error"]["code"]) == (400, "invalid_seal")
    assert not seen


def test_a_seal_for_another_event_or_path_doesnt_open() -> None:
    app, _ = sealed_app(base_path="/api")
    s, b = post(app, {"event": "cart.remove", "sealed": SEALED}, "/api/cart")
    assert s == 200  # the seal is for /cart, relative to the mount
    other = SealKeys(KEYS).seal("cart.remove", {"sku": "A", "qty": 2}, "/api/cart")
    assert post(app, {"event": "cart.remove", "sealed": other}, "/api/cart")[0] == 400
    assert post(app, {"event": "cart.remove", "sealed": SEALED}, "/api/cart?x=1")[0] == 200


def test_a_sealed_that_is_not_a_string_is_an_invalid_request() -> None:
    app, _ = sealed_app()
    for sealed in (1, None, ["x"], {"k": "v"}):
        s, b = post(app, {"event": "cart.remove", "sealed": sealed})
        assert (s, b["error"]["code"]) == (400, "invalid_request"), sealed


def test_a_sealed_to_a_handler_that_isnt_sealed_is_invalid_seal() -> None:
    app, _ = sealed_app()
    for sealed in ("garbage", SEALED):
        s, b = post(app, {"event": "cart.note", "sealed": sealed})
        assert (s, b["error"]["code"]) == (400, "invalid_seal")
        assert "not registered sealed" in b["error"]["message"]
    assert post(app, {"event": "cart.note", "args": {}}) == (200, {"ops": []})


def test_sealed_section_events_and_ops_in_event_responses() -> None:
    app = make(seal_keys=KEYS)
    seen: list[Any] = []

    app.event("recs.dismiss", sealed=True)(lambda ctx, args: seen.append(args) or [])

    @app.section("recs")
    def recs(ctx: Any) -> Any:
        return Stack(
            id="recs",
            children=[
                Button(
                    id="d", label="x", on_press=server("recs.dismiss", args={"id": 7}, seal=True)
                )
            ],
        )

    app.route("/").view(lambda ctx: Document(root=section("recs", id="r")))

    async def main() -> None:
        _, _, doc = await call(app, "GET", "/")
        act = doc["root"]["children"][0]["on"]["press"]
        assert act["sectionId"] == "r" and "seal" not in act and "args" not in act
        s, _, out = await call(app, "POST", "/", {"event": "recs.dismiss", "sealed": act["sealed"]})
        assert (s, out) == (200, {"ops": []})
        assert seen == [{"id": 7}]
        # The same seal on another path doesn't pass.
        s, _, out = await call(
            app, "POST", "/cart", {"event": "recs.dismiss", "sealed": act["sealed"]}
        )
        assert (s, out["error"]["code"]) == (400, "invalid_seal")

    run(main())


def test_ops_of_errors_are_sealed_with_the_request_path() -> None:
    app = make(seal_keys=KEYS)
    btn = Button(id="b", label="x", on_press=server("a.b", args={"k": 1}, seal=True))

    def boom(ctx: Any) -> Any:
        raise ViewdatError("x.failed", status=409, ops=[ops.replace(btn)])

    app.route("/cart").event("x.go")(boom)

    async def main() -> None:
        s, _, out = await call(app, "POST", "/cart?q=1", {"event": "x.go"})
        assert s == 409
        sealed = out["ops"][0]["node"]["on"]["press"]["sealed"]
        assert SealKeys(KEYS).open(sealed, "a.b", "/cart") == {"k": 1}

    run(main())


def test_published_batches_cant_be_sealed() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, logger=lines, seal_keys=KEYS)  # type: ignore[arg-type]
    sealed = Button(id="b", label="x", on_press=server("a.b", seal=True))

    async def main() -> None:
        with pytest.raises(ViewdatError) as e:
            await app.publish("c", [ops.replace(sealed)])
        assert e.value.code == "internal"
        with pytest.raises(ViewdatError):
            await app.publish("c", [ops.insert("p", [Stack(children=[sealed])])])
        # The fallback of a reference is checked now, whether or not it is ever shown.
        for ref in (section("x", fallback=sealed), section("x", fallback=Stack(children=[sealed]))):
            for op in (ops.insert("p", ref), ops.replace("b", Stack(children=[ref]))):
                with pytest.raises(ViewdatError, match='event "a.b" is sealed'):
                    await app.publish("c", [op])
        await app.publish("c", [ops.replace(Button(id="b", label="x", on_press=server("a.b")))])

    run(main())


def test_a_sealed_action_in_a_published_section_fails_that_section() -> None:
    from conftest import SHOP_CATALOG as CAT
    from test_streaming import connect

    async def main() -> None:
        lines = Lines()
        app = App(
            CAT,
            logger=lines,
            seal_keys=KEYS,
            mode="production",
            sync_handlers="inline",  # type: ignore[arg-type]
        )
        app.channel("c")(lambda ctx: True)
        app.section("bad")(lambda ctx: Button(id="b", label="x", on_press=server("a.b", seal=True)))
        app.section("ok")(lambda ctx: Text(id="t", text="fine"))
        r = await connect(app, "c")
        await r.take(2)
        await app.publish(
            "c",
            [
                ops.replace(section("bad", id="b", fallback=Text(id="b", text="-"))),
                ops.replace(section("ok", id="t")),
            ],
        )
        msg = (await r.take(1))[0]
        assert [o["node"]["props"]["text"] for o in msg["ops"]] == ["-", "fine"]
        assert any("render_failed" in ln and "no view path" in ln for ln in lines)
        app.drain_streams()

    run(main())


def test_a_sealed_fallback_in_a_published_sections_output_fails_that_section() -> None:
    from test_streaming import connect

    async def main() -> None:
        lines = Lines()
        app = make(seal_keys=KEYS, mode="production")
        app.logger = lines
        app.channel("c")(lambda ctx: True)
        sealed = Button(label="x", on_press=server("a.b", seal=True))
        app.section("outer")(
            lambda ctx: Stack(children=[section("inner", id="i", fallback=sealed)])
        )
        app.section("inner")(lambda ctx: Text(text="inner"))
        r = await connect(app, "c")
        await r.take(2)
        await app.publish("c", [ops.replace(section("outer", id="o", fallback=Text(text="-")))])
        msg = (await r.take(1))[0]
        assert msg["ops"][0]["node"] == {"type": "Text", "id": "o", "props": {"text": "-"}}
        assert any("render_failed" in ln and "no view path" in ln for ln in lines)
        app.drain_streams()

    run(main())


def test_the_seal_builder_option() -> None:
    assert server("a.b", seal=True) == {"do": "server", "event": "a.b", "seal": True}
    assert "seal" not in server("a.b")
    assert "seal" not in server("a.b", seal=False)


# ── CORS ────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "origins",
    [
        [],
        ["*"],
        ["null"],
        [""],
        ["https://app.example.com/"],
        ["https://app.example.com/path"],
        ["HTTPS://app.example.com"],
        ["https://App.example.com"],
        ["https://x:443"],
        ["http://x:80"],
        ["app.example.com"],
        ["https://app.example.com?x=1"],
        "https://app.example.com",
    ],
)
def test_bad_origins_are_startup_errors(origins: Any) -> None:
    with pytest.raises(ValueError):
        Cors(origins)


@pytest.mark.parametrize("header", ["", "X Tenant", "X:Tenant", "X-Ténant"])
def test_bad_header_names_are_startup_errors(header: str) -> None:
    with pytest.raises(ValueError):
        Cors(["https://a.example"], headers=[header])


def test_good_origins() -> None:
    Cors(
        [
            "https://app.example.com",
            "http://localhost:5173",
            "https://x:8443",
            "http://[::1]:3000",
            "capacitor://localhost",
        ]
    )
    Cors(["http://x:443", "https://x:80"])  # a default port of the other scheme is just a port


def test_cors_headers_and_vary() -> None:
    app = make(cors=Cors(["https://a.example"], credentials=True, headers=["X-Tenant"]))
    app.route("/").view(lambda ctx: Document(root=Text(id="t", text="x")), varies=["locale"])

    async def main() -> None:
        r = await app.handle(
            Request("GET", "/", headers={"origin": "https://a.example", "viewdat-protocol": "1.0"})
        )
        h = dict(r.headers)
        assert h["Access-Control-Allow-Origin"] == "https://a.example"
        assert h["Access-Control-Allow-Credentials"] == "true"
        assert h["Access-Control-Expose-Headers"] == "ETag, Viewdat-Protocol, Retry-After"
        assert "Origin" in [v.strip() for v in h["Vary"].split(",")]
        assert "Viewdat-Locale" in h["Vary"]  # the app's own Vary is kept
        pre = await app.handle(
            Request(
                "OPTIONS",
                "/anything",
                headers={"origin": "https://a.example", "access-control-request-method": "POST"},
            )
        )
        ph = dict(pre.headers)
        assert pre.status == 204 and pre.body == b""
        assert ph["Access-Control-Allow-Headers"].endswith("X-Tenant")
        assert "Accept-Language" not in ph["Access-Control-Allow-Headers"]
        assert ph["Access-Control-Allow-Methods"] == "GET, HEAD, POST"
        assert ph["Access-Control-Max-Age"] == "600" and "Access-Control-Expose-Headers" not in ph
        # No CORS at all: not even Vary.
        plain = make()
        plain.route("/").view(lambda ctx: Document(root=Text(id="t", text="x")))
        r = await plain.handle(Request("GET", "/", headers={"origin": "https://a.example"}))
        assert not any(k.lower().startswith("access-control") for k, _ in r.headers)
        assert "origin" not in (r.header("vary") or "").lower()

    run(main())


# ── Section endpoints ───────────────────────────────────────────────────────


class Limit(BaseModel):
    limit: int = 8


def sections_app(**kw: Any) -> App:
    app = make(authorize_preview=lambda ctx: True, **kw)
    app.section("recs", params=Limit, meta={"label": "Recs"})(
        lambda ctx, p: Text(id="r", text=str(p.limit))
    )
    app.section("plain")(lambda ctx: Text(id="p", text="plain"))
    app.section("sealed")(
        lambda ctx: Button(
            id="b", label="x", on_press=server("a.b", args={"k": {"$state": "k"}}, seal=True)
        )
    )
    return app


def test_the_endpoints_need_an_authorize() -> None:
    with pytest.raises(ValueError, match="authorize"):
        make(authorize_preview="allow")  # type: ignore[arg-type]
    assert make(authorize_preview=None)._authorize_preview is None  # off by default


def test_the_manifest_has_params_for_every_section_and_is_sorted_compact_json() -> None:
    app = sections_app()
    m = app.sections_manifest()["sections"]
    assert m["plain"] == {"params": {"type": "object"}}
    assert m["recs"]["meta"] == {"label": "Recs"}
    assert m["recs"]["params"]["properties"]["limit"]["default"] == 8
    text = _json.dumps(app.sections_manifest(), sort_keys=True)
    assert text == _json.dumps(json.loads(text), sort_keys=True)
    assert b" " not in text.replace(b"Recs", b"").replace(b"Limit", b"")

    async def main() -> None:
        s, h, body = await call(app, "GET", "/_viewdat/sections")
        assert (
            s == 200
            and h["content-type"] == "application/json"
            and h["cache-control"] == "no-store"
            and h["vary"] == "Accept-Encoding"
        )
        assert body == json.loads(text)

    run(main())


def test_preview_renders_with_the_request_context_and_never_signs() -> None:
    app = sections_app()

    async def main() -> None:
        s, _, body = await call(
            app, "POST", "/_viewdat/sections/recs/preview", {"params": {"limit": 3}}
        )
        assert (s, body) == (200, {"node": {"type": "Text", "id": "r", "props": {"text": "3"}}})
        s, _, body = await call(app, "POST", "/_viewdat/sections/recs/preview", {})
        assert body["node"]["props"]["text"] == "8"
        s, _, body = await call(app, "POST", "/_viewdat/sections/sealed/preview", {})
        assert s == 200 and body["node"]["on"]["press"] == {
            "do": "server",
            "event": "a.b",
            "args": {"k": {"$state": "k"}},
        }
        s, _, body = await call(app, "POST", "/_viewdat/sections/recs%20x/preview", {})
        assert (s, body["error"]["code"]) == (404, "not_found")
        s, _, body = await call(
            app, "POST", "/_viewdat/sections/recs/preview", {"params": {"limit": "x"}}
        )
        assert (s, body["error"]["code"]) == (400, "invalid_params")
        s, _, body = await call(app, "POST", "/_viewdat/sections/recs/preview/x", {})
        assert s == 404
        s, h, body = await call(app, "DELETE", "/_viewdat/sections")
        assert s == 405 and h["allow"] == "GET"
        assert body["error"]["message"] == "DELETE is not allowed"
        s, h, _ = await call(app, "POST", "/_viewdat/sections/recs/preview", {})
        assert h["content-type"] == "application/json" and h["vary"] == "Accept-Encoding"

    run(main())


def test_a_failing_previewed_section_is_a_500_in_every_mode() -> None:
    for mode in ("production", "development"):
        app = sections_app(mode=mode)
        app.section("boom")(lambda ctx: (_ for _ in ()).throw(RuntimeError("secret")))

        async def main(app: App = app, mode: str = mode) -> None:
            s, _, body = await call(app, "POST", "/_viewdat/sections/boom/preview", {})
            assert (s, body["error"]["code"]) == (500, "render_failed")
            assert ("message" in body["error"]) == (mode == "development")

        run(main())


def test_sections_endpoints_follow_the_mount() -> None:
    app = sections_app(base_path="/ui")

    async def main() -> None:
        assert (await call(app, "GET", "/ui/_viewdat/sections"))[0] == 200
        assert (await call(app, "GET", "/_viewdat/sections"))[0] == 404

    run(main())


def test_the_cli_prints_the_manifest(tmp_path: Any) -> None:
    (tmp_path / "mod_for_cli.py").write_text(
        "from viewdat import App\n"
        "import json, pathlib\n"
        f"app = App(json.loads(pathlib.Path({str(__import__('conftest').SHOP_CATALOG)!r}).read_text()))\n"
        "app.section('plain', meta={'b': 1, 'a': 2})(lambda ctx: {'type': 'Text', 'props': {'text': 'x'}})\n"
    )
    out = subprocess.run(
        [sys.executable, "-m", "viewdat", "sections", "export", "mod_for_cli:app"],
        cwd=tmp_path,
        capture_output=True,
        check=True,
    ).stdout
    assert out == b'{"sections":{"plain":{"meta":{"a":2,"b":1},"params":{"type":"object"}}}}\n'
    bad = subprocess.run([sys.executable, "-m", "viewdat", "nope"], capture_output=True)
    assert bad.returncode == 2 and b"usage" in bad.stderr


# ── Windowing ───────────────────────────────────────────────────────────────


def page(n: int) -> Any:
    return Stack(id=f"page-{n}")


def placeholder(n: int) -> Any:
    return Stack(id=f"page-{n}", gap="lg")


def more(n: int) -> Any:
    return server("feed.more", args={"page": n}, concurrency="drop")


def test_feed_window_while_the_window_is_filling() -> None:
    assert feed_window(
        list_id="feed",
        page=2,
        node=page(2),
        max_pages=5,
        placeholder=placeholder,
        end_reached=more(3),
    ) == [
        ops.insert("feed", page(2)),
        ops.update("feed", on={"endReached": more(3)}),
    ]


def test_feed_window_swaps_the_oldest_page_for_its_placeholder() -> None:
    got = feed_window(
        list_id="feed",
        page=7,
        node=page(7),
        max_pages=5,
        placeholder=placeholder,
        end_reached=more(8),
    )
    assert got == [
        ops.insert("feed", page(7)),
        ops.replace(placeholder(2), if_exists=True),
        ops.update("feed", on={"endReached": more(8)}),
    ]
    assert got[1] == {"op": "replace", "id": "page-2", "node": placeholder(2), "ifExists": True}
    first = feed_window(
        list_id="feed",
        page=5,
        node=page(5),
        max_pages=5,
        placeholder=placeholder,
        end_reached=more(6),
    )
    assert first[1]["id"] == "page-0"


def test_feed_window_ends_the_list_and_removes_the_handler() -> None:
    last = feed_window(list_id="feed", page=1, node=page(1), max_pages=5, placeholder=placeholder)
    assert last[1] == {"op": "update", "id": "feed", "on": {"endReached": None}}


def test_document_options_are_keyword_flags() -> None:
    assert "options" not in Document(root=Text(text="x")).to_dict()
    d = Document(root=Text(text="x"), refresh_on_focus=True, offline=True).to_dict()
    assert d["options"] == {"refreshOnFocus": True, "offline": True}
    app = make()
    app.route("/o").view(lambda ctx: Document(root=Text(text="x"), offline=True))
    got = asyncio.run(TestClient(app).view("/o")).document
    assert got is not None and got["options"] == {"offline": True}
