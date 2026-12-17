"""Section expansion, mirroring sdks/typescript/test/expand.test.tsx."""

from __future__ import annotations

import asyncio

import pytest
from conftest import SHOP_CATALOG, Lines
from pydantic import BaseModel
from shop_components import Button, Stack, Text

from viewdat import App, Document, Request, ViewdatError, ops, section, server
from viewdat._encode import canonicalize
from viewdat.testing import TestClient


class N(BaseModel):
    n: int


class Limit(BaseModel):
    limit: int = 8


class Sku(BaseModel):
    sku: str


def test_expands_siblings_concurrently_and_keeps_their_order() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines())
    started: list[str] = []

    async def main() -> None:
        gate = asyncio.Event()

        @app.section("slow")
        async def slow(ctx, p: N):
            started.append(f"slow{p.n}")
            await gate.wait()
            return Text(text=f"slow{p.n}")

        task = asyncio.ensure_future(
            TestClient(app).expand(
                {
                    "path": "/",
                    "root": Stack(
                        children=[
                            section("slow", {"n": 1}),
                            section("slow", {"n": 2}),
                            Text(text="static"),
                        ]
                    ),
                }
            )
        )
        for _ in range(5):
            await asyncio.sleep(0)
        assert started == ["slow1", "slow2"]  # both started before either finished
        gate.set()
        doc = canonicalize(await task, "Document")
        assert [c["props"]["text"] for c in doc["root"]["children"]] == ["slow1", "slow2", "static"]

    asyncio.run(main())


def test_validates_params_applies_defaults_and_reports_invalid_params() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines())

    @app.section("recs")
    def recs(ctx, p: Limit):
        return Text(text=f"limit {p.limit}")

    ok = asyncio.run(
        TestClient(app).expand({"path": "/", "root": Stack(children=[section("recs")])})
    )
    assert ok["root"]["children"][0]["props"]["text"] == "limit 8"
    with pytest.raises(ViewdatError) as e:
        asyncio.run(
            TestClient(app).expand(
                {"path": "/", "root": Stack(children=[section("recs", {"limit": "x"})])}
            )
        )
    assert e.value.code == "invalid_params"


def test_warns_in_development_when_the_output_id_wins() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="development", logger=lines)
    app.section("badge")(lambda ctx: Text(id="inner", text="x"))
    asyncio.run(
        TestClient(app).expand(
            {"path": "/", "root": Stack(children=[section("badge", id="outer")])}
        )
    )
    assert '"inner" wins' in "\n".join(lines) and '"outer" was ignored' in "\n".join(lines)


def test_section_id_ctx_section_and_nested_stamping() -> None:
    app = App(SHOP_CATALOG, mode="production")

    @app.section("row")
    def row(ctx, p: Sku):
        return Button(
            id=f"{ctx.section_id}-{p.sku}",
            label="Dismiss",
            on_press=server("recs.dismiss", args={"sku": p.sku}),
        )

    @app.section("recs")
    async def recs(ctx):
        return Stack(children=[await ctx.section("row", {"sku": "A"})])

    doc = asyncio.run(
        TestClient(app).expand(
            Document(path="/", root=Stack(id="root", children=[section("recs", id="home-recs")]))
        )
    )
    assert canonicalize(doc, "Document")["root"]["children"][0] == {
        "type": "Stack",
        "id": "home-recs",
        "children": [
            {
                "type": "Button",
                "id": "home-recs-A",
                "props": {"label": "Dismiss"},
                "on": {
                    "press": {
                        "do": "server",
                        "event": "recs.dismiss",
                        "args": {"sku": "A"},
                        "sectionId": "home-recs",
                    }
                },
            }
        ],
    }


def test_does_not_mutate_shared_section_output() -> None:
    shared = Button(label="Go", on_press=server("go"))
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.section("go")(lambda ctx: shared)
    asyncio.run(
        TestClient(app).expand(
            {"path": "/", "root": Stack(children=[section("go", id="a"), section("go", id="b")])}
        )
    )
    assert shared == {
        "type": "Button",
        "props": {"label": "Go"},
        "on": {"press": {"do": "server", "event": "go"}},
    }


def test_returns_the_source_unchanged_when_it_has_no_references() -> None:
    app = App(SHOP_CATALOG)
    root = Stack(children=[Text(text="a"), Text(text="b")])
    out = asyncio.run(TestClient(app).expand({"path": "/", "root": root}))
    assert out["root"] is root


def test_expands_references_in_event_ops_and_drops_ops_whose_node_failed() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)
    app.section("total")(lambda ctx: Text(text="$8"))

    @app.route("/cart").event("cart.x")
    def x(ctx):
        return [
            ops.replace({"section": "total", "id": "total"}),
            ops.replace({"section": "missing", "id": "gone"}),
            ops.insert("list", [section("missing"), section("total")]),
            ops.insert("list", section("missing")),
        ]

    assert asyncio.run(TestClient(app).event("/cart", "cart.x")) == [
        {
            "op": "replace",
            "id": "total",
            "node": {"type": "Text", "id": "total", "props": {"text": "$8"}},
        },
        {"op": "insert", "parent": "list", "nodes": [{"type": "Text", "props": {"text": "$8"}}]},
    ]
    assert len([line for line in lines if "unknown_section" in line]) == 3


def test_sections_manifest() -> None:
    app = App(SHOP_CATALOG)

    @app.section("recs", meta={"label": "Recommended"})
    def recs(ctx, p: Limit):
        return Text(text="")

    m = app.sections_manifest()["sections"]["recs"]
    assert m["meta"] == {"label": "Recommended"}
    assert m["params"]["properties"]["limit"]["default"] == 8


#: One reference object shared by every request.
SHARED_ROOT = {"section": "flaky"}


def test_a_shared_reference_that_had_nothing_to_show_can_fail_the_next_time() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    calls = [0]

    @app.section("flaky")
    def flaky(ctx):
        calls[0] += 1
        if calls[0] == 1:
            return None
        raise RuntimeError("down")

    app.route("/").view()(lambda ctx: {"root": SHARED_ROOT})

    async def run() -> list[int]:
        out = []
        for _ in range(2):
            res = await app.handle(Request("GET", "/", headers={"Viewdat-Protocol": "1.0"}))
            out.append(res.status)
        return out

    # Nothing to show empties the view; a failure of the same reference is a failure.
    assert asyncio.run(run()) == [204, 500]


def test_ctx_section_refuses_a_section_whose_output_shows_nothing() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.section("empty")(lambda ctx: None)
    app.section("outer")(lambda ctx: {"section": "empty"})

    @app.route("/").view()
    async def view(ctx):
        try:
            await ctx.section("outer")
        except ViewdatError as e:
            return {"root": Text(text=e.code)}
        return {"root": Text(text="shown")}

    doc = asyncio.run(TestClient(app).view("/"))
    assert doc.document is not None
    assert doc.document["root"]["props"]["text"] == "render_failed"


def test_a_section_with_nothing_to_show_in_a_list_or_fallback_is_left_out() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.section("empty")(lambda ctx: None)
    app.section("outer")(lambda ctx: {"section": "empty"})
    root = Stack(children=[section("outer"), Text(text="b")])
    out = asyncio.run(TestClient(app).expand({"path": "/", "root": root}))
    assert out["root"]["children"] == [{"type": "Text", "props": {"text": "b"}}]
