"""Empty views, themes, `$env`, and `$src` beyond the conformance fixtures (protocol §2.1, §3.3,
§4.4, §15; http §3.2, §10)."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from asgi_driver import request
from conftest import SHOP_CATALOG, SPEC, Lines

from viewdat import App, Document, ViewdatError, env, node, ops
from viewdat._catalog import load_catalog
from viewdat._encode import Encoder
from viewdat.testing import TestClient

CATALOGS = SPEC / "conformance" / "catalogs"
THEMED = CATALOGS / "themed.json"
RESPONSIVE = CATALOGS / "responsive.json"


def test_env_builder() -> None:
    assert env("breakpoint") == {"$env": "breakpoint"}
    assert env("breakpoint", eq="md", not_=True) == {"$env": "breakpoint", "eq": "md", "not": True}
    assert env("reducedMotion", eq=False) == {"$env": "reducedMotion", "eq": False}
    assert env("breakpoint", min="md") == {"$env": "breakpoint", "min": "md"}
    assert env("breakpoint", min="lg", not_=True) == {
        "$env": "breakpoint",
        "min": "lg",
        "not": True,
    }
    with pytest.raises(ValueError):
        env("orientation", min="md")
    with pytest.raises(ValueError):
        env("breakpoint", eq="md", min="md")


def test_dev_checks_env_min() -> None:
    e = Encoder(THEMED, mode="development")
    for bad in (
        {"$env": "orientation", "min": "md"},
        {"$env": "breakpoint", "min": "md", "eq": "md"},
        {"$env": "breakpoint", "min": 3},
    ):
        with pytest.raises(ViewdatError) as err:
            e.ops([ops.update("a", visible=bad)])
        assert err.value.code == "invalid_output"


def test_catalog_breakpoints_order() -> None:
    data = json.loads(THEMED.read_text())
    assert load_catalog(data).breakpoints == ("sm", "md", "lg")
    for bad in (["sm", "md"], ["sm", "md", "lg", "lg"], ["sm", "md", "xl"]):
        with pytest.raises(ValueError):
            load_catalog({**data, "breakpoints": bad})
    # Required with a breakpoint group, and not allowed without one.
    with pytest.raises(ValueError):
        load_catalog({k: v for k, v in data.items() if k != "breakpoints"})
    no_group = {**data, "tokens": {k: v for k, v in data["tokens"].items() if k != "breakpoint"}}
    with pytest.raises(ValueError):
        load_catalog(no_group)
    del no_group["breakpoints"]
    assert load_catalog(no_group).breakpoints == ()


def test_breakpoint_map_keeps_unknown_shapes_and_references() -> None:
    e = Encoder(RESPONSIVE, version=1, mode="production", logger=Lines())
    # A state reference in place of the whole map is sent as is; so is a map without `base`
    # (not a map: it's left to validation).
    for gap in ({"$state": "g"}, {"md": "xl"}):
        out = e.node(node("Stack", props={"gap": gap}))
        assert out is not None and out["props"] == {"gap": gap}


def test_theme_op_and_document() -> None:
    assert ops.theme("brand@7") == {"op": "theme", "theme": "brand@7"}
    assert ops.theme(None) == {"op": "theme", "theme": None}
    assert Document(root=node("Text"), theme="a").to_dict()["theme"] == "a"
    assert "theme" not in Document(root=node("Text")).to_dict()


def test_dev_checks_env_everywhere_values_may_appear() -> None:
    e = Encoder(mode="development")
    for bad in (
        ops.set_state({"x": {"nested": [env("colorScheme", eq="sepia")]}}),
        ops.update("a", props={"p": env("nope")}),
        ops.update("a", visible=env("orientation", eq=1)),
    ):
        with pytest.raises(ViewdatError) as err:
            e.ops([bad])
        assert err.value.code == "invalid_output"
    # $literal contents are data, not references.
    e.ops([ops.set_state({"x": {"$literal": {"$env": "nope"}}})])
    # Production checks nothing.
    Encoder(mode="production").ops([ops.update("a", props={"p": env("nope")})])


def test_dev_checks_theme_ids() -> None:
    with pytest.raises(ViewdatError):
        Encoder(mode="development").ops([ops.theme("has space")])
    assert Encoder(mode="production").ops([ops.theme("has space")])


def test_empty_view_through_the_harness() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.route("/none").view(lambda ctx: None)
    h = TestClient(app)

    async def go() -> tuple[Any, Any]:
        return await h.view("/none"), await h.progressive("/none")

    view, prog = asyncio.run(go())
    assert (view.status, view.document, prog.status, prog.lines) == (204, None, 204, [])


def test_themes_resolver_is_registered_once_and_may_be_async() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())

    @app.themes
    async def themes(ctx: Any, id: str) -> Any:
        assert ctx.user is None
        return {"tokens": {}, "dark": {}, "fonts": {}} if id == "empty" else None

    with pytest.raises(ValueError):
        app.themes(lambda ctx, id: None)

    async def go() -> tuple[int, bytes]:
        ex = await request(app.asgi(), "GET", "/_viewdat/themes/empty")
        await ex.done()
        return ex.status, b"".join(ex.chunks)

    assert asyncio.run(go()) == (200, b"{}")


def test_production_never_stamps_src_and_dev_drops_stale_ones() -> None:
    src = {"path": "/", "root": node("Stack", children=[{"section": "s"}])}
    for mode, want in (("production", False), ("development", True)):
        app = App(SHOP_CATALOG, mode=mode, logger=Lines())  # type: ignore[arg-type]
        app.section("s")(lambda ctx: {**node("Text", props={"text": "a"}), "$src": {"stale": 1}})
        out = asyncio.run(TestClient(app).expand(src))
        enc = Encoder(SHOP_CATALOG, mode=mode, src=want).document(out)  # type: ignore[arg-type]
        child = enc["root"]["children"][0]
        assert ("$src" in child) is want
        if want:
            assert child["$src"] == {"section": "s", "path": "root.children.0"}


def test_root_op_builder() -> None:
    assert ops.root(None) == {"op": "root", "node": None}
    assert ops.root(node("Text", id="a"), animate=False) == {
        "op": "root",
        "node": {"type": "Text", "id": "a"},
    }
    assert ops.root(node("Text"), animate="fade")["animate"] == "fade"
    assert "root" in Document(root=None).to_dict()


def test_root_op_is_encoded_like_replace() -> None:
    from shop_components import Carousel, Text

    e = Encoder(SHOP_CATALOG, version=13, mode="production", logger=Lines())
    out = e.ops(
        [
            ops.root(Carousel(id="c")),  # too new, no fallback: dropped like replace
            {"op": "root", "node": None, "ifExists": True, "animate": False},
            ops.root(Text(text="x"), animate=True),
        ]
    )
    assert out == [
        {"op": "root", "node": None},
        {"op": "root", "node": {"type": "Text", "props": {"text": "x"}}, "animate": True},
    ]
    # Allowed in optimistic.
    act = Encoder(mode="development").action(
        {"do": "server", "event": "x", "optimistic": [ops.root(None)]}
    )
    assert act is not None and act["optimistic"] == [{"op": "root", "node": None}]


def test_root_op_expands_sections_and_keeps_null() -> None:
    from shop_components import Text

    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.section("banner")(lambda ctx: Text(text="Sale"))

    @app.route("/x").event("x.go")
    def go(ctx: Any) -> Any:
        return [
            ops.root({"section": "banner", "id": "flash"}),
            ops.root({"section": "missing"}),
            ops.root(None),
        ]

    assert asyncio.run(TestClient(app).event("/x", "x.go")) == [
        {"op": "root", "node": {"type": "Text", "id": "flash", "props": {"text": "Sale"}}},
        {"op": "root", "node": None},
    ]


def test_empty_documents_over_http() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines())
    app.route("/none").view(lambda ctx: None)
    app.route("/bare").view(lambda ctx: Document(root=None))
    app.route("/live").view(lambda ctx: Document(root=None, channels=["a"]))
    app.route("/moved").view(lambda ctx: Document(root=None, path="/other"))
    h = TestClient(app)

    async def go() -> list[Any]:
        return [await h.view(p) for p in ("/none", "/bare", "/live", "/moved", "/bare?q=1")] + [
            await h.progressive("/bare"),
            await h.progressive("/live"),
        ]

    none, bare, live, moved, query, pbare, plive = asyncio.run(go())
    assert (none.status, bare.status, bare.document, query.status) == (204, 204, None, 204)
    assert bare.etag == none.etag
    assert (live.status, live.document) == (
        200,
        {"viewdat": "1.0", "path": "/live", "root": None, "channels": ["a"]},
    )
    assert live.etag != none.etag
    assert live.find("x") is None
    assert (moved.status, moved.document["path"]) == (200, "/other")  # type: ignore[index]
    assert (pbare.status, pbare.lines, plive.status) == (204, [], 200)
