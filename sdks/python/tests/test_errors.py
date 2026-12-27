"""What an app answers and logs when something fails."""

from __future__ import annotations

from typing import Any
from urllib.parse import quote

import pytest
from conftest import SHOP_CATALOG, Lines
from helpers import connect, req, run

from viewdat import App, Document, ViewdatError, _json


@pytest.mark.parametrize("mode", ["production", "development"])
def test_5xx_messages_only_in_development(mode: str) -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode=mode, logger=lines)  # type: ignore[arg-type]

    def boom(ctx: Any) -> Any:
        raise RuntimeError("password=hunter2 at db.internal:5432")

    app.route("/boom").view(boom)
    app.section("bad")(lambda ctx: (_ for _ in ()).throw(RuntimeError("secret")))
    app.route("/sec").view(lambda ctx: Document(root={"section": "bad"}))
    app.route("/teapot").view(
        lambda ctx: (_ for _ in ()).throw(ViewdatError("t", "short", status=418))
    )
    app.route("/503").view(
        lambda ctx: (_ for _ in ()).throw(ViewdatError("down", "x=1", status=503))
    )
    for path, status in [("/boom", 500), ("/teapot", 418), ("/503", 503)]:
        r = run(app.handle(req("GET", path)))
        err = _json.loads(r.body)["error"]
        assert r.status == status
        assert ("message" in err) == (mode == "development" or status < 500), (path, err)
    # The text is logged, with method and path.
    assert any('GET "/boom"' in ln and "hunter2" in ln for ln in lines)
    if mode == "development":
        r = run(app.handle(req("GET", "/sec")))
        assert r.status == 500 and "message" in _json.loads(r.body)["error"]


def test_event_failures_are_logged_with_the_event_name() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)
    app.route("/").event("x.go")(lambda ctx: (_ for _ in ()).throw(RuntimeError("db down")))
    r = run(app.handle(req("POST", "/", body={"event": "x.go"})))
    assert r.status == 500 and _json.loads(r.body) == {"error": {"code": "internal"}}
    assert any('POST "/" (event "x.go")' in ln and "db down" in ln for ln in lines)


def test_5xx_log_names_the_section_of_an_event() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)
    app.route("/").event("x.go")(lambda ctx: (_ for _ in ()).throw(RuntimeError("db down")))
    post = req("POST", "/", body={"event": "x.go", "sectionId": "cart"})
    assert run(app.handle(post)).status == 500
    assert any('(event "x.go" section "cart")' in ln and "db down" in ln for ln in lines)


def test_payload_too_large_message() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines(), max_body_bytes=10)
    r = run(app.handle(req("POST", "/", body=b"x" * 20)))
    assert r.status == 413
    assert _json.loads(r.body)["error"]["message"] == "request bodies are limited to 10 bytes"


def test_what_a_client_sends_cant_forge_or_fill_a_log() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)

    @app.event("x.go")
    async def go(ctx: Any) -> Any:
        raise RuntimeError("db down")

    @app.channel("*")
    async def can(ctx: Any) -> bool:
        raise RuntimeError("db down")

    forged = 'a"\n2026-12-26 CRITICAL forged\x85\u2028line'
    escaped = '"a\\"\\n2026-12-26 CRITICAL forged\\u0085\\u2028line"'

    async def main() -> None:
        for sid in (forged, "s" * 100_000):
            r = await app.handle(req("POST", "/", body={"event": "x.go", "sectionId": sid}))
            assert r.status == 500
        stream = await connect(app, quote(forged))
        await stream.take(2)
        app.drain_streams()

    run(main())
    event, long, channel = lines
    assert event == f'error: POST "/" (event "x.go" section {escaped}): internal: db down'
    assert len(long) < 300 and "s…" in long
    assert channel == f"error: channel {escaped}: authorization failed; treated as forbidden"
