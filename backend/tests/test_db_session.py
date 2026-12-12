import asyncio
import gc
import sqlite3
import threading
from functools import partial

import pytest
from sqlalchemy import text

from app.db.session import SessionLocal, begin_immediate, engine


def _block(started: threading.Event, release: threading.Event) -> int:
    started.set()
    release.wait()
    return 1


async def _hold_write_lock(started: threading.Event, release: threading.Event) -> None:
    async with SessionLocal() as db:
        await begin_immediate(db)
        raw = await (await db.connection()).get_raw_connection()
        await raw.driver_connection.create_function(
            "block", 0, partial(_block, started, release)
        )
        await db.execute(text("SELECT block()"))


async def test_cancelled_statement_releases_the_write_lock() -> None:
    started = threading.Event()
    release = threading.Event()
    # The leaked cursor is freed by cyclic GC; keep it from hiding the lock.
    gc.disable()
    try:
        holder = asyncio.create_task(_hold_write_lock(started, release))
        await asyncio.to_thread(started.wait)
        holder.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await holder

        writer = sqlite3.connect(engine.url.database, timeout=0.2)
        try:
            writer.execute("BEGIN IMMEDIATE")
            writer.rollback()
        finally:
            writer.close()
    finally:
        gc.enable()
