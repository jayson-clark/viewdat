from __future__ import annotations

import asyncio

import pytest
from helpers import canonicalize, shop_app
from shop_components import CATALOG, List, Stack, Text, toast_show

from viewdat import Document, action, defer, navigate, node, ops, refresh, sequence, server, state
from viewdat._jcs import jcs
from viewdat.testing import TestClient


def test_jcs_sorts_keys_by_utf16_and_formats_numbers_like_es() -> None:
    assert (
        jcs({"b": 1, "a": [1e21, 0.1, -0.0, "é "], "€": 1, "😀": 2, "A": None})
        == '{"A":null,"a":[1e+21,0.1,0,"é "],"b":1,"€":1,"😀":2}'
    )
    for x, s in [
        (1e-7, "1e-7"),
        (123.456, "123.456"),
        (1e20, "100000000000000000000"),
        (0.001, "0.001"),
        (-5e-324, "-5e-324"),
        (2.5e25, "2.5e+25"),
        (10**22, "1e+22"),
        (3, "3"),
    ]:
        assert jcs(x) == s
    assert jcs('a\nb\u0001"\\') == '"a\\nb\\u0001\\"\\\\"'
    with pytest.raises(ValueError):
        jcs(float("nan"))


def test_node_builds_the_same_thing_as_generated_components() -> None:
    a = node(
        "Stack",
        id="s",
        props={"gap": "md"},
        children=[
            node("Text", props={"text": "a"}),
            None,
            False,
            [node("Text", props={"text": "b"})],
        ],
    )
    b = Stack(id="s", gap="md", children=[Text(text="a"), None, False, [Text(text="b")]])
    assert a == b


def test_maps_slots_and_event_props() -> None:
    n = List(
        id="l",
        slots={"header": Text(text="h"), "empty": []},
        on_end_reached=server("feed.more"),
        children=[[Text(text="1"), Text(text="2")]],
    )
    assert n == {
        "type": "List",
        "id": "l",
        "slots": {"header": [{"type": "Text", "props": {"text": "h"}}]},
        "on": {"endReached": {"do": "server", "event": "feed.more"}},
        "children": [
            {"type": "Text", "props": {"text": "1"}},
            {"type": "Text", "props": {"text": "2"}},
        ],
    }


def test_ops_replace_takes_the_id_from_the_node_or_an_explicit_id() -> None:
    assert ops.replace(Text(id="t", text="x")) == {
        "op": "replace",
        "id": "t",
        "node": {"type": "Text", "id": "t", "props": {"text": "x"}},
    }
    assert ops.replace({"section": "recs", "id": "home-recs"}) == {
        "op": "replace",
        "id": "home-recs",
        "node": {"section": "recs", "id": "home-recs"},
    }
    with pytest.raises(ValueError, match="no id"):
        ops.replace(Text(text="x"))
    with pytest.raises(ValueError, match="server action"):
        canonicalize({"ops": [server("x")]}, "Batch")


def test_canonicalizes_op_and_action_defaults() -> None:
    batch = canonicalize(
        {
            "ops": [
                ops.move("a", "b", slot="children", at="end", animate=False, if_exists=False),
                navigate("/x", replace=False, presentation="push"),
                refresh(keep=[]),
                ops.update("u", props={}, visible=True),
                sequence(
                    navigate("/y"),
                    action("toast.show", {"text": "hi"}, once=False),
                    once=True,
                ),
                ops.insert("p", Text(text="x"), at=ops.before("q")),
            ]
        },
        "Batch",
    )
    assert batch == {
        "ops": [
            {"op": "move", "id": "a", "parent": "b"},
            {"op": "run", "action": {"do": "navigate", "to": "/x"}},
            {"op": "run", "action": {"do": "refresh"}},
            {"op": "update", "id": "u", "visible": True},
            {
                "op": "run",
                "action": {
                    "do": "sequence",
                    "actions": [{"do": "navigate", "to": "/y"}, {"do": "toast.show", "text": "hi"}],
                    "once": True,
                },
            },
            {
                "op": "insert",
                "parent": "p",
                "nodes": [{"type": "Text", "props": {"text": "x"}}],
                "at": {"before": "q"},
            },
        ]
    }


def test_server_maps_snake_case_to_camel_case_and_drops_the_default_concurrency_key() -> None:
    a = server("e", concurrency_key="k", on_error=toast_show(text="x", tone="danger"), once=True)
    assert a == {
        "do": "server",
        "event": "e",
        "concurrencyKey": "k",
        "onError": {"do": "toast.show", "text": "x", "tone": "danger"},
        "once": True,
    }
    assert canonicalize(server("e", concurrency_key="e"), "Action") == {
        "do": "server",
        "event": "e",
    }


def test_state_and_rejects_text_children() -> None:
    assert state("x", eq=None) == {"$state": "x", "eq": None}
    with pytest.raises(TypeError, match="text children"):
        node("Stack", children=["hello"])  # type: ignore[list-item]


def test_generated_catalog_is_usable_as_the_app_catalog() -> None:
    from viewdat import App

    app = App(CATALOG)
    assert (app.info.name, app.info.version) == ("shop", 15)
    assert app.info.prop_since("Text", "lines") == 7


def test_sequence_takes_actions_not_a_list() -> None:
    a = navigate("/a")
    with pytest.raises(TypeError, match="unpack"):
        sequence([a, a])  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        sequence(a, "x")  # type: ignore[arg-type]
    assert sequence(a, once=True) == {"do": "sequence", "actions": [a], "once": True}
    assert sequence(*[a, a])["actions"] == [a, a]


def test_document_fields_after_root_are_keyword_only() -> None:
    from viewdat import Document

    assert Document(node("Stack"), state={"a": 1}).state == {"a": 1}
    with pytest.raises(TypeError):
        Document(node("Stack"), {"a": 1})  # type: ignore[misc]


def test_document_options_are_keyword_flags() -> None:
    assert "options" not in Document(root=Text(text="x")).to_dict()
    d = Document(root=Text(text="x"), refresh_on_focus=True, offline=True).to_dict()
    assert d["options"] == {"refreshOnFocus": True, "offline": True}
    app = shop_app()
    app.route("/o").view(lambda ctx: Document(root=Text(text="x"), offline=True))
    got = asyncio.run(TestClient(app).view("/o")).document
    assert got is not None and got["options"] == {"offline": True}


def test_defer_rejects_a_placeholder_with_another_id() -> None:
    with pytest.raises(ValueError, match='the placeholder has the id "other"'):
        defer("recs", Text(id="other", text="..."), lambda: Text(text="x"))
    defer("recs", Text(id="recs", text="..."), lambda: Text(text="x"))
    defer("recs", Text(text="..."), lambda: Text(text="x"))


def test_form_errors_sets_the_given_errors_and_clears_the_rest() -> None:
    assert ops.form_errors(
        "signup", ["email", "password", "name"], {"email": "Taken.", "name": None}
    ) == {
        "op": "setState",
        "values": {
            "signup.error.email": "Taken.",
            "signup.error.password": None,
            "signup.error.name": None,
        },
    }
    assert ops.form_errors("f", ["a", "b"]) == {
        "op": "setState",
        "values": {"f.error.a": None, "f.error.b": None},
    }
    assert ops.form_errors("f", ["a"], {"c": "x"}) == {
        "op": "setState",
        "values": {"f.error.a": None, "f.error.c": "x"},
    }
