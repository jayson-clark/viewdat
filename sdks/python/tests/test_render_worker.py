"""The render worker client, against a stand-in worker that speaks the same lines."""

from __future__ import annotations

import asyncio
import sys
import textwrap
from pathlib import Path

import pytest

from viewdat.render_worker import RenderedPage, RenderWorker, RenderWorkerError

FAKE = textwrap.dedent(
    """
    import json, sys
    for line in sys.stdin:
        req = json.loads(line)
        doc = req["snapshot"].get("document")
        if doc is None:
            out = {"id": req["id"], "error": {"message": "no document"}}
        elif doc["path"] == "/exit":
            sys.exit(3)
        else:
            env = json.dumps(req.get("initialEnv"))
            big = "x" * 200_000 if doc["path"] == "/big" else ""
            out = {"id": req["id"], "body": "<p>" + doc["path"] + "</p>" + big,
                   "head": req.get("as", "route"), "script": env, "live": doc["path"] != "/static"}
        sys.stdout.write(json.dumps(out) + "\\n")
        sys.stdout.flush()
    """
)


def snap(path: str) -> dict[str, object]:
    return {"path": path, "document": {"viewdat": "1.0", "path": path, "root": None}}


@pytest.fixture
def worker(tmp_path: Path) -> RenderWorker:
    script = tmp_path / "fake_worker.py"
    script.write_text(FAKE)
    return RenderWorker([sys.executable, str(script)])


@pytest.mark.anyio
async def test_renders_pages_concurrently_on_one_process(worker: RenderWorker) -> None:
    async with worker:
        pages = await asyncio.gather(*(worker.render(snap(f"/p{i}")) for i in range(20)))
        assert [p.body for p in pages] == [f"<p>/p{i}</p>" for i in range(20)]
        page = await worker.render(snap("/a"), initial_env={"breakpoint": "md"}, as_="region")
        assert page == RenderedPage("<p>/a</p>", "region", '{"breakpoint": "md"}', True)
        assert not (await worker.render(snap("/static"))).live


@pytest.mark.anyio
async def test_an_error_answer_raises_and_the_worker_carries_on(worker: RenderWorker) -> None:
    async with worker:
        with pytest.raises(RenderWorkerError, match="no document"):
            await worker.render({"path": "/x", "document": None})
        assert (await worker.render(snap("/b"))).body == "<p>/b</p>"


@pytest.mark.anyio
async def test_a_worker_that_exits_fails_its_renders_and_restarts(worker: RenderWorker) -> None:
    async with worker:
        with pytest.raises(RenderWorkerError, match="exited"):
            await worker.render(snap("/exit"))
        assert (await worker.render(snap("/c"))).body == "<p>/c</p>"


@pytest.mark.anyio
async def test_a_page_larger_than_a_pipe_buffer(worker: RenderWorker) -> None:
    async with worker:
        page = await worker.render(snap("/big"))
        assert page.body == "<p>/big</p>" + "x" * 200_000
