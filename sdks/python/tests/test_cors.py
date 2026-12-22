"""The CORS helper (http.md §9)."""

from __future__ import annotations

from typing import Any

import pytest
from helpers import req, run, shop_app
from shop_components import Text

from viewdat import Cors, Document, Request


@pytest.mark.parametrize(
    "origins",
    [
        [],
        ["*"],
        ["null"],
        [""],
        ["https://app.example.com/"],
        ["https://app.example.com/path"],
        ["HTTPS://app.example.com"],
        ["https://App.example.com"],
        ["https://x:443"],
        ["http://x:80"],
        ["app.example.com"],
        ["https://app.example.com?x=1"],
        "https://app.example.com",
    ],
)
def test_bad_origins_are_startup_errors(origins: Any) -> None:
    with pytest.raises(ValueError):
        Cors(origins)


@pytest.mark.parametrize("header", ["", "X Tenant", "X:Tenant", "X-Ténant"])
def test_bad_header_names_are_startup_errors(header: str) -> None:
    with pytest.raises(ValueError):
        Cors(["https://a.example"], headers=[header])


def test_good_origins() -> None:
    Cors(
        [
            "https://app.example.com",
            "http://localhost:5173",
            "https://x:8443",
            "http://[::1]:3000",
            "capacitor://localhost",
        ]
    )
    Cors(["http://x:443", "https://x:80"])  # a default port of the other scheme is just a port


def test_cors_headers_and_vary() -> None:
    app = shop_app(cors=Cors(["https://a.example"], credentials=True, headers=["X-Tenant"]))
    app.route("/").view(lambda ctx: Document(root=Text(id="t", text="x")), varies=["locale"])

    async def main() -> None:
        r = await app.handle(req("GET", "/", {"origin": "https://a.example"}))
        h = dict(r.headers)
        assert h["Access-Control-Allow-Origin"] == "https://a.example"
        assert h["Access-Control-Allow-Credentials"] == "true"
        assert h["Access-Control-Expose-Headers"] == "ETag, Viewdat-Protocol, Retry-After"
        assert "Origin" in [v.strip() for v in h["Vary"].split(",")]
        assert "Viewdat-Locale" in h["Vary"]  # the app's own Vary is kept
        pre = await app.handle(
            Request(
                "OPTIONS",
                "/anything",
                headers={"origin": "https://a.example", "access-control-request-method": "POST"},
            )
        )
        ph = dict(pre.headers)
        assert pre.status == 204 and pre.body == b""
        assert ph["Access-Control-Allow-Headers"].endswith("X-Tenant")
        assert "Accept-Language" not in ph["Access-Control-Allow-Headers"]
        assert ph["Access-Control-Allow-Methods"] == "GET, HEAD, POST"
        assert ph["Access-Control-Max-Age"] == "600" and "Access-Control-Expose-Headers" not in ph
        # No CORS at all: not even Vary.
        plain = shop_app()
        plain.route("/").view(lambda ctx: Document(root=Text(id="t", text="x")))
        r = await plain.handle(Request("GET", "/", headers={"origin": "https://a.example"}))
        assert not any(k.lower().startswith("access-control") for k, _ in r.headers)
        assert "origin" not in (r.header("vary") or "").lower()

    run(main())
