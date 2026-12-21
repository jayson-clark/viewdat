"""spec/conformance/fixtures/remote: rewriting a platform's output (sections §8.2) and reading a
forwarded event's sectionId (§8.3)."""

from __future__ import annotations

import pytest
from conftest import load_fixtures

from viewdat import ViewdatError
from viewdat._jcs import jcs
from viewdat._remote import Rewriter, split_section_id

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
