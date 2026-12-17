"""spec/conformance/fixtures/remote: rewriting a platform's output (sections §8.2) and reading a
forwarded event's sectionId (§8.3)."""

from __future__ import annotations

import pytest
from conftest import load_fixtures

from viewdat import ViewdatError
from viewdat._jcs import jcs
from viewdat.remote import Rewriter, parse_envelope

FIXTURES = load_fixtures("remote")


@pytest.mark.parametrize("name", sorted(FIXTURES))
def test_remote(name: str) -> None:
    fx = FIXTURES[name]
    if "envelopes" in fx:
        for e in fx["envelopes"]:
            if "error" in e:
                with pytest.raises(ViewdatError) as info:
                    parse_envelope(e["sectionId"])
                assert info.value.code == e["error"], e["sectionId"]
            else:
                path, sid = parse_envelope(e["sectionId"])
                got = {"path": path} if sid is None else {"path": path, "sectionId": sid}
                assert got == e["expect"], e["sectionId"]
        return
    rw = Rewriter(fx["namespace"], fx["path"])
    if "document" in fx:
        got = rw.document(fx["document"])
    elif "ops" in fx:
        got = rw.ops(fx["ops"])
    else:
        got = [rw.action(a) for a in fx["actions"]]
    assert jcs(got) == jcs(fx["expect"])
