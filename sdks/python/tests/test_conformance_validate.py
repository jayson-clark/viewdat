"""spec/conformance/fixtures/validate: the JSON Schemas agree with every fixture's verdict (the
schemas are what editors and other tools validate Viewdat payloads with)."""

from __future__ import annotations

import json
from typing import Any

import pytest
from conftest import SPEC, load_fixtures

jsonschema = pytest.importorskip("jsonschema")

FIXTURES = load_fixtures("validate")
SCHEMAS = {
    n: json.loads((SPEC / "schema" / f"{n}.schema.json").read_text())
    for n in ("protocol", "catalog")
}


def validator(fx: dict[str, Any]) -> Any:
    schema = SCHEMAS[fx["schema"]]
    if "def" in fx:
        schema = {"$ref": f"#/$defs/{fx['def']}", "$defs": schema["$defs"]}
    return jsonschema.Draft202012Validator(schema)


@pytest.mark.parametrize("name", sorted(FIXTURES))
def test_validate(name: str) -> None:
    fx = FIXTURES[name]
    assert validator(fx).is_valid(fx["input"]) == fx["valid"], fx["description"]
