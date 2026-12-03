"""spec/conformance/fixtures/expand, with stub sections."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from conftest import SHOP_CATALOG, Lines, load_fixtures

from viewdat import App, ViewdatError
from viewdat._encode import canonicalize
from viewdat._jcs import jcs
from viewdat.testing import TestClient

FIXTURES = load_fixtures("expand")


def stub(spec: dict[str, Any]) -> Any:
    def render(ctx: Any) -> Any:
        if "error" in spec:
            raise RuntimeError(f"stub {spec['error']}")
        return spec["output"]

    return render


@pytest.mark.parametrize("name", sorted(FIXTURES))
def test_expand(name: str) -> None:
    fx = FIXTURES[name]
    app = App(SHOP_CATALOG, mode=fx.get("mode", "production"), logger=Lines())
    for section, spec in fx["sections"].items():
        app.section(section)(stub(spec))
    run = TestClient(app).expand(fx["source"])
    if "error" in fx["expect"]:
        with pytest.raises(ViewdatError) as e:
            asyncio.run(run)
        assert e.value.code == fx["expect"]["error"]
    else:
        out = asyncio.run(run)
        assert jcs(canonicalize(out, "Document")) == jcs(fx["expect"]["document"])
