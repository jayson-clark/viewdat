"""The Python stream-tier bench server: the real SDK on uvicorn (uvloop, httptools), one worker.

    PORT=8802 python py_server.py        (run from examples/server-python's environment)

The same shape as servers/ts.mjs: an open channel pattern, a section that varies on locale and time
zone, and two bench-only routes under /__bench/ (POST publish, GET stats). The channel backend is
the SDK's in-process MemoryBackend.
"""

from __future__ import annotations

import asyncio
import dataclasses
import os
import resource

import uvicorn
from app.components import CATALOG, Screen, Text
from fastapi import FastAPI
from pydantic import BaseModel
from viewdat import App, ops, section

viewdat_app = App(catalog=CATALOG)


@viewdat_app.channel("bench/:id")
def open_channel(ctx, id: str) -> bool:
    return True


class Params(BaseModel):
    n: int


@viewdat_app.section("bench.status", varies=["locale", "timezone"])
def status_section(ctx, params: Params):
    return Text(text=f"{ctx.client.locale}: shipped #{params.n}")


@viewdat_app.route("/").view
def home(ctx):
    return {"root": Screen(id="root", title="Bench", children=[Text(text="recovery refresh target")])}


api = FastAPI(lifespan=viewdat_app.lifespan)


@api.post("/__bench/publish")
async def publish(channel: str, n: int = 0, count: int | None = None) -> dict[str, int]:
    async def one(ch: str, n: int) -> int:
        return await viewdat_app.publish(ch, [ops.replace(section("bench.status", {"n": n}, id="status"))])

    if count is None:
        return {"seq": await one(channel, n)}
    # One publish to each of f"{channel}0" … f"{channel}{count - 1}", each its own message (per-user channels).
    seqs = await asyncio.gather(*(one(f"{channel}{i}", n * 1_000_003 + i) for i in range(count)))
    return {"seq": seqs[0]}


@api.get("/__bench/stats")
def stats() -> dict:
    # ru_maxrss is bytes on macOS and kilobytes on Linux; the harness reads RSS from ps instead.
    return {"stream": dataclasses.asdict(viewdat_app.stream_metrics()), "maxrss": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}


api.mount("/", viewdat_app.asgi())

if __name__ == "__main__":
    uvicorn.run(api, host="127.0.0.1", port=int(os.environ["PORT"]), log_level="warning", backlog=4096, ws_per_message_deflate=False, loop="uvloop", http="httptools")
