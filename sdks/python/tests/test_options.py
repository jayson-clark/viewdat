"""Mode switch, user-aware version ETags, Vary, strict validation, sync handler execution, and
the missing-jsonschema warning."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from enum import StrEnum
from typing import Any
from uuid import UUID

import pytest
from conftest import SHOP_CATALOG, Lines
from pydantic import BaseModel
from shop_components import Stack, Text

from viewdat import App, Document, Request, ViewdatError, section
from viewdat._request import Response
from viewdat.testing import TestClient

H = {"Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15"}


@dataclass
class User:
    id: str


def req(path: str, headers: dict[str, str] | None = None, method: str = "GET", body: Any = None):
    raw = None if body is None else json.dumps(body).encode()
    h = {**H, **(headers or {})}
    if raw is not None:
        h["Content-Type"] = "application/json"
    return Request(method, path, headers=h, body=raw, host="x.test")


def doc(text: str = "hi") -> Document:
    return Document(root=Stack(children=[Text(text=text)]))


# ── VIEWDAT_MODE ─────────────────────────────────────────────────────────────


def test_viewdat_mode_selects_the_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VIEWDAT_MODE", "production")
    assert App(SHOP_CATALOG).mode == "production"  # type: ignore[arg-type]
    monkeypatch.setenv("VIEWDAT_MODE", "  development\n")  # surrounding whitespace is trimmed
    assert App(SHOP_CATALOG).mode == "development"  # type: ignore[arg-type]


def test_unset_or_empty_viewdat_mode_means_production(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("VIEWDAT_MODE", raising=False)
    # VIEWDAT_ENV is not a Viewdat variable.
    monkeypatch.setenv("VIEWDAT_ENV", "development")
    assert App(SHOP_CATALOG).mode == "production"  # type: ignore[arg-type]
    monkeypatch.setenv("VIEWDAT_MODE", "   ")
    assert App(SHOP_CATALOG).mode == "production"  # type: ignore[arg-type]


@pytest.mark.parametrize("value", ["staging", "Development", "PRODUCTION", "dev"])
def test_an_unknown_viewdat_mode_raises_and_an_explicit_argument_wins(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("VIEWDAT_MODE", value)
    with pytest.raises(ValueError, match='VIEWDAT_MODE must be "development" or "production"'):
        App(SHOP_CATALOG)  # type: ignore[arg-type]
    assert App(SHOP_CATALOG, mode="development").mode == "development"  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="mode must be"):
        App(SHOP_CATALOG, mode="staging")  # type: ignore[arg-type]


def test_the_resolved_mode_is_logged_once(monkeypatch: pytest.MonkeyPatch) -> None:
    class Infos(Lines):
        def info(self, msg: str, *args: Any, **kw: Any) -> None:
            self.append(f"info: {msg}")

    monkeypatch.delenv("VIEWDAT_MODE", raising=False)
    log = Infos()
    App(SHOP_CATALOG, logger=log)  # type: ignore[arg-type]
    assert log == ["info: production mode (default)"]
    monkeypatch.setenv("VIEWDAT_MODE", "development")
    log.clear()
    App(SHOP_CATALOG, logger=log)  # type: ignore[arg-type]
    assert log == ["info: development mode (VIEWDAT_MODE)"]


# ── Version ETags and Vary ──────────────────────────────────────────────────


def etag_app(varies: list[Any] | None, uid: bool = True) -> App:
    app = App(
        SHOP_CATALOG,  # type: ignore[arg-type]
        mode="development",
        logger=Lines(),
        auth=lambda r: User(r.headers.get("authorization", "")) if uid else None,
    )
    app.route("/s").view(lambda ctx: doc(), version=lambda ctx: "v1", varies=varies)
    return app


def etag(app: App, uid: str) -> str:
    r = asyncio.run(app.handle(req("/s", {"Authorization": uid})))
    assert r.status == 200
    return r.headers["ETag"] if "ETag" in r.headers else r.header("etag")  # type: ignore[return-value]


def test_version_etags_include_the_user_by_default() -> None:
    app = etag_app(None)
    assert etag(app, "a") != etag(app, "b")
    assert etag(app, "a") == etag(app, "a")
    r = asyncio.run(app.handle(req("/s", {"Authorization": "a", "If-None-Match": etag(app, "b")})))
    assert r.status == 200


def test_version_etags_ignore_the_user_when_varies_excludes_it() -> None:
    app = etag_app(["locale"])
    assert etag(app, "a") == etag(app, "b")
    assert etag(etag_app(["locale", "user"]), "a") != etag(etag_app(["locale", "user"]), "b")


def test_version_etags_without_a_user_mix_nothing_in() -> None:
    anon = etag_app(None, uid=False)
    assert etag(anon, "a") == etag(anon, "b")
    # No user: the same tag whether `user` is listed in varies or implied by the default.
    explicit = etag_app(["locale", "timezone", "platform", "catalog", "user"], uid=False)
    assert etag(anon, "a") == etag(explicit, "a")


def test_vary_lists_the_locale_header_only_on_200_and_304() -> None:
    app = etag_app(["locale"])
    r = asyncio.run(app.handle(req("/s", {"Authorization": "a"})))
    vary = r.header("vary") or ""
    assert "Viewdat-Locale" in vary and "Accept-Language" not in vary
    r304 = asyncio.run(
        app.handle(req("/s", {"Authorization": "a", "If-None-Match": r.header("etag") or ""}))
    )
    assert r304.status == 304 and "Viewdat-Locale" in (r304.header("vary") or "")
    plain = etag_app(["catalog"])
    assert "Viewdat-Locale" not in (
        asyncio.run(plain.handle(req("/s", {"Authorization": "a"}))).header("vary") or ""
    )


# ── Strict validation ───────────────────────────────────────────────────────


class Qty(BaseModel):
    n: int


def test_event_args_and_state_are_strict() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines())  # type: ignore[arg-type]

    @app.route("/x").event("x.do", state=Qty)
    def do(ctx: Any, args: Qty) -> list[Any]:
        return []

    assert asyncio.run(TestClient(app).event("/x", "x.do", args={"n": 3}, state={"n": 1})) == []
    for kw in ({"args": {"n": "3"}, "state": {"n": 1}}, {"args": {"n": 3}, "state": {"n": "1"}}):
        with pytest.raises(ViewdatError) as e:
            asyncio.run(TestClient(app).event("/x", "x.do", **kw))
        assert e.value.status == 400


def test_section_params_are_strict() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines())  # type: ignore[arg-type]
    app.section("q", params=Qty)(lambda ctx, p: Text(text=str(p.n)))
    app.route("/a").view(lambda ctx: Document(root={"section": "q", "params": {"n": "3"}}))
    app.route("/b").view(lambda ctx: Document(root={"section": "q", "params": {"n": 3}}))
    with pytest.raises(ViewdatError):
        asyncio.run(TestClient(app).view("/a"))
    assert asyncio.run(TestClient(app).view("/b")).status == 200


def test_path_params_still_convert_from_url_strings() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines())  # type: ignore[arg-type]
    seen: list[Any] = []

    def page(ctx: Any, id: int) -> Document:
        seen.append(id)
        return doc()

    app.route("/n/:id").view(page)
    assert asyncio.run(TestClient(app).view("/n/42")).status == 200 and seen == [42]
    with pytest.raises(ViewdatError) as e:
        asyncio.run(TestClient(app).view("/n/abc"))
    assert e.value.status == 404


# ── Sync handlers ───────────────────────────────────────────────────────────


def test_sync_handlers_option_is_validated() -> None:
    with pytest.raises(ValueError, match="sync_handlers"):
        App(SHOP_CATALOG, sync_handlers="process")  # type: ignore[arg-type]
    assert App(SHOP_CATALOG).sync_handlers == "thread"  # type: ignore[arg-type]


def where_app(mode: str) -> tuple[App, dict[str, Any]]:
    app = App(SHOP_CATALOG, mode="development", logger=Lines(), sync_handlers=mode)  # type: ignore[arg-type]
    main = threading.get_ident()
    seen: dict[str, Any] = {"main": main}

    def note(key: str) -> None:
        seen[key] = threading.get_ident()

    def view(ctx: Any) -> Document:
        note("view")
        return Document(root={"section": "s"})

    def version(ctx: Any) -> str:
        note("etag")
        return "v"

    app.route("/w").view(view, version=version)

    @app.route("/aw").view
    async def aw(ctx: Any) -> Document:
        note("async_view")
        return doc()

    @app.section("s")
    def s(ctx: Any) -> Any:
        note("section")
        return Text(text="s")

    @app.route("/w").event("w.do")
    def do(ctx: Any) -> list[Any]:
        note("event")
        return []

    return app, seen


def run(app: App, path: str, event: str | None = None) -> Response:
    r = req(
        "/ui" + path, method="POST" if event else "GET", body={"event": event} if event else None
    )
    return asyncio.run(app.handle(r))


@pytest.mark.parametrize("mode", ["thread", "inline"])
def test_sync_functions_run_in_a_thread_or_inline(mode: str) -> None:
    app, seen = where_app(mode)
    app.base_path = "/ui"
    assert run(app, "/w").status == 200
    assert run(app, "/w", "w.do").status == 200
    assert run(app, "/aw").status == 200
    on_loop = mode == "inline"
    for k in ("view", "etag", "section", "event"):
        assert (seen[k] == seen["main"]) is on_loop, k
    assert seen["async_view"] == seen["main"]


@pytest.mark.parametrize("mode", ["thread", "inline"])
def test_a_sync_section_may_return_a_coroutine(mode: str) -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines(), sync_handlers=mode)  # type: ignore[arg-type]

    async def render(ctx: Any) -> Any:
        return Text(id="s", text="s")

    app.section("s")(lambda ctx: render(ctx))
    app.route("/").view(lambda ctx: Document(root=section("s")))
    assert asyncio.run(TestClient(app).view("/")).find("s") is not None


def test_a_blocking_sync_handler_does_not_block_a_concurrent_request_in_thread_mode() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines(), sync_handlers="thread")  # type: ignore[arg-type]
    started = threading.Event()

    def slow(ctx: Any) -> Document:
        started.set()
        time.sleep(0.3)
        return doc()

    app.route("/slow").view(slow)
    app.route("/fast").view(lambda ctx: doc())

    async def go() -> tuple[float, float]:
        t0 = time.perf_counter()
        slow_task = asyncio.create_task(app.handle(req("/slow")))
        while not started.is_set():
            await asyncio.sleep(0.005)
            if slow_task.done():
                break
        f0 = time.perf_counter()
        fast = await app.handle(req("/fast"))
        assert fast.status == 200
        fast_s = time.perf_counter() - f0
        await slow_task
        return fast_s, time.perf_counter() - t0

    fast_s, _ = asyncio.run(go())
    assert fast_s < 0.15  # the 0.3 s sleep ran off the event loop


# ── jsonschema warning ──────────────────────────────────────────────────────


def test_missing_jsonschema_warns_once_in_development(monkeypatch: pytest.MonkeyPatch) -> None:
    from viewdat import _validate

    monkeypatch.setattr(_validate, "_jsonschema", False)
    monkeypatch.setattr(_validate, "_warned_no_jsonschema", False)
    lines = Lines()
    app = App(SHOP_CATALOG, mode="development", logger=lines)  # type: ignore[arg-type]
    app.route("/s").view(lambda ctx: doc())
    asyncio.run(TestClient(app).view("/s"))
    asyncio.run(TestClient(app).view("/s"))
    warns = [x for x in lines if "jsonschema" in x]
    assert len(warns) == 1 and "viewdat[validate]" in warns[0]


def test_no_jsonschema_warning_in_production(monkeypatch: pytest.MonkeyPatch) -> None:
    from viewdat import _validate

    monkeypatch.setattr(_validate, "_jsonschema", False)
    monkeypatch.setattr(_validate, "_warned_no_jsonschema", False)
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)  # type: ignore[arg-type]
    app.route("/s").view(lambda ctx: doc())
    asyncio.run(TestClient(app).view("/s"))
    assert not [x for x in lines if "jsonschema" in x]


# ── Strict validation uses JSON semantics ───────────────────────────────────


class Color(StrEnum):
    RED = "red"


class Rich(BaseModel):
    when: datetime
    day: date
    id: UUID
    price: Decimal
    color: Color
    n: int


RICH = {
    "when": "2026-12-01T10:00:00Z",
    "day": "2026-12-01",
    "id": "12345678-1234-5678-1234-567812345678",
    "price": "1.50",
    "color": "red",
    "n": 3,
}


def test_json_strings_are_valid_for_rich_types_in_args_state_and_section_params() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines())  # type: ignore[arg-type]
    got: list[Any] = []

    @app.route("/x").event("x.do", state=Rich)
    def do(ctx: Any, args: Rich) -> list[Any]:
        got.extend([args, ctx.state])
        return []

    assert asyncio.run(TestClient(app).event("/x", "x.do", args=RICH, state=RICH)) == []
    assert isinstance(got[0].when, datetime) and isinstance(got[1].id, UUID)
    assert got[0].color is Color.RED and got[0].price == Decimal("1.50")
    for bad in ({**RICH, "n": "3"}, {**RICH, "color": "blue"}, {**RICH, "when": "nope"}):
        with pytest.raises(ViewdatError) as e:
            asyncio.run(TestClient(app).event("/x", "x.do", args=bad, state=RICH))
        assert e.value.status == 400

    app.section("r", params=Rich)(lambda ctx, p: Text(text=str(p.n)))
    app.route("/ok").view(lambda ctx: Document(root={"section": "r", "params": RICH}))
    app.route("/bad").view(
        lambda ctx: Document(root={"section": "r", "params": {**RICH, "n": "3"}})
    )
    assert asyncio.run(TestClient(app).view("/ok")).status == 200
    with pytest.raises(ViewdatError):
        asyncio.run(TestClient(app).view("/bad"))
