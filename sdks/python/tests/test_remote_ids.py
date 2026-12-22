"""A response has each of a platform's ids once, and room for only so much of its output
(sections §8.2)."""

from __future__ import annotations

from typing import Any

import pytest
from helpers import req
from remote_host import H, Platform, get, host_of, host_with, part, post

from viewdat import _json, node
from viewdat.remote import RemoteResponse
from viewdat.testing import TestClient


@pytest.mark.anyio
async def test_a_view_using_an_id_of_another_ones_shows_its_fallback() -> None:
    p = Platform()

    async def same(*_: Any) -> RemoteResponse:
        return RemoteResponse(200, {}, _json.dumps({"root": {"type": "MenuList", "id": "list"}}))

    p.transport = same
    h = host_with(p)

    @h.route("/two").view()
    def two(ctx: Any) -> Any:
        refs = [
            {"section": "menu", "params": {"store": s}, "fallback": node("Page", id=f"fb{s}")}
            for s in "56"
        ]
        return {"root": node("Page", children=refs)}

    res = await h.handle(req("GET", "/two", H))
    ids = {c["id"] for c in _json.loads(res.body)["root"]["children"]}
    assert "acme/list" in ids
    assert ids & {"fb5", "fb6"}


async def child_ids(*children: Any) -> list[Any]:
    res, doc = await get(host_of(list(children)))
    assert res.status == 200
    return [c.get("id") or len(c["children"]) for c in doc["root"]["children"]]


@pytest.mark.anyio
async def test_counts_the_ids_of_what_is_shown_not_of_what_was_loaded() -> None:
    assert await child_ids(part("twice")) == ["acme/list"]
    assert await child_ids(part("fails"), part("menu")) == ["fb-fails", "acme/list"]
    assert await child_ids(part("wraps")) == ["w"]
    # Shown inside another section, its ids are still taken.
    both = await child_ids(part("wraps"), part("menu"))
    assert len([i for i in both if i.startswith("fb-")]) == 1


@pytest.mark.anyio
async def test_a_sections_output_takes_the_id_it_replaces_and_an_events_sections_stay_apart() -> (
    None
):
    res = await post(host_of([]), {"event": "swap"})
    replaced = {"op": "replace", "id": "host", "node": {"type": "MenuList", "id": "host"}}
    assert _json.loads(res.body)["ops"] == [replaced]
    res = await post(host_of([]), {"event": "both"})
    (op,) = _json.loads(res.body)["ops"]
    ids = [n["id"] for n in op["nodes"]]
    assert len(ids) == 2 and ids.count("acme/list") == 1


async def sent(event: str) -> Any:
    return _json.loads((await post(host_of([]), {"event": event})).body)["ops"]


@pytest.mark.anyio
async def test_a_replaced_nodes_id_counts_as_the_one_it_is_given() -> None:
    # Its own child has the id already.
    fallback = {"type": "Page", "id": "acme/list"}
    assert await sent("swapNested") == [{"op": "replace", "id": "acme/list", "node": fallback}]
    # The only id of both is their root's, which they lose.
    assert [o["node"] for o in await sent("swapTwo")] == [
        {"type": "MenuList", "id": "a"},
        {"type": "MenuList", "id": "b"},
    ]
    host = {"type": "MenuList", "id": "host"}
    assert await sent("swapDirectly") == [{"op": "replace", "id": "host", "node": host}]
    # An output without an id gets it too.
    assert await sent("swapChild") == [{"op": "replace", "id": "acme/list", "node": fallback}]
    (op,) = await sent("swapChildDirectly")
    assert op["node"] == {**fallback, "children": [{"type": "MenuList"}]}


@pytest.mark.anyio
async def test_a_deferred_node_put_in_place_of_another_gets_its_id() -> None:
    shown = {"op": "replace", "id": "host", "node": {"type": "Page", "id": "host"}}
    assert await sent("swapDefer") == [shown]


@pytest.mark.anyio
async def test_an_id_is_free_again_when_a_later_op_takes_its_node_away() -> None:
    a, b, _, c = await sent("again")
    shown = [a["node"]["children"][0], b["node"]["children"][0], c["nodes"][0]]
    assert shown == [{"type": "MenuList", "id": "acme/list"}] * 3


@pytest.mark.anyio
async def test_an_id_a_view_or_a_handler_repeats_is_sent_once() -> None:
    first, second = {"type": "MenuList", "id": "acme/list"}, {"type": "MenuList"}
    res = await host_of([]).handle(req("GET", "/direct", H))
    doc = _json.loads(res.body)
    assert doc["root"]["children"] == [first, second]
    a, b, state = await sent("directly")
    assert (a["nodes"], b["nodes"], state["values"]) == ([first], [second], {"a": 1})


async def lines(path: str) -> list[Any]:
    return (await TestClient(host_of([])).progressive(path, headers=H)).lines


def nested(i: str) -> Any:
    return {"type": "Page", "id": i, "children": [{"type": "MenuList", "id": "acme/list"}]}


@pytest.mark.anyio
async def test_a_deferred_part_may_have_its_placeholders_ids_and_no_others() -> None:
    page, *parts = await lines("/deferred")
    assert page["root"]["children"][0] == nested("d1")
    # The part after its own placeholder has the ids; the others don't: one shows its section's
    # fallback, one stays as it is.
    replaced = [nested("d1"), {"type": "Page", "id": "d2"}]
    ops = sorted((p["ops"] for p in parts), key=lambda ops: ops[0]["id"])
    assert ops == [[{"op": "replace", "id": n["id"], "node": n}] for n in replaced]


@pytest.mark.anyio
async def test_a_part_that_isnt_shown_gives_its_ids_back() -> None:
    # The placeholder of `x1` is in a node this app version doesn't have, and what `u` renders is
    # such a node, so its fallback is shown.
    for path, shown in (("/dropped", nested("x2")), ("/unencodable", nested("u"))):
        _, *parts = await lines(path)
        op = {"op": "replace", "id": shown["id"], "node": shown}
        assert [p["ops"] for p in parts] == [[op]]


@pytest.mark.anyio
async def test_limits_what_a_pages_sections_come_to_together() -> None:
    both = await child_ids(part("menu", "/big"), part("other", "/big"))
    assert 7000 in both and any(str(i).startswith("fb-") for i in both)
    # A view that is refused takes no room.
    assert await child_ids(part("menu", "/huge"), part("other", "/big")) == ["fb-menu", 7000]
