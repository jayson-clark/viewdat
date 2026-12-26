"""The section manifest and preview endpoints for editors (sections §6)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from . import _json
from ._errors import ViewdatError
from ._expand import ExpandEnv, expand_document, expand_one
from ._http import decode_component, dumps
from ._plan import UNSET
from ._request import Context, Request, Response, method_not_allowed, not_found
from ._tasks import call

if TYPE_CHECKING:
    from ._pipeline import Pipeline

#: The responses are compressed, so they vary by Accept-Encoding.
_HEADERS = {"Cache-Control": "no-store", "Vary": "Accept-Encoding"}
#: How deep a document to preview may nest: a tree may have 64 levels of nodes (protocol §11), each
#: up to three levels of JSON.
_DOCUMENT_DEPTH = 256


async def handle_sections(pipeline: Pipeline, request: Request, rest: str) -> Response:
    """The checks come in the order of sections §6.2, and the first that fails answers."""
    app = pipeline.app
    name: str | None = None
    if rest:
        parts = rest.split("/")
        if len(parts) != 3 or parts[0] or parts[2] != "preview" or not parts[1]:
            raise not_found(request.path)
        try:
            name = decode_component(parts[1])
        except ValueError:
            name = parts[1]  # not a section: 404 below
    ctx, env = await _admit(
        pipeline, request, "POST" if name is not None else "GET", "/_viewdat/sections"
    )
    if name is None:
        return await pipeline.respond(
            request,
            200,
            _json.dumps(app.sections_manifest(), sort_keys=True),
            _HEADERS,
            "application/json",
        )
    body = await pipeline.read_json(request, "previews")
    if not isinstance(body, dict) or ("params" in body and not isinstance(body["params"], dict)):
        raise ViewdatError("invalid_request", "expected { params? }", status=400)
    section = app._sections.get(name)
    if section is None:
        raise ViewdatError("not_found", f'no section "{name}"', status=404)
    params = body.get("params") or {}
    if section.parse is not None:
        try:
            section.parse(params)
        except ValueError as e:
            raise ViewdatError("invalid_params", str(e), status=400) from None
    # The reference has no id, so nothing is stamped; a preview never seals.
    node = await expand_one({"section": name, "params": params}, env, None, 1)
    out = pipeline.encoder(ctx.client, None, None, preview=True).node(node)
    if out is None:
        raise ViewdatError(
            "upgrade_required",
            f'section "{name}" is not available at the client\'s catalog version',
            status=426,
        )
    return await pipeline.respond(request, 200, dumps({"node": out}), _HEADERS, "application/json")


async def _admit(
    pipeline: Pipeline, request: Request, allow: str, rel: str, src: bool | None = None
) -> tuple[Context, ExpandEnv]:
    """The checks of sections §6.2 up to the envelope: whether the endpoints are on, the method,
    authentication, and ``authorize``. Returns the request's context."""
    app = pipeline.app
    authorize = app._authorize_preview
    if authorize is None:
        raise not_found(request.path)
    if request.method != allow:
        raise method_not_allowed(request.method, allow)
    ctx, env = await pipeline.context(request, rel, {}, UNSET, src)
    try:
        ok = await call(authorize, ctx, thread=app._in_thread(authorize))
    except ViewdatError:
        raise
    except Exception as e:  # a failing authorize is not an allow
        raise ViewdatError("internal", f"sections authorize raised: {e}", status=500) from e
    if not ok:
        raise ViewdatError("forbidden", "not allowed to use the section endpoints", status=403)
    return ctx, env


async def handle_preview(pipeline: Pipeline, request: Request) -> Response:
    """``POST /_viewdat/preview``: a whole source document, expanded (sections §6.3)."""
    ctx, env = await _admit(pipeline, request, "POST", "/_viewdat/preview", True)
    body = await pipeline.read_json(request, "previews", _DOCUMENT_DEPTH)
    doc: Any = body.get("document") if isinstance(body, dict) and len(body) == 1 else None
    root = doc.get("root", False) if isinstance(doc, dict) else False
    path = doc.get("path") if isinstance(doc, dict) else None
    if (
        not (
            root is None
            or isinstance(root, dict)
            and (isinstance(root.get("type"), str) or isinstance(root.get("section"), str))
        )
        or not isinstance(path, str)
        or not path.startswith("/")
    ):
        raise ViewdatError(
            "invalid_request", "expected { document: <source document> }", status=400
        )
    expanded = await expand_document(doc, env)
    out = pipeline.encoder(ctx.client, None, preview=True, src=True).document(expanded)
    return await pipeline.respond(
        request, 200, dumps({"document": out}), _HEADERS, "application/json"
    )
