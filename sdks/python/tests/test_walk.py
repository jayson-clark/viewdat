"""The shared tree walk (``_walk.py``)."""

from __future__ import annotations

import asyncio
from typing import Any

from viewdat import defer, section
from viewdat._walk import below, find_node, map_children, map_children_async, walk


def n(id: str, **fields: Any) -> dict[str, Any]:
    return {"type": "Box", "id": id, **fields}


TREE = n(
    "root",
    fallback=n("fallback", children=[n("deep")]),
    slots={"b": [n("b1")], "a": [n("a1"), n("a2")]},
    children=[
        section("s", id="ref", fallback=n("ref-fallback")),
        defer("later", n("later"), lambda: None),
        n("child"),
    ],
)


def test_walks_nodes_in_document_order() -> None:
    order = ["root", "ref-fallback", "child", "a1", "a2", "b1", "fallback", "deep"]
    assert [x["id"] for x in walk(TREE)] == order
    assert [x.get("id") for x in below(TREE)] == [
        "ref", None, "child", "a1", "a2", "b1", "fallback",
    ]  # fmt: skip
    assert list(walk(None)) == [] and list(walk({"section": "s"})) == []


def test_finds_the_first_node_with_an_id() -> None:
    first = n("twice")
    tree = n("root", children=[n("a", children=[first]), n("twice")])
    assert find_node(tree, "twice") is first
    assert find_node(tree, "root") is tree
    assert find_node(tree, "none") is None


def test_maps_what_is_in_a_node_and_shares_what_stays_the_same() -> None:
    kept, changed = n("kept"), n("changed")
    tree = n("root", children=[kept], slots={"a": [kept, changed], "b": [kept]}, visible=None)

    def rename(s: Any) -> Any:
        return n("new") if s is changed else s

    assert map_children(tree, lambda s: s) is tree
    out = map_children(tree, rename)
    assert out == {**tree, "slots": {"a": [kept, n("new")], "b": [kept]}}
    assert out["children"] is tree["children"] and out["slots"]["b"] is tree["slots"]["b"]
    assert tree["slots"]["a"] == [kept, changed]


def test_the_async_map_drops_entries_that_become_none() -> None:
    gone, kept = n("gone"), n("kept")
    tree = n("root", children=[gone, kept], slots={"a": [gone]}, fallback=gone, visible=None)

    async def drop(s: Any) -> Any:
        return None if s is gone else s

    async def same(s: Any) -> Any:
        return s

    out = asyncio.run(map_children_async(tree, drop))
    assert out == {
        "type": "Box",
        "id": "root",
        "children": [kept],
        "slots": {"a": []},
        "visible": None,
    }
    assert asyncio.run(map_children_async(tree, same)) is tree
