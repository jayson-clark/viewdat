"""``feed_window``: the ops that keep a long list short."""

from __future__ import annotations

from typing import Any

from shop_components import Stack

from viewdat import feed_window, ops, server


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
