"""viewdat._json keeps what orjson did where the standard library differs (see _json.py)."""

from __future__ import annotations

import dataclasses
import datetime
import enum
import uuid

import pytest

from viewdat import _json


def test_dumps_is_compact_utf8_and_sorts_keys_on_request() -> None:
    assert _json.dumps({"b": [1, 2.5, None], "a": "é ✓"}) == '{"b":[1,2.5,null],"a":"é ✓"}'.encode()
    assert (
        _json.dumps({"b": 1, "a": {"d": 2, "c": 3}}, sort_keys=True) == b'{"a":{"c":3,"d":2},"b":1}'
    )


def test_dumps_writes_nan_and_the_infinities_as_null() -> None:
    value = {"x": [1.0, float("nan"), float("inf")], "y": (float("-inf"),)}
    assert _json.dumps(value) == b'{"x":[1.0,null,null],"y":[null]}'


def test_dumps_refuses_a_lone_surrogate_and_what_json_has_no_type_for() -> None:
    with pytest.raises(_json.JSONEncodeError):
        _json.dumps({"s": "\ud800"})
    with pytest.raises(TypeError):
        _json.dumps({"x": object()})
    loop: list[object] = []
    loop.append(loop)
    with pytest.raises(TypeError):
        _json.dumps(loop)


class Color(enum.Enum):
    RED = "red"


@dataclasses.dataclass
class Point:
    x: int
    when: datetime.date


def test_dumps_converts_what_orjson_did_natively_after_the_callers_default() -> None:
    u = uuid.UUID("12345678-1234-5678-1234-567812345678")
    when = datetime.datetime(2026, 12, 15, 9, 30, tzinfo=datetime.UTC)
    assert (
        _json.dumps([Color.RED, u, when, Point(1, datetime.date(2026, 1, 2))])
        == b'["red","12345678-1234-5678-1234-567812345678","2026-12-15T09:30:00+00:00",'
        b'{"x":1,"when":"2026-01-02"}]'
    )
    assert _json.dumps({1, 2}, default=lambda v: sorted(v)) == b"[1,2]"


def test_loads_takes_utf8_json_only() -> None:
    assert _json.loads(b'{"a":[1,"\xc3\xa9"]}') == {"a": [1, "é"]}
    assert _json.loads(memoryview(b"[1]")) == [1]
    for bad in (
        b"NaN",
        b"[Infinity]",
        b'"\xff"',  # not UTF-8
        '{"a":1}'.encode("utf-16"),  # the standard library would sniff and accept it
        b"{",
        # Deeper than the parser can go (about what a 1 MB body allows): a decode error, a 400, never
        # a RecursionError, a 500. How deep it can go depends on the Python version and the stack.
        b"[" * 500_000 + b"]" * 500_000,
    ):
        with pytest.raises(_json.JSONDecodeError):
            _json.loads(bad)
