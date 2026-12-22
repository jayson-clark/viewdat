"""Sealed args (protocol §7.3.1) beyond the conformance fixtures: keys, edge cases, and the
worked example."""

from __future__ import annotations

from typing import Any

import pytest
from conftest import SHOP_CATALOG, Lines
from helpers import call, connect, run, shop_app
from pydantic import BaseModel
from shop_components import Button, Stack, Text

from viewdat import (
    App,
    Cors,
    Document,
    Request,
    ViewdatError,
    _json,
    defer,
    ops,
    section,
    server,
)
from viewdat._seal import SealKeys, Unsealable, routed_path

SECRET = "viewdat-test-secret-0123456789abcdef0123456789"


KEYS = [("k1", SECRET)]


# ── Keys and the worked example ─────────────────────────────────────────────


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
        shop_app(seal_keys=keys)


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
    app = shop_app()
    with pytest.raises(ValueError, match="seal_keys"):
        app.route("/x").event("x.go", sealed=True)(lambda ctx: [])
    with pytest.raises(ValueError, match="seal_keys"):
        app.event("s.go", sealed=True)(lambda ctx: [])


def test_seal_without_keys_is_a_500_for_every_client() -> None:
    app = shop_app()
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


@pytest.mark.parametrize(
    ("header", "gets_seal"),
    [("1.0", True), (None, True), ("1.10", True), ("1.9", True)],
)
def test_clients_are_sealed_for_by_minor_as_an_integer(header: str | None, gets_seal: bool) -> None:
    app = shop_app(seal_keys=KEYS)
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
    app = shop_app(seal_keys=KEYS)
    btn = Button(id="b", label="x", on_press=server("a.b", seal=True))
    app.route("/plain").view(lambda ctx: Document(root=Text(text="x")))
    app.route("/bad").view(lambda ctx: Document(path="/caf%E9", root=btn))

    async def main() -> None:
        assert (await app.handle(Request("GET", "/plain"))).status == 200
        assert (await app.handle(Request("GET", "/bad"))).status == 500

    run(main())


def test_the_seal_builder_option() -> None:
    assert server("a.b", seal=True) == {"do": "server", "event": "a.b", "seal": True}
    assert "seal" not in server("a.b")
    assert "seal" not in server("a.b", seal=False)


# ── Verification ────────────────────────────────────────────────────────────


class Args(BaseModel):
    sku: str
    qty: int


def sealed_app(**kw: Any) -> tuple[App, list[Any]]:
    seen: list[Any] = []
    app = shop_app(seal_keys=KEYS, **kw)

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
    app = shop_app(seal_keys=KEYS)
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
    app = shop_app(seal_keys=KEYS)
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


# ── Published batches ───────────────────────────────────────────────────────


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


def test_a_sealed_action_in_a_deferred_part_of_a_published_section_fails_that_part() -> None:
    async def main() -> None:
        lines = Lines()
        app = shop_app(seal_keys=KEYS, mode="production")
        app.logger = lines
        app.channel("c")(lambda ctx: True)
        sealed = Button(label="x", on_press=server("a.b", seal=True))

        def part(did: str, fallback: Any = None) -> Any:
            return defer(did, Text(text="..."), lambda: sealed, fallback=fallback)

        app.section("parts")(
            lambda ctx: Stack(children=[part("one", Text(text="fb")), part("two"), Text(text="t")])
        )
        app.section("twice")(lambda ctx: Stack(children=[part("three", sealed)]))
        r = await connect(app, "c")
        await r.take(2)
        batch = [
            ops.replace(section("parts", id="p")),
            # The part's fallback seals too: the section fails.
            ops.replace(section("twice", id="s", fallback=Text(text="section"))),
        ]
        await app.publish("c", batch)
        parts, twice = (o["node"] for o in (await r.take(1))[0]["ops"])
        assert parts["children"] == [
            {"type": "Text", "id": "one", "props": {"text": "fb"}},
            {"type": "Text", "props": {"text": "t"}},
        ]
        assert twice == {"type": "Text", "id": "s", "props": {"text": "section"}}
        for did in ("one", "two"):
            assert any(f'defer "{did}"' in ln and "no view path" in ln for ln in lines)
        app.drain_streams()

    run(main())


def test_a_sealed_fallback_in_a_published_sections_output_fails_that_section() -> None:
    async def main() -> None:
        lines = Lines()
        app = shop_app(seal_keys=KEYS, mode="production")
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
