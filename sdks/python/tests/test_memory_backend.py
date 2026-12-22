"""The in-memory channel backend: what it keeps for replays, and for how long."""

from __future__ import annotations

import asyncio

from helpers import run

from viewdat import MemoryBackend


def test_memory_backend_retention() -> None:
    async def main() -> None:
        now = [0.0]
        b = MemoryBackend(replay_batches=3, replay_seconds=10, clock=lambda: now[0])
        for i in range(5):
            assert await b.publish("c", f"[{i}]") == i + 1
        # All five are younger than 10 s: kept.
        assert [x.seq for x in await b.replay("c", 0) or []] == [1, 2, 3, 4, 5]
        assert await b.age("other") is None
        now[0] = 11
        assert await b.age("c") == 11_000
        assert await b.replay("c", 0) is None
        assert [x.seq for x in await b.replay("c", 2) or []] == [3, 4, 5]
        assert await b.replay("c", 5) == []
        assert await b.replay("c", 6) is None
        assert await b.seq("c") == 5 and await b.seq("other") == 0

    run(main())


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


def test_memory_backend_forgets_idle_channels() -> None:
    async def main() -> None:
        clock = Clock()
        b = MemoryBackend(clock=clock, wall_clock=lambda: 1_700_000_000.0, seq_max=2)
        # Listened to but never published: gone at once.
        un = await b.listen("never", lambda batch: None)
        un()
        assert b.stats()["channels"] == 0 and b.stats()["seqs"] == 0
        # Published without listeners: batches kept for the window, then only the seq.
        for _ in range(3):
            await b.publish("idle", "[]")
        b.sweep()
        assert b.stats()["retained"] == 3
        clock.t += 121
        b.sweep()
        assert b.stats() | {} == {**b.stats(), "channels": 0, "seqs": 1, "retained": 0}
        assert await b.seq("idle") == 3 and await b.replay("idle", 1) is None
        assert await b.publish("idle", "[]") == 4  # seq kept across eviction of the log
        # Never seen: 0 while nothing has been forgotten.
        assert await b.seq("new") == 0
        # Overflow the seq LRU: unknown channels then start at the Unix time in ms.
        for ch in ("x", "y", "z"):
            await b.publish(ch, "[]")
        clock.t += 121
        b.sweep()
        assert b.stats()["seqs"] == 2
        start = 1_700_000_000_000
        assert await b.seq("x") == start  # forgotten: a gap for any client holding seq 1
        assert await b.seq("brand-new") == start
        assert await b.publish("x", "[]") == start + 1

    run(main())


def test_listened_channels_keep_the_last_batches() -> None:
    async def main() -> None:
        clock = Clock()
        b = MemoryBackend(clock=clock, replay_batches=2)
        un = await b.listen("c", lambda batch: None)
        for _ in range(5):
            await b.publish("c", "[]")
        clock.t += 500
        b.sweep()
        assert b.stats()["retained"] == 5  # younger than replay_seconds at publish time
        await b.publish("c", "[]")
        assert b.stats()["retained"] == 2  # the last two survive while listened to
        un()
        clock.t += 500
        b.sweep()
        assert b.stats()["channels"] == 0 and b.stats()["seqs"] == 1

    run(main())


def test_memory_backend_sweep_survives_a_new_event_loop() -> None:
    backend = MemoryBackend(sweep_interval=0.02, replay_seconds=0.0, replay_batches=0)

    async def first() -> None:
        await backend.publish("a", "[]")  # arms the sweeper on this loop, which then closes

    async def second() -> None:
        await backend.publish("b", "[]")
        await asyncio.sleep(0.15)
        assert not backend._logs  # idle channels were swept on the new loop

    run(first())
    run(second())
