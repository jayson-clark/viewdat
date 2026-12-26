"""The section manifest and previews (sections §6)."""

from __future__ import annotations

import json
import subprocess
import sys
from typing import Any

import pytest
from helpers import call, run, shop_app
from pydantic import BaseModel
from shop_components import Button, Text

from viewdat import App, _json, server


class Limit(BaseModel):
    limit: int = 8


def sections_app(**kw: Any) -> App:
    app = shop_app(authorize_preview=lambda ctx: True, **kw)
    app.section("recs", params=Limit, meta={"label": "Recs"})(
        lambda ctx, p: Text(id="r", text=str(p.limit))
    )
    app.section("plain")(lambda ctx: Text(id="p", text="plain"))
    app.section("sealed")(
        lambda ctx: Button(
            id="b", label="x", on_press=server("a.b", args={"k": {"$state": "k"}}, seal=True)
        )
    )
    return app


def test_the_endpoints_need_an_authorize() -> None:
    with pytest.raises(ValueError, match="authorize"):
        shop_app(authorize_preview="allow")  # type: ignore[arg-type]
    assert shop_app(authorize_preview=None)._authorize_preview is None  # off by default


def test_the_manifest_has_params_for_every_section_and_is_sorted_compact_json() -> None:
    app = sections_app()
    m = app.sections_manifest()["sections"]
    assert m["plain"] == {"params": {"type": "object"}}
    assert m["recs"]["meta"] == {"label": "Recs"}
    assert m["recs"]["params"]["properties"]["limit"]["default"] == 8
    text = _json.dumps(app.sections_manifest(), sort_keys=True)
    assert text == _json.dumps(json.loads(text), sort_keys=True)
    assert b" " not in text.replace(b"Recs", b"").replace(b"Limit", b"")

    async def main() -> None:
        s, h, body = await call(app, "GET", "/_viewdat/sections")
        assert (
            s == 200
            and h["content-type"] == "application/json"
            and h["cache-control"] == "no-store"
            and h["vary"] == "Accept-Encoding"
        )
        assert body == json.loads(text)

    run(main())


def test_preview_renders_with_the_request_context_and_never_signs() -> None:
    app = sections_app()

    async def main() -> None:
        s, _, body = await call(
            app, "POST", "/_viewdat/sections/recs/preview", {"params": {"limit": 3}}
        )
        assert (s, body) == (200, {"node": {"type": "Text", "id": "r", "props": {"text": "3"}}})
        s, _, body = await call(app, "POST", "/_viewdat/sections/recs/preview", {})
        assert body["node"]["props"]["text"] == "8"
        s, _, body = await call(app, "POST", "/_viewdat/sections/sealed/preview", {})
        assert s == 200 and body["node"]["on"]["press"] == {
            "do": "server",
            "event": "a.b",
            "args": {"k": {"$state": "k"}},
        }
        s, _, body = await call(app, "POST", "/_viewdat/sections/recs%20x/preview", {})
        assert (s, body["error"]["code"]) == (404, "not_found")
        s, _, body = await call(
            app, "POST", "/_viewdat/sections/recs/preview", {"params": {"limit": "x"}}
        )
        assert (s, body["error"]["code"]) == (400, "invalid_params")
        s, _, body = await call(app, "POST", "/_viewdat/sections/recs/preview/x", {})
        assert s == 404
        s, h, body = await call(app, "DELETE", "/_viewdat/sections")
        assert s == 405 and h["allow"] == "GET"
        assert body["error"]["message"] == "DELETE is not allowed"
        s, h, _ = await call(app, "POST", "/_viewdat/sections/recs/preview", {})
        assert h["content-type"] == "application/json" and h["vary"] == "Accept-Encoding"

    run(main())


def test_a_failing_previewed_section_is_a_500_in_every_mode() -> None:
    for mode in ("production", "development"):
        app = sections_app(mode=mode)
        app.section("boom")(lambda ctx: (_ for _ in ()).throw(RuntimeError("secret")))

        async def main(app: App = app, mode: str = mode) -> None:
            s, _, body = await call(app, "POST", "/_viewdat/sections/boom/preview", {})
            assert (s, body["error"]["code"]) == (500, "render_failed")
            assert ("message" in body["error"]) == (mode == "development")

        run(main())


def test_sections_endpoints_follow_the_mount() -> None:
    app = sections_app(base_path="/ui")

    async def main() -> None:
        assert (await call(app, "GET", "/ui/_viewdat/sections"))[0] == 200
        assert (await call(app, "GET", "/_viewdat/sections"))[0] == 404

    run(main())


def test_the_cli_prints_the_manifest(tmp_path: Any) -> None:
    (tmp_path / "mod_for_cli.py").write_text(
        "from viewdat import App\n"
        "import json, pathlib\n"
        f"app = App(json.loads(pathlib.Path({str(__import__('conftest').SHOP_CATALOG)!r}).read_text()))\n"
        "app.section('plain', meta={'b': 1, 'a': 2})(lambda ctx: {'type': 'Text', 'props': {'text': 'x'}})\n"
    )
    out = subprocess.run(
        [sys.executable, "-m", "viewdat", "sections", "export", "mod_for_cli:app"],
        cwd=tmp_path,
        capture_output=True,
        check=True,
    ).stdout
    assert out == b'{"sections":{"plain":{"meta":{"a":2,"b":1},"params":{"type":"object"}}}}\n'
    bad = subprocess.run([sys.executable, "-m", "viewdat", "nope"], capture_output=True)
    assert bad.returncode == 2 and b"usage" in bad.stderr


def test_a_document_to_preview_may_have_64_levels_of_nodes_but_not_nest_without_end() -> None:
    app = sections_app()

    def preview(levels: int) -> tuple[int, Any]:
        root: Any = {"type": "Text", "props": {"text": "x"}}
        for _ in range(levels - 1):
            root = {"type": "List", "slots": {"header": [root]}}
        body = {"document": {"path": "/", "root": root}}
        status, _, answer = run(call(app, "POST", "/_viewdat/preview", body))
        return status, answer

    assert preview(64)[0] == 200
    status, answer = preview(300)
    assert (status, answer["error"]["code"]) == (400, "invalid_request")
