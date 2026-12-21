from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field

from ._catalog import CatalogInfo
from ._encode import BUILTIN_ACTIONS, PROTOCOL_MAJOR, PROTOCOL_VERSION
from ._errors import ViewdatError

# Bounded digits: an unbounded version would be a huge int (or a ValueError past Python's
# int-string limit) from one header.
_CATALOG_RE = re.compile(r"^([a-z][a-z0-9-]*)@([0-9]{1,9})$")
_VERSION_RE = re.compile(r"^([0-9]{1,9})\.([0-9]{1,9})$")
#: What a request without ``Viewdat-Protocol`` counts as (http.md §2): not this server's version.
_DEFAULT_PROTOCOL = "1.0"


@dataclass(slots=True, frozen=True)
class CatalogRef:
    name: str
    version: int


@dataclass(slots=True)
class ClientInfo:
    """What the client told us about itself (http.md §2)."""

    #: ``Viewdat-Protocol``; ``"1.0"`` when absent.
    protocol: str
    #: From ``Viewdat-Catalog: name@N``; the server catalog's own version when absent.
    catalog: CatalogRef
    #: The minor of ``protocol``, as an integer (``1.10`` is above ``1.9``).
    minor: int = 0
    platform: str | None = None
    app_version: str | None = None
    #: ``Viewdat-Locale``; ``None`` when absent (the app's default locale applies).
    locale: str | None = None
    #: IANA time zone from ``Viewdat-Timezone``.
    timezone: str | None = None
    _info: CatalogInfo | None = field(default=None, repr=False, compare=False)

    def supports(self, name: str) -> bool:
        """Whether this client's catalog version has a component or app action (built-in
        actions: always)."""
        if name in BUILTIN_ACTIONS:
            return True
        info = self._info
        if info is None:
            return False
        since = info.component_since(name)
        if since is None:
            since = info.action_since(name)
        return since is not None and since <= self.catalog.version


def parse_client(headers: Mapping[str, str], info: CatalogInfo) -> ClientInfo:
    """Parses the client headers (lower-case keys). Raises 426 for another protocol major
    version and 400 for a malformed header or another catalog's name."""
    protocol = (headers.get("viewdat-protocol") or "").strip() or _DEFAULT_PROTOCOL
    m = _VERSION_RE.match(protocol)
    if not m:
        raise ViewdatError(
            "invalid_request", f'malformed Viewdat-Protocol "{protocol}"', status=400
        )
    if int(m.group(1)) != PROTOCOL_MAJOR:
        raise ViewdatError(
            "protocol_unsupported",
            f"this server speaks protocol {PROTOCOL_VERSION}; the client sent {protocol}",
            status=426,
        )
    version = info.version
    cat = (headers.get("viewdat-catalog") or "").strip()
    if cat:
        cm = _CATALOG_RE.match(cat)
        if not cm:
            raise ViewdatError(
                "invalid_request",
                f'malformed Viewdat-Catalog "{cat}" (expected name@version)',
                status=400,
            )
        if cm.group(1) != info.name:
            raise ViewdatError(
                "catalog_mismatch",
                f'this server serves catalog "{info.name}"; the client sent "{cm.group(1)}"',
                status=400,
            )
        # Nothing is newer than the server's own version, and each version is a render variant.
        version = min(int(cm.group(2)), info.version)
    return ClientInfo(
        protocol=protocol,
        catalog=CatalogRef(info.name, version),
        minor=int(m.group(2)),
        platform=(headers.get("viewdat-platform") or "").strip() or None,
        app_version=(headers.get("viewdat-app-version") or "").strip() or None,
        locale=(headers.get("viewdat-locale") or "").strip() or None,
        timezone=(headers.get("viewdat-timezone") or "").strip() or None,
        _info=info,
    )
