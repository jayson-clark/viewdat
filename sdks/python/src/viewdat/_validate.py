"""Checks of props and app-action params against the catalog's JSON Schemas (development, tests,
sampled production)."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any

from ._catalog import CatalogInfo
from ._errors import Logger

_SKIP: Any = object()


def _plain(v: Any) -> Any:
    """The value as the client would see it after resolution, or _SKIP if it holds a state
    reference (references are resolved, and validated, by the client)."""
    if isinstance(v, Mapping):
        if "$state" in v or "$env" in v:
            return _SKIP
        if "$literal" in v:
            return v["$literal"]
        out = {}
        for k, x in v.items():
            p = _plain(x)
            if p is _SKIP:
                return _SKIP
            out[k] = p
        return out
    if isinstance(v, (list, tuple)):
        lst = []
        for x in v:
            p = _plain(x)
            if p is _SKIP:
                return _SKIP
            lst.append(p)
        return lst
    return v


#: The ``jsonschema`` module: ``None`` until it is looked for, ``False`` when not installed.
_jsonschema: Any = None
_warned_no_jsonschema = False


def _load_jsonschema() -> Any:
    global _jsonschema
    if _jsonschema is None:
        try:
            import jsonschema

            _jsonschema = jsonschema
        except ImportError:
            _jsonschema = False
    return _jsonschema


def warn_if_no_jsonschema(logger: Logger) -> None:
    """Logs once (development mode) that full JSON Schema validation of props is off."""
    global _warned_no_jsonschema
    if _warned_no_jsonschema:
        return
    _warned_no_jsonschema = True
    if _load_jsonschema() is False:
        logger.warning(
            "jsonschema is not installed: props and app-action params are not fully validated "
            "against the catalog's JSON Schemas (only required keys and structure are checked). "
            "Install it with `pip install 'viewdat[validate]'`."
        )


def _schema_validator(info: CatalogInfo, where: tuple[str, ...], key: str) -> Any:
    """A JSON Schema validator for one property, if ``jsonschema`` is installed (the
    ``viewdat[validate]`` extra)."""
    if _load_jsonschema() is False:
        return None
    # Cached on the catalog itself: it goes away with it (an id()-keyed global cache never
    # would, and a recycled id could hand out another catalog's validator).
    validators = info._validators
    ck = (where, key)
    v = validators.get(ck)
    if v is None:
        node: Any = info.json
        for p in where:
            node = (node or {}).get(p)
        schema = ((node or {}).get("properties") or {}).get(key)
        if not isinstance(schema, Mapping):
            validators[ck] = False
            return None
        root = {**schema, "$defs": info.json.get("$defs") or {}}
        v = validators[ck] = _jsonschema.Draft202012Validator(root)
    return v or None


def validate_shape(
    info: CatalogInfo,
    where: tuple[str, ...],
    required: Sequence[str],
    values: Mapping[str, Any],
    subject: str,
    report: Callable[[str], None],
) -> None:
    for key in required:
        if values.get(key) is None:
            report(f"{subject}.{key} is required")
    for key, v in values.items():
        p = _plain(v)
        if p is _SKIP:
            continue
        val = _schema_validator(info, where, key)
        if val is None:
            continue
        errors = [e.message for e in val.iter_errors(p)]
        if errors:
            report(f"{subject}.{key}: {'; '.join(errors)}")
