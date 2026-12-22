"""The identity of a request's user: the default, the `identity` option, and when it is computed."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import Any

import pytest
from conftest import SHOP_CATALOG, Lines
from helpers import doc, req, run
from shop_components import Text

from viewdat import App, Document, _json
from viewdat._app import IdentityError, default_identity


@dataclass
class WithId:
    id: Any


@dataclass
class NoId:
    name: str


def test_default_identity() -> None:
    u = uuid.uuid4()
    assert default_identity(WithId("u1")) == "u1"
    assert default_identity(WithId(5)) == "5"
    assert default_identity(WithId(u)) == str(u)
    assert default_identity({"sub": "auth0|x", "iat": 1}) == "auth0|x"
    assert default_identity({"id": 7, "sub": "s"}) == "7"
    assert default_identity("alice") == "alice" and default_identity(42) == "42"
    for bad in [NoId("x"), {"iat": 1}, WithId(True), WithId({"x": 1}), 1.5, object()]:
        with pytest.raises(IdentityError, match="identity"):
            default_identity(bad)


def test_default_identity_edge_cases() -> None:
    u = uuid.uuid4()
    # A non-scalar, boolean, or empty `id` falls through to `sub`, and only then raises.
    assert default_identity({"id": {"x": 1}, "sub": "s"}) == "s"
    assert default_identity({"id": True, "sub": "s"}) == "s"
    assert default_identity({"id": "", "sub": "s"}) == "s"
    assert default_identity({"id": 1.5, "sub": 9}) == "9"
    assert default_identity({"id": u}) == str(u)
    # Safe integers only: |v| < 2**53.
    assert default_identity({"id": 2**53 - 1}) == str(2**53 - 1)
    for bad in [
        {"id": ""},
        {"id": "", "sub": ""},
        {"id": True},
        {"id": 2**53},
        {"id": -(2**53)},
        {"id": 10**5000},  # str() of this would raise ValueError
        "",
        10**5000,
    ]:
        with pytest.raises(IdentityError):
            default_identity(bad)


def test_unidentifiable_user_is_a_500_configuration_error_in_every_mode() -> None:
    for mode in ("production", "development"):
        lines = Lines()
        app = App(SHOP_CATALOG, mode=mode, logger=lines, auth=lambda r: NoId("x"))  # type: ignore[arg-type]
        app.route("/s").view(lambda ctx: doc(), version=lambda ctx: "v1")
        r = run(app.handle(req("GET", "/s")))
        assert r.status == 500 and _json.loads(r.body)["error"]["code"] == "internal"
        assert any("App(identity=" in ln for ln in lines)


def test_identity_option_and_etags_never_use_str_of_the_user() -> None:
    def app_with(identity: Any) -> App:
        app = App(
            SHOP_CATALOG,
            mode="production",
            logger=Lines(),
            auth=lambda r: NoId(r.headers.get("authorization", "")),
            identity=identity,
        )
        app.route("/s").view(lambda ctx: doc(), version=lambda ctx: "v1")
        return app

    app = app_with(lambda u: u.name)
    a = run(app.handle(req("GET", "/s", {"authorization": "a"}))).header("etag")
    a2 = run(app.handle(req("GET", "/s", {"authorization": "a"}))).header("etag")
    b = run(app.handle(req("GET", "/s", {"authorization": "b"}))).header("etag")
    assert a == a2 and a != b
    bad = app_with(lambda u: u)
    assert run(bad.handle(req("GET", "/s"))).status == 500


def test_identity_option_must_return_a_non_empty_string() -> None:
    for bad in ["", 5, None, b"x", uuid.uuid4()]:
        app = App(
            SHOP_CATALOG,
            mode="production",
            logger=Lines(),
            auth=lambda r: "u",
            identity=lambda u, b=bad: b,
        )  # type: ignore[misc]
        app.route("/s").view(lambda ctx: (ctx.identity, doc())[1])  # identity is lazy
        assert run(app.handle(req("GET", "/s"))).status == 500, bad
    ok = App(
        SHOP_CATALOG, mode="production", logger=Lines(), auth=lambda r: "u", identity=lambda u: "k"
    )
    ok.route("/s").view(lambda ctx: doc())
    assert run(ok.handle(req("GET", "/s"))).status == 200


def test_identity_is_computed_once_per_request_for_every_kind() -> None:
    calls: list[Any] = []

    def identity(user: Any) -> str:
        calls.append(user)
        return user.name

    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        auth=lambda r: NoId("a") if r.headers.get("authorization") else None,
        identity=identity,
    )
    app.route("/s").view(lambda ctx: Document(root={"section": "sec"}), version=lambda ctx: "v1")
    app.section("sec")(lambda ctx: Text(id="t", text="x"))
    app.route("/s").event("x.go")(lambda ctx: [])
    run(app.handle(req("GET", "/s", {"authorization": "1"})))
    assert len(calls) == 1  # view + etag + section: once
    post = req("POST", "/s", {"authorization": "1"}, {"event": "x.go"})
    assert run(app.handle(post)).status == 200
    assert len(calls) == 1  # lazy: the event handler never read ctx.identity
    run(app.handle(req("GET", "/s")))  # anonymous: the option isn't asked
    assert len(calls) == 1


@pytest.mark.parametrize("kind", ["view", "event", "section-event"])
def test_unidentifiable_user_fails_every_request_kind(kind: str) -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines, auth=lambda r: NoId("x"))
    # Identity is lazy: it fails where a handler (or etag, dedupe, cache key) reads it.
    app.route("/s").view(lambda ctx: (ctx.identity, doc())[1])
    app.route("/s").event("x.go")(lambda ctx: [ctx.identity] and [])
    app.section("sec")(lambda ctx: Text(id="t", text=ctx.identity))
    if kind == "view":
        r = run(app.handle(req("GET", "/s")))
    else:
        body = {"event": "x.go"} if kind == "event" else {"event": "x.go", "sectionId": "sec"}
        r = run(app.handle(req("POST", "/s", body=body)))
    assert r.status == 500 and _json.loads(r.body) == {"error": {"code": "internal"}}
    assert any("App(identity=" in ln for ln in lines)


def test_no_auth_hook_or_no_user_is_anonymous() -> None:
    plain = App(SHOP_CATALOG, mode="production", logger=Lines())
    plain.route("/s").view(lambda ctx: doc())
    assert run(plain.handle(req("GET", "/s"))).status == 200
    anon = App(SHOP_CATALOG, mode="production", logger=Lines(), auth=lambda r: None)
    anon.route("/s").view(lambda ctx: doc(), version=lambda ctx: "v")
    assert run(anon.handle(req("GET", "/s"))).status == 200
    assert plain.identity_of(None) == ""
