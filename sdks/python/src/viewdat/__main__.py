"""``python -m viewdat sections export module:app`` prints the app's section manifest
(sections §6.1): compact JSON with the keys of every object sorted, the same bytes the
``GET /_viewdat/sections`` endpoint serves."""

from __future__ import annotations

import importlib
import sys
from typing import Any

import orjson

USAGE = "usage: python -m viewdat sections export <module>[:<attribute>]   (default attribute: app)"


def load_app(spec: str) -> Any:
    module, _, attr = spec.partition(":")
    sys.path.insert(0, "")  # the working directory, like `python -m` and `uvicorn`
    app: Any = getattr(importlib.import_module(module), attr or "app")
    return app() if callable(app) and not hasattr(app, "sections_manifest") else app


def main(argv: list[str]) -> int:
    if len(argv) != 3 or argv[:2] != ["sections", "export"]:
        print(USAGE, file=sys.stderr)
        return 2
    try:
        app = load_app(argv[2])
        out = orjson.dumps(app.sections_manifest(), option=orjson.OPT_SORT_KEYS)
    except (ImportError, AttributeError) as e:
        print(f"viewdat: can't load {argv[2]!r}: {e}", file=sys.stderr)
        return 1
    sys.stdout.buffer.write(out + b"\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
