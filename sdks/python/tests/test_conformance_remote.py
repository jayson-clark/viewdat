"""spec/conformance/fixtures/remote: rewriting a platform's output (sections §8.2) and reading a
forwarded event's sectionId (§8.3)."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from conftest import load_fixtures

from viewdat import ViewdatError
from viewdat._jcs import jcs
from viewdat._remote.remote import is_platform_path, split_section_id
from viewdat._remote.rewrite import Rewriter

FIXTURES = load_fixtures("remote")


@pytest.mark.parametrize("name", sorted(FIXTURES))
def test_remote(name: str) -> None:
    fx = FIXTURES[name]
    if "envelopes" in fx:
        for e in fx["envelopes"]:
            if "error" in e:
                with pytest.raises(ViewdatError) as info:
                    split_section_id(e["sectionId"])
                assert info.value.code == e["error"], e["sectionId"]
            else:
                path, sid = split_section_id(e["sectionId"])
                got = {"path": path} if sid is None else {"path": path, "sectionId": sid}
                assert got == e["expect"], e["sectionId"]
        return
    rw = Rewriter(fx["namespace"], fx["path"])
    if "limits" in fx:
        check_limits(fx["namespace"], fx["path"], fx["limits"])
        return
    if "refused" in fx:
        for r in fx["refused"]:
            ((kind, v),) = r.items()
            with pytest.raises(ViewdatError) as info:
                getattr(rw, kind)(v)
            assert info.value.code == "remote_failed", r
        return
    if "document" in fx:
        got = rw.document(fx["document"])
    elif "ops" in fx:
        got = rw.ops(fx["ops"])
    else:
        got = [rw.action(a) for a in fx["actions"]]
    assert jcs(got) == jcs(fx["expect"])


def check_limits(ns: str, path: str, limits: dict[str, int]) -> None:
    """At each limit the output is taken; one past it, refused."""

    def doc(**d: Any) -> Any:
        return Rewriter(ns, path).document({"root": None, **d})

    def batch(ops: list[Any]) -> Any:
        return Rewriter(ns, path).batch(ops)

    def nodes(n: int) -> list[Any]:
        return [{"type": "A"} for _ in range(n)]

    def chain(n: int) -> dict[str, Any]:
        out: dict[str, Any] = {"type": "A"}
        for _ in range(n - 1):
            out = {"type": "A", "fallback": out}
        return out

    empty = len(jcs({"root": None, "state": {f"{ns}/x": ""}, "channels": []}))
    text = limits["bytes"] - empty - 200
    names = [str(i).ljust(249, "c") for i in range(1, limits["channelBytes"] // 256)]
    cases: dict[str, Callable[[int], Any]] = {
        "nodes": lambda n: doc(root={"type": "A", "children": nodes(limits["nodes"] - 1 + n)}),
        "nodes of a batch": lambda n: batch(
            [
                {"op": "insert", "parent": "l", "nodes": nodes(limits["nodes"] - 1 + n)},
                {"op": "replace", "id": "x", "node": {"type": "A"}},
            ]
        ),
        "treeDepth": lambda n: doc(root=chain(limits["treeDepth"] + n)),
        "bytes": lambda n: doc(state={"x": "é" * 100 + "x" * (text + n)}),
        "ops": lambda n: batch([{"op": "remove", "id": "x"}] * (limits["ops"] + n)),
        "channels": lambda n: doc(channels=[f"c{i}" for i in range(limits["channels"] + n)]),
        "channels of a batch": lambda n: batch(
            [{"op": "subscribe", "channel": f"c{i}"} for i in range(limits["channels"] + n)]
        ),
        "channelBytes": lambda n: doc(channels=["0".ljust(249 + n, "c"), *names]),
    }
    for what, make in cases.items():
        make(0)
        with pytest.raises(ViewdatError) as info:
            make(1)
        assert info.value.code == "remote_failed", what
    # One channel named twice counts once.
    assert doc(channels=["c"] * (limits["channels"] + 1))["channels"] == [f"{ns}/c"]
    size = limits["pathBytes"]
    assert is_platform_path("/" + "é" * 10 + "a" * (size - 21))
    assert not is_platform_path("/" + "é" * 10 + "a" * (size - 20))
    # The path goes into every action, so a small document can't become a huge one.
    press = {"type": "A", "on": {"press": {"do": "server", "event": "a"}}}
    many = [press] * (1 + limits["bytes"] // size)
    with pytest.raises(ViewdatError, match="bytes"):
        Rewriter(ns, "/" + "a" * (size - 1)).document({"root": {"type": "A", "children": many}})
