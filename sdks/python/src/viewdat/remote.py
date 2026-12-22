"""Remote sections (spec/sections.md §8): a view of another Viewdat server, the platform, loaded
server to server and shown as a section of this one, the host. The platform's ids, state keys,
events, and channels are put in the remote's namespace on the way out, and its events and channel
batches are forwarded back.

On the host::

    acme = app.remote("acme", base_url="https://menu.acme.com/ui", part="acme-menu",
                      headers=lambda ctx: {"Authorization": f"Bearer {mint(ctx.user)}"},
                      publish_keys=[RemoteKey("k1", os.environ["ACME_PUBLISH_KEY"])])

    @app.section("menu")
    async def menu(ctx, params: MenuParams):
        return await acme.view(ctx, f"/menu/{params.store}")

On the platform, ``App(..., forward_publishes=[ForwardTarget(url=..., key=...)])`` posts every
batch it publishes on a channel the host takes to the host, signed.

Requests to the other server go through a ``Transport``. The default one uses the standard
library (``urllib``, in a small pool of worker threads of its own), so remote sections need no
dependency; it opens a connection per request. In production, pass your own (wrapping an
``httpx.AsyncClient`` or ``aiohttp`` session) for connection pooling and proxies."""

from ._remote.forward import ForwardTarget
from ._remote.remote import Remote
from ._remote.signature import RemoteKey, sign_batch, verify_signature
from ._remote.transport import DEFAULT_TIMEOUT, RemoteResponse, Transport, default_transport

__all__ = [
    "DEFAULT_TIMEOUT",
    "ForwardTarget",
    "Remote",
    "RemoteKey",
    "RemoteResponse",
    "Transport",
    "default_transport",
    "sign_batch",
    "verify_signature",
]
