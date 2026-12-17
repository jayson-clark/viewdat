"""Generates the Python API reference (docs/reference/python, not committed) with griffe.

One page per public module: what ``viewdat`` exports (its ``__all__``), and the public submodules
(``viewdat.ops``, ``viewdat.channels``, ``viewdat.remote``, ``viewdat.testing``, ``viewdat.redis``,
``viewdat.render_worker``). Names are read
statically from the sources, so nothing is imported or run.

Run from the repository root:
``uv run --project sdks/python --group docs python docs/scripts/reference_python.py``.
``--check`` fails when a public name has no docstring.
"""

from __future__ import annotations

import functools
import shutil
import sys
from pathlib import Path

import griffe

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / "docs/reference/python"
# Listed rather than discovered: `viewdat.nodes` (re-exported by `viewdat`) and the pytest plugin are left out.
MODULES = [
    "viewdat",
    "viewdat.ops",
    "viewdat.channels",
    "viewdat.remote",
    "viewdat.testing",
    "viewdat.redis",
    "viewdat.render_worker",
]


def public_names(module: griffe.Module) -> list[str]:
    exported = module.exports
    if exported is not None:
        return [n if isinstance(n, str) else n.name for n in exported]
    return [
        name
        for name, member in module.members.items()
        if not name.startswith("_") and not member.is_alias and not member.is_module
    ]


def annotation(a: object) -> str:
    return "" if a is None else str(a)


def signature(fn: griffe.Function, name: str | None = None, *, skip_self: bool = False) -> str:
    parts: list[str] = []
    kinds = griffe.ParameterKind
    saw_kw_only = False
    params = list(fn.parameters)
    if skip_self and params and params[0].name in ("self", "cls"):
        params = params[1:]
    for i, p in enumerate(params):
        text = p.name
        if p.kind is kinds.var_positional:
            text = f"*{p.name}"
            saw_kw_only = True
        elif p.kind is kinds.var_keyword:
            text = f"**{p.name}"
        elif p.kind is kinds.keyword_only and not saw_kw_only:
            parts.append("*")
            saw_kw_only = True
        if p.annotation is not None:
            text += f": {annotation(p.annotation)}"
        if p.default is not None:
            text += f" = {p.default}" if p.annotation is not None else f"={p.default}"
        parts.append(text)
        nxt = params[i + 1] if i + 1 < len(params) else None
        if p.kind is kinds.positional_only and (
            nxt is None or nxt.kind is not kinds.positional_only
        ):
            parts.append("/")
    ret = f" -> {annotation(fn.returns)}" if fn.returns is not None else ""
    prefix = "async def" if "async" in fn.labels else "def"
    return f"{prefix} {name or fn.name}({', '.join(parts)}){ret}"


@functools.cache
def source_lines(path: Path) -> list[str]:
    return path.read_text().splitlines()


def doc(obj: griffe.Object) -> str:
    """The docstring, or for an alias or attribute the ``#:`` comment lines just above it."""
    if obj.docstring:
        return obj.docstring.value.strip()
    if obj.lineno and isinstance(obj.filepath, Path):
        above = source_lines(obj.filepath)[: obj.lineno - 1]
        comment: list[str] = []
        while above and above[-1].lstrip().startswith("#:"):
            comment.insert(0, above.pop().lstrip()[2:].strip())
        return " ".join(comment)
    return ""


missing: list[str] = []


def render_member(name: str, obj: griffe.Object, module: str, level: int = 3) -> list[str]:
    h = "#" * level
    lines = [f"{h} {name}", ""]
    text = doc(obj)
    if not text:
        missing.append(f"{module}.{name}")
    if obj.is_function:
        lines += ["```python", signature(obj, name), "```", ""]  # type: ignore[arg-type]
    elif obj.is_class:
        cls: griffe.Class = obj  # type: ignore[assignment]
        init = cls.members.get("__init__")
        if init is not None and init.is_function and not init.is_alias:
            head = (
                signature(init, name, skip_self=True)
                .replace("def ", "class ", 1)
                .replace(" -> None", "")
            )
        else:
            head = (
                f"class {name}({', '.join(str(b) for b in cls.bases)})"
                if cls.bases
                else f"class {name}"
            )
        lines += ["```python", head, "```", ""]
    elif obj.is_attribute:
        attr: griffe.Attribute = obj  # type: ignore[assignment]
        value = f" = {attr.value}" if attr.value is not None and len(str(attr.value)) < 120 else ""
        ann = f": {attr.annotation}" if attr.annotation is not None else ""
        lines += ["```python", f"{name}{ann}{value}", "```", ""]
    if text:
        lines += [text, ""]
    if obj.is_class:
        for mname, member in sorted(obj.members.items()):
            if mname.startswith("_") or member.is_alias:
                continue
            target = member
            sub = [f"{'#' * (level + 1)} {name}.{mname}", ""]
            if target.is_function:
                sub += ["```python", signature(target, mname, skip_self=True), "```", ""]  # type: ignore[arg-type]
            elif target.is_attribute and target.annotation is not None:
                sub += ["```python", f"{mname}: {target.annotation}", "```", ""]
            if doc(target):
                sub += [doc(target), ""]
            elif target.is_function:
                missing.append(f"{module}.{name}.{mname}")
            lines += sub
    return lines


def page(module_name: str, pkg: griffe.Module) -> str:
    module = pkg if module_name == "viewdat" else pkg[module_name.removeprefix("viewdat.")]
    lines = [f"# {module_name}", ""]
    if doc(module):
        lines += [doc(module), ""]
    for name in public_names(module):
        obj = module.members.get(name)
        if obj is None:
            continue
        target = obj.final_target if obj.is_alias else obj
        if target.is_module:
            lines += [f"### {name}", "", f"The [`viewdat.{name}`]({name}.md) module.", ""]
            continue
        lines += render_member(name, target, module_name)
    return "\n".join(lines)


def main() -> None:
    check = "--check" in sys.argv
    pkg = griffe.load(
        "viewdat", search_paths=[str(REPO / "sdks/python/src")], allow_inspection=False
    )
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    index = ["# Python API", "", "The `viewdat` package (PyPI `viewdat`).", ""]
    for name in MODULES:
        file = f"{name.removeprefix('viewdat.')}.md"
        (OUT / file).write_text(page(name, pkg) + "\n")
        index.append(f"- [{name}]({file})")
    (OUT / "index.md").write_text("\n".join(index) + "\n")
    print(f"reference: {len(MODULES)} Python modules -> {OUT.relative_to(REPO)}")
    if check and missing:
        print(
            "Python names without a docstring:\n  " + "\n  ".join(sorted(set(missing))),
            file=sys.stderr,
        )
        sys.exit(1)


if __name__ == "__main__":
    main()
