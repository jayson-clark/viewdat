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
    import json, os, sys, time
    for line in sys.stdin:
        req = json.loads(line)
        doc = req["snapshot"].get("document")
        if doc is None:
            out = {"id": req["id"], "error": {"message": "no document"}}
        elif doc["path"] == "/exit":
            sys.exit(3)
        elif doc["path"] == "/hang":
            time.sleep(60)
        elif doc["path"] == "/junk":
            sys.stdout.write('[1]\\n"text"\\nnot json\\n')
            out = {"id": req["id"], "body": "after junk", "head": "", "script": ""}
        elif doc["path"] == "/pid":
            out = {"id": req["id"], "body": "", "head": str(os.getpid()), "script": ""}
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
def script(tmp_path: Path) -> str:
    path = tmp_path / "fake_worker.py"
    path.write_text(FAKE)
    return str(path)


@pytest.fixture
def worker(script: str) -> RenderWorker:
    return RenderWorker([sys.executable, script])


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


@pytest.mark.anyio
async def test_a_render_that_takes_too_long_fails_and_restarts_its_process(script: str) -> None:
    async with RenderWorker([sys.executable, script], timeout=0.5) as worker:
        with pytest.raises(RenderWorkerError, match="longer than 0.5 s"):
            await worker.render(snap("/hang"))
        assert (await worker.render(snap("/d"))).body == "<p>/d</p>"


@pytest.mark.anyio
async def test_a_process_that_doesnt_read_times_out(script: str) -> None:
    # Larger than what a pipe holds, so writing it waits until the process reads.
    large = {**snap("/a"), "etag": "x" * 1_000_000}
    async with RenderWorker([sys.executable, script], timeout=0.5) as worker:
        async with asyncio.timeout(5):
            stuck = await asyncio.gather(
                worker.render(snap("/hang")), worker.render(large), return_exceptions=True
            )
        assert all(isinstance(e, RenderWorkerError) for e in stuck)
        assert (await worker.render(large)).body == "<p>/a</p>"


@pytest.mark.anyio
async def test_a_pool_spreads_concurrent_renders_over_its_processes(script: str) -> None:
    async with RenderWorker([sys.executable, script], processes=3) as worker:
        pages = await asyncio.gather(*(worker.render(snap("/pid")) for _ in range(9)))
        assert len({p.head for p in pages}) == 3
    with pytest.raises(ValueError, match="at least 1"):
        RenderWorker([sys.executable, script], processes=0)


@pytest.mark.anyio
async def test_lines_that_arent_answers_are_skipped(worker: RenderWorker) -> None:
    async with worker:
        assert (await worker.render(snap("/junk"))).body == "after junk"


@pytest.mark.anyio
async def test_a_line_over_the_limit_fails_its_renders_and_restarts(
    script: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    import viewdat.render_worker as rw

    monkeypatch.setattr(rw, "_LINE_LIMIT", 100_000)
    async with RenderWorker([sys.executable, script]) as worker:
        first = (await worker.render(snap("/pid"))).head
        with pytest.raises(RenderWorkerError, match="longer than 100000 bytes"):
            await asyncio.wait_for(worker.render(snap("/big")), 5)
        assert (await worker.render(snap("/pid"))).head != first
