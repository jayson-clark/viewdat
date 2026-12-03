from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import pytest

REPO = Path(__file__).resolve().parents[3]
SPEC = REPO / "spec"
FIXTURES = SPEC / "conformance" / "fixtures"
SHOP_CATALOG = Path(__file__).parent / "fixtures" / "shop.catalog.json"

# Outside the monorepo (an unpacked source tree), the conformance fixtures aren't there: skip
# their runners instead of failing.
if not FIXTURES.is_dir():
    collect_ignore_glob = ["test_conformance_*.py"]


def load_fixtures(kind: str) -> dict[str, Any]:
    """Every fixture of a kind, by file name, read from the repo's spec directory. A file
    holding an array of fixtures gives ``name[0]``, ``name[1]``, ..."""
    out: dict[str, Any] = {}
    for f in sorted((FIXTURES / kind).glob("*.json")):
        data = json.loads(f.read_text())
        if isinstance(data, list):
            for i, fx in enumerate(data):
                out[f"{f.stem}[{i}]"] = fx
        else:
            out[f.stem] = data
    return out


class Lines(list[str]):
    """A logger that records lines (stdlib Logger-compatible for what the SDK calls)."""

    def info(self, msg: str, *args: Any, **kw: Any) -> None:
        pass

    def warning(self, msg: str, *args: Any, **kw: Any) -> None:
        self.append(f"warn: {msg}")

    def error(self, msg: str, *args: Any, **kw: Any) -> None:
        self.append(f"error: {msg}")


@pytest.fixture
def lines() -> Lines:
    return Lines()


@pytest.fixture(autouse=True)
def _quiet_viewdat_logger() -> None:
    logging.getLogger("viewdat").setLevel(logging.CRITICAL)


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"
