"""Catalog-version checks (catalog-format §3), mirroring sdks/typescript/test/version.test.tsx."""

from __future__ import annotations

import pytest
from conftest import SHOP_CATALOG, Lines
from shop_components import Badge, Button, Carousel, List, Stack, Text, haptics_impact, toast_show

from viewdat import ViewdatError, action, ops, sequence, server, state
from viewdat._catalog import load_catalog
from viewdat._encode import Encoder


def encoder(version: int, mode: str = "production") -> tuple[Encoder, Lines]:
    lines = Lines()
    return Encoder(SHOP_CATALOG, version=version, mode=mode, logger=lines), lines  # type: ignore[arg-type]


def tree():
    return Stack(
        id="root",
        gap="md",
        children=[
            Carousel(id="new", children=[Text(text="inside")]),
            Carousel(
                id="new-fb",
                fallback=Text(text="Update the app", lines=2),
                children=[Text(text="inside")],
            ),
            Text(id="t", text="hi", lines=2, tone="info"),
            Button(
                id="b",
                label="Go",
                busy=state("busy"),
                on_press=server("go"),
                on_long_press=server("more"),
            ),
            List(id="l", slots={"header": Text(text="h"), "footer": Text(text="f")}),
            Button(
                id="h",
                label="Like",
                on_press=sequence(
                    haptics_impact(style="light"),
                    toast_show(text="Liked", tone="info"),
                    server("like"),
                ),
            ),
            Button(id="h2", label="Buzz", on_press=haptics_impact(style="heavy")),
        ],
    )


def test_passes_everything_at_the_servers_version() -> None:
    e, lines = encoder(15)
    doc = e.document({"path": "/", "root": tree()})
    assert '"Carousel"' in repr(doc).replace("'", '"')
    assert lines == []


def test_strips_what_is_too_new_in_production_in_one_pass_and_logs_once() -> None:
    e, lines = encoder(5)
    doc = e.document({"path": "/", "root": tree()})
    assert doc["root"] == {
        "type": "Stack",
        "id": "root",
        "props": {"gap": "md"},
        "children": [
            {
                "type": "Carousel",
                "id": "new-fb",
                "children": [{"type": "Text", "props": {"text": "inside"}}],
                "fallback": {"type": "Text", "props": {"text": "Update the app"}},
            },
            {"type": "Text", "id": "t", "props": {"text": "hi"}},
            {
                "type": "Button",
                "id": "b",
                "props": {"label": "Go"},
                "on": {"press": {"do": "server", "event": "go"}},
            },
            {
                "type": "List",
                "id": "l",
                "slots": {"header": [{"type": "Text", "props": {"text": "h"}}]},
            },
            {
                "type": "Button",
                "id": "h",
                "props": {"label": "Like"},
                "on": {
                    "press": {
                        "do": "sequence",
                        "actions": [
                            {"do": "toast.show", "text": "Liked"},
                            {"do": "server", "event": "like"},
                        ],
                    }
                },
            },
            {"type": "Button", "id": "h2", "props": {"label": "Buzz"}},
        ],
    }
    assert len(lines) == 1
    log = lines[0]
    for what in [
        "component Carousel needs shop@15",
        "prop Text.lines needs shop@7",
        "token tone.info needs shop@12",
        "prop Button.busy needs shop@6",
        "event Button.longPress needs shop@9",
        "slot List.footer needs shop@13",
        "app action haptics.impact needs shop@14",
    ]:
        assert what in log
    assert "(client has shop@5) at root.children[0]" in log


def test_raises_in_development_with_a_descriptive_error() -> None:
    e, _ = encoder(5, "development")
    with pytest.raises(
        ViewdatError,
        match=r"component Carousel needs shop@15 and has no valid fallback \(client has shop@5\) at root\.children\[0\]",
    ):
        e.document({"path": "/", "root": tree()})
    e2, _ = encoder(13, "development")
    with pytest.raises(ViewdatError, match=r"haptics\.impact needs shop@14"):
        e2.node(Button(label="x", on_press=haptics_impact(style="light")))
    with pytest.raises(ViewdatError, match=r'"purple" is not a tone token'):
        e2.node(Text(text="x", tone="purple"))  # type: ignore[arg-type]


