"""spec/conformance/fixtures/args: event args validated in development mode, strictly (no type
coercion). Each fixture's shape is built natively as a pydantic model and registered as the
args type of a real event handler."""

from __future__ import annotations

import asyncio
from typing import Annotated, Any, Literal

import pytest
from conftest import SHOP_CATALOG, load_fixtures
from pydantic import BaseModel, Field, StringConstraints

from viewdat import App, ViewdatError
from viewdat.testing import TestClient

FIXTURES = load_fixtures("args")


class Item(BaseModel):
    sku: Annotated[str, StringConstraints(pattern=r"^[A-Z]+$")]
    qty: Annotated[int, Field(ge=1)]
    # Optional but not nullable: absent is fine, null isn't (the default isn't validated).
    note: Annotated[str, StringConstraints(max_length=10)] = None  # type: ignore[assignment]


class Range(BaseModel):
    min: float
    max: float


class Filter(BaseModel):
    # The fixture doesn't spell out the enum; "name" is valid, "date" and "Price" aren't.
    tags: Annotated[list[str], Field(min_length=1, max_length=3)]
    sort: Literal["name", "price"] | None = None
    range: Range | None = None
    exact: bool | None = None


class Limit(BaseModel):
    limit: Annotated[int, Field(ge=1, le=24)]


SHAPES: dict[str, type[BaseModel]] = {"Item": Item, "Filter": Filter, "Limit": Limit}


def test_every_shape_is_built() -> None:
    assert {fx["shape"] for fx in FIXTURES.values()} <= set(SHAPES)


def _cases() -> list[tuple[str, dict[str, Any]]]:
    return [(n, c) for n, fx in FIXTURES.items() for c in fx["cases"]]


@pytest.mark.parametrize(
    ("fixture", "case"), _cases(), ids=lambda v: v if isinstance(v, str) else v["name"]
)
def test_args(fixture: str, case: dict[str, Any]) -> None:
    shape = SHAPES[FIXTURES[fixture]["shape"]]
    app = App(SHOP_CATALOG, mode="development")  # type: ignore[arg-type]
    seen: list[Any] = []

    def do(ctx: Any, args: Any) -> list[Any]:
        seen.append(args)
        return []

    do.__annotations__["args"] = shape  # the type under test
    app.route("/x").event("x.do")(do)

    if case["valid"]:
        assert asyncio.run(TestClient(app).event("/x", "x.do", args=case["args"])) == []
        assert len(seen) == 1
    else:
        with pytest.raises(ViewdatError) as e:
            asyncio.run(TestClient(app).event("/x", "x.do", args=case["args"]))
        assert e.value.status == 400 and e.value.code == "invalid_args"
        assert not seen
