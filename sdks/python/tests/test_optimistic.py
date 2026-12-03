"""A server action's ``optimistic`` ops (protocol §7.3.2): encoding, stamping, and sealing."""

from __future__ import annotations

import pytest

from viewdat import ViewdatError, navigate, ops, refresh, server
from viewdat._encode import Encoder
from viewdat._expand import sealed_event, stamp_node
from viewdat._types import Mode

BAD_OPS = [
    ops.meta({"title": "x"}),
    {"op": "run", "action": navigate("/x")},
    refresh(),
    ops.subscribe("c"),
    ops.unsubscribe("c"),
]


@pytest.mark.parametrize("mode", ["development", "production"])
def test_section_references_are_rejected_in_every_mode(mode: Mode) -> None:
    a = server("e", optimistic=[{"op": "replace", "id": "x", "node": {"section": "s"}}])
    with pytest.raises(ViewdatError) as ei:
        Encoder(mode=mode).action(a)
    assert ei.value.code == "invalid_output"


@pytest.mark.parametrize("op", BAD_OPS)
def test_ops_that_cant_be_taken_back_are_invalid_output(op: dict) -> None:  # type: ignore[type-arg]
    with pytest.raises(ViewdatError) as ei:
        Encoder().action(server("e", optimistic=[op]))
    assert ei.value.code == "invalid_output"


def test_the_field_is_omitted_when_absent_or_emptied() -> None:
    assert "optimistic" not in Encoder().action(server("e"))  # type: ignore[operator]
    assert "optimistic" not in Encoder().action(server("e", optimistic=[]))  # type: ignore[operator]


def test_stamping_and_seal_detection_enter_optimistic_ops() -> None:
    inner = server("in", seal=True)
    a = server("e", optimistic=[ops.update("x", on={"press": server("in")})])
    node = {"type": "Button", "on": {"press": a}}
    out = stamp_node(node, "sec")
    assert out["on"]["press"]["optimistic"][0]["on"]["press"]["sectionId"] == "sec"
    sealed = server("e", optimistic=[ops.update("x", on={"press": inner})])
    assert sealed_event(sealed) == "in"
