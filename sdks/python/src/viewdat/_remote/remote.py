"""A platform whose views are shown as sections (sections §8), and its platform paths."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any

from .. import _json
from .._errors import PlatformError, ViewdatError, quoted
from .._http import CONTENT_TYPE, decode_component, dumps
from .._keys import check_keys
from .._probe import unguarded
from .._sse import valid_channel
from .._tasks import HANDLERS, RENDERS, call
from .._types import Op
from .errors import failed, invalid
from .rewrite import Rewriter, Size
from .signature import RemoteKey, verify_signature
from .sink import RemoteSink, note_caching
from .transport import (
    DEFAULT_TIMEOUT,
    MAX_ANSWER_BYTES,
    RemoteResponse,
    Transport,
    send_request,
    shared_transport,
)

if TYPE_CHECKING:
    from .._catalog import CatalogInfo
    from .._request import Context

#: A remote's namespace: ``acme`` puts the platform's ids, state keys, events, and channels
#: under ``acme/``.
_NAMESPACE = re.compile(r"[a-z][a-z0-9-]*")

#: In UTF-8 bytes. A platform path is copied into every action of its view.
MAX_PATH = 2048
_BAD_PATH = re.compile(r"[\\#\x00-\x1f\x7f]")
_SEGMENTS = re.compile(r"[/\\]")


class Remote:
    """A platform registered with ``app.remote(ns, ...)`` (sections §8). Show one of its views
    from a section's render with ``await remote.view(ctx, path)``."""

    __slots__ = (
        "ns",
        "base_url",
        "part",
        "timeout",
        "_headers",
        "_thread",
        "_keys",
        "_transport",
        "_info",
    )

    def __init__(
        self,
        ns: str,
        *,
        base_url: str,
        part: str,
        headers: Callable[[Context], Any] | None = None,
        publish_keys: Sequence[RemoteKey | tuple[str, str]] = (),
        timeout: float = DEFAULT_TIMEOUT,
        transport: Transport | None = None,
        info: CatalogInfo,
        thread: bool,
    ) -> None:
        if not isinstance(ns, str) or not _NAMESPACE.fullmatch(ns):
            raise ValueError(f'remote "{ns}": a namespace is a lowercase name (a-z, 0-9, -)')
        if not isinstance(base_url, str) or not re.match(r"https?://", base_url):
            raise ValueError(f'remote "{ns}": base_url must be an http(s) URL')
        #: The namespace of the platform's ids, state keys, events, and channels.
        self.ns: str = ns
        #: The platform's base URL, without a trailing slash.
        self.base_url: str = base_url.rstrip("/")
        #: The catalog part the platform's catalog is (catalog-format §4).
        self.part: str = part
        #: Seconds a request to the platform may take.
        self.timeout: float = timeout
        self._headers = headers
        #: Whether ``headers`` runs in a worker thread.
        self._thread = thread
        self._keys = tuple(publish_keys)
        check_keys("publish key", self._keys)
        self._transport: Transport = transport or shared_transport(timeout)
        self._info = info

    async def view(self, ctx: Context, path: str) -> dict[str, Any] | None:
        """Loads the platform view at ``path`` and returns it as the section's output (sections
        §8.1), or ``None`` when there is nothing to show: the platform view is empty, or the
        visitor's app doesn't have the platform's catalog part. A failure raises
        ``502 remote_failed`` (the reference's ``fallback`` applies)."""
        # What the host's response varies on comes from the platform's answer (its ``Vary``),
        # not from what is forwarded.
        ctx = unguarded(ctx)
        if not is_platform_path(path):
            raise ValueError(
                f'remote "{self.ns}": {quoted(str(path))} isn\'t a platform path (sections §8)'
            )
        headers = await self._request_headers(ctx)
        sink: RemoteSink | None = ctx._remote_sink
        if headers is None:
            if sink is not None:
                sink.vary("catalog")  # another version of the app may have the part
            return None
        res = await self._send("GET", path, {**headers, "Accept": CONTENT_TYPE}, None)
        if res.status != 200 and res.status != 204:
            raise failed(f"GET {quoted(path)} answered {res.status}")
        # Only an answer that is shown counts: a failure's fallback is the host's own.
        if res.status == 204:
            if sink is not None:
                note_caching(sink, res.headers, headers)
            return None
        doc = _answer_json(res, f"GET {quoted(path)}")
        if not isinstance(doc, dict) or "root" not in doc:
            raise failed(f"GET {quoted(path)} answered something that isn't a document")
        # Events post to the path the platform says the view is at, which must be a platform
        # path too.
        at = doc["path"] if isinstance(doc.get("path"), str) else path
        if not is_platform_path(at):
            raise failed(
                f"GET {quoted(path)} answered a document whose path {quoted(at)} isn't a "
                "platform path"
            )
        size = Size()
        rewritten = Rewriter(self.ns, at).document(doc, size)
        if doc["root"] is not None and rewritten["root"] is None:
            raise failed(f"GET {quoted(path)} answered a document whose root isn't a node")
        if sink is not None:
            sink.add_document(rewritten, size)
            note_caching(sink, res.headers, headers)
        return rewritten["root"]

    async def _request_headers(self, ctx: Context) -> dict[str, str] | None:
        """The headers of every request to the platform, or ``None`` when the visitor's app
        doesn't have its part."""
        client = ctx.client
        version = self._info.part_version(self.part, client.catalog.version)
        if version is None:
            return None
        out = {"Viewdat-Protocol": client.protocol, "Viewdat-Catalog": f"{self.part}@{version}"}
        if client.platform is not None:
            out["Viewdat-Platform"] = client.platform
        if client.app_version is not None:
            out["Viewdat-App-Version"] = client.app_version
        if client.locale is not None:
            out["Viewdat-Locale"] = client.locale
        if client.timezone is not None:
            out["Viewdat-Timezone"] = client.timezone
        if self._headers is not None:
            pool = RENDERS if ctx._env.lenient else HANDLERS
            extra = await call(self._headers, ctx, thread=self._thread, pool=pool)
            if extra:
                out.update(extra)
        return out

    async def _send(
        self, method: str, path: str, headers: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        """A request to platform path ``path``."""
        return await send_request(
            self._transport,
            self.timeout,
            method,
            self.base_url + path,
            headers,
            body,
            quoted(path),
        )

    async def _forward(
        self, ctx: Context, req: Mapping[str, Any], idempotency_key: str | None
    ) -> list[Op]:
        """Forwards an event of this remote (``ns/event``) to the platform and answers with its
        ops, rewritten (sections §8.3). Errors are raised as the platform answered them, with a
        status that says nothing about the host itself (``_error_status``). A ``401`` refuses the
        host's credentials, which is the host's failure (``502 remote_failed``)."""
        ctx = unguarded(ctx)
        path, sid = split_section_id(req.get("sectionId"))
        headers = await self._request_headers(ctx)
        if headers is None:
            raise ViewdatError(
                "unknown_event",
                f'event "{req["event"]}": this app version doesn\'t have the catalog part '
                f'"{self.part}"',
                status=400,
            )
        headers |= {"Accept": CONTENT_TYPE, "Content-Type": "application/json"}
        if idempotency_key:
            headers["Viewdat-Idempotency-Key"] = idempotency_key
        res = await self._send("POST", path, headers, dumps(self._event_body(req, sid)))
        if res.status == 401:
            raise failed(f"POST {quoted(path)}: the platform refused the host's credentials (401)")
        if res.status < 200 or 300 <= res.status < 400:
            raise failed(
                f"POST {quoted(path)} answered a redirect ({res.status}), which isn't followed"
            )
        answer = _answer_json(res, f"POST {quoted(path)} ({res.status})")
        rewriter = Rewriter(self.ns, path)
        if not 200 <= res.status < 300:
            raise _event_error(res.status, answer, rewriter)
        ops = answer.get("ops") if isinstance(answer, dict) else None
        if not isinstance(ops, list):
            raise failed(f"POST {quoted(path)} answered without ops")
        return rewriter.batch(ops)

    def _event_body(self, req: Mapping[str, Any], section_id: str | None) -> dict[str, Any]:
        """An event of this remote as the platform's own: its name and its state keys out of the
        namespace, and the platform's ``section_id``."""
        prefix = f"{self.ns}/"
        state = {
            k[len(prefix) :]: v for k, v in (req.get("state") or {}).items() if k.startswith(prefix)
        }
        body: dict[str, Any] = {"event": req["event"][len(prefix) :], "state": state}
        if req.get("sealed") is not None:
            body["sealed"] = req["sealed"]
        elif req.get("args") is not None:
            body["args"] = req["args"]
        if section_id is not None:
            body["sectionId"] = section_id
        return body

    def _receive_batch(self, signature: str | None, body: bytes) -> tuple[str, list[Op]]:
        """Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's
        channel and the ops to publish on it."""
        if not verify_signature(signature, body, self._keys):
            raise ViewdatError(
                "invalid_signature",
                "the batch isn't signed with a key of this remote, or the signature is too old",
                status=401,
            )
        try:
            batch = _json.loads(body)
        except ValueError:
            raise invalid("the batch isn't JSON") from None
        if (
            not isinstance(batch, dict)
            or not isinstance(batch.get("channel"), str)
            or not isinstance(batch.get("ops"), list)
        ):
            raise invalid("a batch is { channel, ops, path? }")
        channel = f"{self.ns}/{batch['channel']}"
        if not valid_channel(channel):
            raise invalid(f'the channel "{channel}" is longer than 256 characters')
        path = batch.get("path", "/")
        if not is_platform_path(path):
            raise invalid(f'"{path}" isn\'t a platform path (sections §8.3)')
        try:
            return channel, Rewriter(self.ns, path).batch(batch["ops"])
        except ViewdatError as e:
            raise invalid(f"the batch's ops: {e.message}") from None

    def __repr__(self) -> str:
        return f"<Remote {self.ns} {self.base_url}>"


def _event_error(status: int, answer: Any, rewriter: Rewriter) -> ViewdatError:
    """The platform's error for an event as it is, with those of its ops that can be shown."""
    answer = answer if isinstance(answer, dict) else {}
    error = answer.get("error")
    error = error if isinstance(error, dict) else {}
    code, message, ops = error.get("code"), error.get("message"), answer.get("ops")
    return PlatformError(
        code if isinstance(code, str) else f"http_{status}",
        message if isinstance(message, str) else f"the platform answered {status}",
        status=_error_status(status),
        ops=rewriter.salvage(ops) if isinstance(ops, list) else None,
    )


def _error_status(status: int) -> int:
    """The status an event's error is answered with. Those about the event itself are the
    platform's; any other ``4xx`` is ``422``, since a client takes some of them to be about the
    host (``403`` its session, ``426`` the app's version); the rest is ``502``."""
    if status in (400, 404, 409, 422, 429, 503):
        return status
    return 422 if 400 <= status < 500 else 502


def _answer_json(res: RemoteResponse, what: str) -> Any:
    """A platform answer's JSON body, or ``remote_failed``."""
    if len(res.body) > MAX_ANSWER_BYTES:  # an app's own transport may have no limit
        raise failed(f"{what}: the answer is larger than {MAX_ANSWER_BYTES} bytes")
    try:
        return _json.loads(res.body)
    except ValueError:
        raise failed(f"{what} answered something that isn't JSON") from None


def is_platform_path(path: Any) -> bool:
    """Whether ``path`` is a platform path (sections §8): it has at most 2,048 bytes, starts with
    a single ``/``, holds no ``#``, ``\\``, or control character, and no segment of it is ``.`` or
    ``..``, percent-encoded or not, so the host's requests never leave the platform's base URL."""
    if (
        not isinstance(path, str)
        or len(path) > MAX_PATH
        or len(path.encode("utf-8", "surrogatepass")) > MAX_PATH
        or not path.startswith("/")
        or path.startswith("//")
        or _BAD_PATH.search(path)
    ):
        return False
    try:
        decoded = decode_component(path.partition("?")[0])
    except ValueError:
        return False
    return not any(s == "." or s == ".." for s in _SEGMENTS.split(decoded))


def split_section_id(section_id: Any) -> tuple[str, str | None]:
    """Splits the ``sectionId`` of a forwarded event into the platform path and the platform's
    own sectionId (sections §8.3). Raises ``400 invalid_request`` for anything else."""
    if not isinstance(section_id, str):
        raise invalid(
            "a remote event carries its platform path in sectionId, and this one has none"
        )
    path, hash_, sid = section_id.partition("#")
    if not is_platform_path(path):
        raise invalid(f'"{path}" isn\'t a platform path (sections §8.3)')
    return path, sid if hash_ else None
