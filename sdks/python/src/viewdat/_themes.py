"""The theme endpoint (http.md §10, protocol §15)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

import pydantic

from ._catalog import CatalogInfo
from ._client import CatalogRef, ClientInfo
from ._encode import PROTOCOL_VERSION
from ._errors import ViewdatError
from ._http import decode_component, dumps, etag_of, matches_etag
from ._request import Context, Request, Response, method_not_allowed, not_found
from ._tasks import call
from ._types import is_theme_id

if TYPE_CHECKING:
    from ._pipeline import Pipeline

_HEADERS = {"Cache-Control": "public, max-age=31536000, immutable", "Vary": "Accept-Encoding"}


async def handle_theme(pipeline: Pipeline, request: Request, rest: str) -> Response:
    """``GET /_viewdat/themes/{id}``: public and immutable (http.md §10)."""
    app = pipeline.app
    fn = app._theme_resolver
    if fn is None:
        raise not_found(request.path)
    if request.method not in ("GET", "HEAD"):
        raise method_not_allowed(request.method, "GET, HEAD")
    parts = rest.split("/")
    if len(parts) != 2 or parts[0] or not parts[1]:
        raise not_found(request.path)
    try:
        tid = decode_component(parts[1])
    except ValueError:
        tid = ""
    if not is_theme_id(tid):
        raise ViewdatError("unknown_theme", "no such theme", status=404)
    info = app.info
    ctx = Context(
        request,
        "/_viewdat/themes",
        {},
        None,
        ClientInfo("1.0", CatalogRef(info.name, info.version), _info=info),
        app.mode,
        app.identity_of,
    )
    theme = await call(fn, ctx, tid, thread=app._in_thread(fn))
    if theme is None:
        raise ViewdatError("unknown_theme", "no such theme", status=404)
    if isinstance(theme, pydantic.BaseModel):
        theme = theme.model_dump(mode="json", exclude_none=True)
    theme = {k: v for k, v in theme.items() if v}
    if app.dev:
        _check_theme(app.info, theme)
    body = dumps(theme)
    etag = etag_of(body)
    headers = {**_HEADERS, "ETag": etag}
    if matches_etag(request.headers.get("if-none-match"), etag):
        return Response(304, [*headers.items(), ("Viewdat-Protocol", PROTOCOL_VERSION)])
    return await pipeline.respond(
        request, 200, body, headers, request.method == "HEAD", "application/json"
    )


def _check_theme(info: CatalogInfo, theme: Mapping[str, Any]) -> None:
    """Development: a theme resource may only set groups and values the catalog declares (never
    ``breakpoint``: widths are client configuration), and load fonts from absolute ``https:``
    URLs (protocol §15.2)."""

    def bad(what: str) -> ViewdatError:
        return ViewdatError("invalid_output", f"invalid theme: {what}", status=500)

    for part in ("tokens", "dark"):
        for group, values in (theme.get(part) or {}).items():
            if group == "breakpoint":
                raise bad(f"{part}.breakpoint: breakpoint widths are client configuration")
            declared = info.tokens.get(group)
            if declared is None:
                raise bad(f"{part}.{group} is not a token group of the catalog")
            for value in values:
                if value not in declared:
                    raise bad(f'{part}.{group}.{value} is not a value of the "{group}" group')
    for name, font in (theme.get("fonts") or {}).items():
        for weight, url in ((font or {}).get("files") or {}).items():
            u = urlsplit(url) if isinstance(url, str) else None
            if u is None or u.scheme != "https" or not u.netloc:
                raise bad(f"fonts.{name}.files.{weight} must be an absolute https: URL")