def test_removes_a_node_whose_fallback_is_invalid_and_keeps_nested_valid_fallbacks() -> None:
    e, _ = encoder(5)
    assert e.node(Carousel(fallback=Carousel())) is None
    assert e.node(Carousel(fallback=Carousel(fallback=Text(text="x")))) == {
        "type": "Carousel",
        "fallback": {"type": "Carousel", "fallback": {"type": "Text", "props": {"text": "x"}}},
    }


def test_checks_ops() -> None:
    e, lines = encoder(13)
    out = e.ops(
        [
            ops.replace(Carousel(id="c")),
            ops.insert("feed", [Carousel(), Text(text="ok")], animate="scale"),
            ops.insert("feed", Carousel()),
            haptics_impact(style="light"),
            ops.update(
                "b",
                props={"label": "x"},
                on={"press": haptics_impact(style="light"), "longPress": None},
            ),
            ops.remove("x", animate="fade"),
        ]
    )
    assert out == [
        {
            "op": "insert",
            "parent": "feed",
            "nodes": [{"type": "Text", "props": {"text": "ok"}}],
            "animate": True,
        },
        {"op": "update", "id": "b", "props": {"label": "x"}, "on": {"longPress": None}},
        {"op": "remove", "id": "x", "animate": "fade"},
    ]
    assert len(lines) == 1


def test_validates_props_in_development() -> None:
    e, _ = encoder(15, "development")
    with pytest.raises(ViewdatError, match=r"Badge\.count"):
        e.node(Badge(count=1.5))  # type: ignore[arg-type]
    with pytest.raises(ViewdatError, match=r"Text\.text is required"):
        e.node({"type": "Text", "props": {}})
    with pytest.raises(ViewdatError, match="does not accept children"):
        e.node(
            {
                "type": "Text",
                "props": {"text": "x"},
                "children": [{"type": "Text", "props": {"text": "y"}}],
            }
        )
    with pytest.raises(ViewdatError, match=r"unknown prop Text\.colour"):
        e.node({"type": "Text", "props": {"text": "x", "colour": "red"}})
    with pytest.raises(ViewdatError, match='duplicate id "a"'):
        e.node(Stack(children=[Text(id="a", text="1"), Text(id="a", text="2")]))
    with pytest.raises(ViewdatError, match=r"toast\.show\.text"):
        e.node(Button(label="x", on_press=action("toast.show", {"text": 3})))
    # References are the client's to resolve: they are not validated.
    assert e.node(Badge(count=state("n"))) == {"type": "Badge", "props": {"count": {"$state": "n"}}}


def test_refuses_unexpanded_section_references_and_server_actions_in_run() -> None:
    e, _ = encoder(15)
    with pytest.raises(ViewdatError, match='unexpanded section reference "x"'):
        e.node({"section": "x"})
    with pytest.raises(ViewdatError, match="run can't dispatch a server action"):
        e.ops([{"op": "run", "action": {"do": "server", "event": "x"}}])
    nested = {"do": "sequence", "actions": [{"do": "back"}, {"do": "server", "event": "x"}]}
    with pytest.raises(ViewdatError, match="run can't dispatch a server action"):
        e.ops([{"op": "run", "action": nested}])


def test_answers_426_when_the_document_root_itself_is_too_new() -> None:
    e, _ = encoder(5)
    with pytest.raises(ViewdatError) as err:
        e.document({"path": "/", "root": Carousel()})
    assert (err.value.status, err.value.code) == (426, "upgrade_required")


def test_part_version_reads_the_parts_table() -> None:
    from viewdat._catalog import load_catalog

    cat = load_catalog(
        {
            "name": "shop",
            "version": 14,
            "minProtocol": "1.0",
            "components": {},
            "parts": {"acme-menu": {"5": 12, "7": 14}},
        }
    )
    assert cat.part_version("acme-menu") == 7
    assert cat.part_version("acme-menu", 13) == 5
    assert cat.part_version("acme-menu", 11) is None
    assert cat.part_version("std") is None


def test_a_client_catalog_is_refused():
    with pytest.raises(ValueError, match="client catalog"):
        load_catalog({"name": "shop", "version": 1, "client": True, "components": {}})
