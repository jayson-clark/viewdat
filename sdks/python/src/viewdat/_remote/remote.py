"""A platform whose views are shown as sections (sections §8), and its platform paths."""

from __future__ import annotations

import contextlib
import re
from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any

from .. import _json
from .._errors import ViewdatError
from .._http import CONTENT_TYPE, decode_component, dumps
from .._probe import unguarded
from .._sse import valid_channel
from .._tasks import maybe
from .._types import Op
from .errors import failed, invalid
from .rewrite import MAX_OPS, Rewriter, Size, check_channels
from .signature import RemoteKey, verify_signature
from .sink import RemoteSink, note_caching
from .transport import (
    DEFAULT_TIMEOUT,
    RemoteResponse,
    Transport,
    default_transport,
    send_request,
    shared_transport,
)

if TYPE_CHECKING:
    from .._catalog import CatalogInfo
    from .._request import Context

#: A remote's namespace: ``acme`` puts the platform's ids, state keys, events, and channels
#: under ``acme/``.
REMOTE_NAMESPACE = re.compile(r"[a-z][a-z0-9-]*")

#: In UTF-8 bytes. A platform path is copied into every action of its view.
MAX_PATH = 2048
_BAD_PATH = re.compile(r"[\\#\x00-\x1f\x7f]")
_SEGMENTS = re.compile(r"[/\\]")


class Remote:
    """A platform registered with ``app.remote(ns, ...)`` (sections §8). Show one of its views
    from a section's render with ``await remote.view(ctx, path)``."""

    __slots__ = ("ns", "base_url", "part", "timeout", "_headers", "_keys", "_transport", "_info")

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
    ) -> None:
        if not isinstance(ns, str) or not REMOTE_NAMESPACE.fullmatch(ns):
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
        self._keys = [RemoteKey(*k) for k in publish_keys]
        if transport is None:
            transport = (
                shared_transport() if timeout == DEFAULT_TIMEOUT else default_transport(timeout)
            )
        self._transport = transport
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
            raise ValueError(f'remote "{self.ns}": "{path}" isn\'t a platform path (sections §8)')
        headers = await self._request_headers(ctx)
        sink: RemoteSink | None = ctx._remote_sink
        if headers is None:
            if sink is not None:
                sink.vary("catalog")  # another version of the app may have the part
            return None
        res = await self._send("GET", path, {**headers, "Accept": CONTENT_TYPE}, None)
        if res.status != 200 and res.status != 204:
            raise failed(f"GET {path} answered {res.status}")
        # Only an answer that is shown counts: a failure's fallback is the host's own.
        if res.status == 204:
            if sink is not None:
                note_caching(sink, res.headers, headers)
            return None
        doc = _answer_json(res, f"GET {path}")
        if not isinstance(doc, dict) or "root" not in doc:
            raise failed(f"GET {path} answered something that isn't a document")
        # Events post to the path the platform says the view is at, which must be a platform
        # path too.
        at = doc["path"] if isinstance(doc.get("path"), str) else path
        if not is_platform_path(at):
            raise failed(f'GET {path} answered a document whose path "{at}" isn\'t a platform path')
        size = Size()
        rewritten = Rewriter(self.ns, at).document(doc, size)
        if doc["root"] is not None and rewritten["root"] is None:
            raise failed(f"GET {path} answered a document whose root isn't a node")
        if sink is not None:
            # Checked before anything is kept: a view that is too much leaves the page's other
            # sections their room.
            size += sink.size
            channels = sink.channels | dict.fromkeys(rewritten["channels"])
            size.check()
            check_channels(channels)
            sink.size = size
            sink.channels = channels
            note_caching(sink, res.headers, headers)
            for k, v in rewritten["state"].items():
                sink.state.setdefault(k, v)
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
            extra = await maybe(self._headers(ctx))
            if extra:
                out.update(extra)
        return out

    async def _send(
        self, method: str, path: str, headers: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        """A request to platform path ``path``."""
        return await send_request(
            self._transport, self.timeout, method, self.base_url + path, headers, body, path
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
        prefix = f"{self.ns}/"
        state = {
            k[len(prefix) :]: v for k, v in (req.get("state") or {}).items() if k.startswith(prefix)
        }
        body: dict[str, Any] = {"event": req["event"][len(prefix) :], "state": state}
        if req.get("sealed") is not None:
            body["sealed"] = req["sealed"]
        elif req.get("args") is not None:
            body["args"] = req["args"]
        if sid is not None:
            body["sectionId"] = sid
        h = {**headers, "Accept": CONTENT_TYPE, "Content-Type": "application/json"}
        if idempotency_key:
            h["Viewdat-Idempotency-Key"] = idempotency_key
        res = await self._send("POST", path, h, dumps(body))
        if res.status == 401:
            raise failed(f"POST {path}: the platform refused the host's credentials (401)")
        if res.status < 200 or 300 <= res.status < 400:
            raise failed(f"POST {path} answered a redirect ({res.status}), which isn't followed")
        answer = _answer_json(res, f"POST {path} ({res.status})")
        rw = Rewriter(self.ns, path)
        lst = answer.get("ops") if isinstance(answer, dict) else None
        if 200 <= res.status < 300:
            if not isinstance(lst, list):
                raise failed(f"POST {path} answered without ops")
            return rw.batch(lst)
        # The platform's error is answered as it is: malformed ops of it are left out.
        ops: list[Op] | None = None
        if isinstance(lst, list):
            ops = []
            for o in lst[:MAX_OPS]:
                with contextlib.suppress(ViewdatError):
                    ops += rw.ops([o])
            try:
                rw.fits(ops)
            except ViewdatError:
                ops = []
        error = answer.get("error") if isinstance(answer, dict) else None
        error = error if isinstance(error, dict) else {}
        code = error.get("code")
        message = error.get("message")
        raise ViewdatError(
            code if isinstance(code, str) else f"http_{res.status}",
            message if isinstance(message, str) else f"the platform answered {res.status}",
            status=_error_status(res.status),
            ops=ops,
        )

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


def _error_status(status: int) -> int:
    """The status an event's error is answered with. Those about the event itself are the
    platform's; any other ``4xx`` is ``422``, since a client takes some of them to be about the
    host (``403`` its session, ``426`` the app's version); the rest is ``502``."""
    if status in (400, 404, 409, 422, 429, 503):
        return status
    return 422 if 400 <= status < 500 else 502


def _answer_json(res: RemoteResponse, what: str) -> Any:
    """A platform answer's JSON body, or ``remote_failed``."""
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
