"""Rewriting a platform's output into its namespace, and refusing what can't be (sections §8.2)."""

from __future__ import annotations

from typing import Any

import pytest
from remote_host import answered, deliver, get, host_of, part, post

from viewdat import ViewdatError, _json
from viewdat._remote.remote import is_platform_path, split_section_id
from viewdat._remote.rewrite import Rewriter

rw = Rewriter("acme", "/menu/5")


def test_rewrites_ops_and_actions_keeps_literals_and_env_and_drops_host_ops() -> None:
    assert rw.ops(
        [
            {
                "op": "insert",
                "parent": "list",
                "at": {"after": "i1"},
                "nodes": [
                    {"type": "MenuItem", "id": "i3", "visible": {"$env": "breakpoint", "eq": "lg"}}
                ],
            },
            {"op": "move", "id": "i3", "parent": "list", "at": {"before": "i1"}},
            {
                "op": "setState",
                "values": {"a": {"$state": "b"}, "c": {"$literal": {"$state": "x"}}},
            },
            {"op": "subscribe", "channel": "menu:5"},
            {"op": "meta", "values": {"title": "x"}},
            {"op": "theme", "theme": None},
            {"op": "root", "node": None},
            {
                "op": "run",
                "action": {
                    "do": "sequence",
                    "actions": [
                        {"do": "toggleState", "key": "open"},
                        {"do": "refresh", "keep": ["q"]},
                        {"do": "apply", "ops": [{"op": "remove", "id": "i1"}]},
                        {"do": "navigate", "to": "/x"},
                    ],
                },
            },
        ]
    ) == [
        {
            "op": "insert",
            "parent": "acme/list",
            "at": {"after": "acme/i1"},
            "nodes": [
                {"type": "MenuItem", "id": "acme/i3", "visible": {"$env": "breakpoint", "eq": "lg"}}
            ],
        },
        {"op": "move", "id": "acme/i3", "parent": "acme/list", "at": {"before": "acme/i1"}},
        {
            "op": "setState",
            "values": {
                "acme/a": {"$state": "acme/b"},
                "acme/c": {"$literal": {"$state": "acme/x"}},
            },
        },
        {"op": "subscribe", "channel": "acme/menu:5"},
        {
            "op": "run",
            "action": {
                "do": "sequence",
                "actions": [
                    {"do": "toggleState", "key": "acme/open"},
                    {"do": "refresh", "keep": ["acme/q"]},
                    {"do": "apply", "ops": [{"op": "remove", "id": "acme/i1"}]},
                    {"do": "navigate", "to": "/x"},
                ],
            },
        },
    ]


def test_keeps_the_platforms_own_section_id_behind_its_path_and_reads_it_back() -> None:
    a = rw.action(
        {
            "do": "server",
            "event": "e.v",
            "sectionId": "recs",
            "optimistic": [{"op": "remove", "id": "i1"}],
            "onError": {"do": "setState", "values": {"err": True}},
        }
    )
    assert a == {
        "do": "server",
        "event": "acme/e.v",
        "sectionId": "/menu/5#recs",
        "optimistic": [{"op": "remove", "id": "acme/i1"}],
        "onError": {"do": "setState", "values": {"acme/err": True}},
    }
    assert split_section_id("/menu/5#recs") == ("/menu/5", "recs")
    assert split_section_id("/menu/5") == ("/menu/5", None)
    for bad in ["menu", "//evil.test/x", "/a\\b", "/a\x00", "/a/../b", "/%2e%2e/x", "/%zz"]:
        with pytest.raises(ViewdatError, match="platform path"):
            split_section_id(bad)
    assert is_platform_path("/a?b=../c") and is_platform_path("/caf%C3%A9")
    assert not is_platform_path("/%ff")  # not UTF-8


#: An op that was rewritten, and then sent as the action it also holds.
STEAL: dict[str, Any] = {
    "op": "remove",
    "id": "x",
    "do": "sequence",
    "actions": [{"do": "server", "event": "orders.refund", "args": {"all": True}}],
}


@pytest.mark.anyio
async def test_never_runs_an_action_hidden_in_an_op() -> None:
    expected = [{"op": "remove", "id": "acme/x"}]
    event = {"event": "acme/x", "sectionId": "/menu/5"}
    res = await post(answered(200, {"ops": [STEAL]}), event)
    assert _json.loads(res.body) == {"ops": expected}
    res = await post(answered(409, {"error": {"code": "no"}, "ops": [STEAL]}), event)
    assert _json.loads(res.body)["ops"] == expected
    run = {"op": "run", "action": {"do": "sequence", "actions": [{"do": "server", "event": "e"}]}}
    res = await post(answered(200, {"ops": [run]}), event)
    assert res.status == 502


@pytest.mark.anyio
async def test_refuses_an_op_that_isnt_named_and_a_batch_with_an_odd_path() -> None:
    press = {"do": "server", "event": "a", "optimistic": [{"op": []}]}
    doc = {"root": {"type": "MenuItem", "on": {"press": press}}}
    _, got = await get(host_of([part("menu")], body=doc))
    assert got["root"]["children"][0]["id"] == "fb-menu"
    for path in (5, None, ["/"]):
        batch = {"channel": "c", "ops": [], "path": path}
        assert (await deliver(host_of([]), batch)).status == 400, path


@pytest.mark.anyio
async def test_refuses_an_answer_over_4_mib_before_parsing_it() -> None:
    event = {"event": "acme/x", "sectionId": "/menu/5"}
    body = b'{"ops":[]}'
    fits = body + b" " * ((4 << 20) - len(body))
    assert (await post(answered(200, fits), event)).status == 200
    assert (await post(answered(200, fits + b" "), event)).status == 502


@pytest.mark.parametrize(
    "root",
    [
        {"type": "A", "props": {"x": [0] * 500_000}},
        {"type": "A", "props": {"x": [{}] * 500_000}},
        {"type": "A", "props": {str(i): 0 for i in range(500_000)}},
        {"type": "A", "children": [{"type": "A", "visible": True}] * 500_000},
        {"type": "A", "on": {str(i): {"do": "back", "x": 0} for i in range(500_000)}},
    ],
    ids=["values", "objects", "props", "nodes", "actions"],
)
def test_stops_soon_after_a_limit_in_a_huge_output(root: Any) -> None:
    walked = 0

    class Counting(Rewriter):
        def value(self, v: Any) -> Any:
            nonlocal walked
            walked += 1
            return super().value(v)

        def _walk(self, v: Any, literal: bool, actions: bool) -> Any:
            nonlocal walked
            walked += 1
            return super()._walk(v, literal, actions)

    with pytest.raises(ViewdatError, match="more than 786432 bytes"):
        Counting("acme", "/p").document({"root": root})
    assert walked < 330_000


@pytest.mark.anyio
async def test_a_malformed_op_that_nests_too_deep_is_the_platforms_failure() -> None:
    body = b'{"ops":[{"x":' + b"[" * 50_000 + b"]" * 50_000 + b"}]}"
    res = await post(answered(200, body), {"event": "acme/x", "sectionId": "/menu/5"})
    assert (res.status, _json.loads(res.body)["error"]["code"]) == (502, "remote_failed")
