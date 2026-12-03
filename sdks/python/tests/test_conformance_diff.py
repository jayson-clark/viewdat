"""spec/conformance/fixtures/diff: diff(before, after) must match each fixture's ops."""

from __future__ import annotations

import pytest
from conftest import load_fixtures

from viewdat import diff
from viewdat._jcs import jcs

FIXTURES = load_fixtures("diff")


@pytest.mark.parametrize("name", sorted(FIXTURES))
def test_diff(name: str) -> None:
    fx = FIXTURES[name]
    if fx.get("error"):
        with pytest.raises(ValueError):
            diff(fx["before"], fx["after"])
    else:
        assert jcs(diff(fx["before"], fx["after"])) == jcs(fx["expect"])
