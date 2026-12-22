from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from typing import Any

from app.core.config import get_settings
from app.services.automation import AutomationService
from app.services.browser.registry import browser_registry
from app.services.chat import ChatService
from app.services.session_registry import (
    IDLE_CHECK_INTERVAL_SECONDS,
    session_registry,
)
from app.services.push import SEND_INTERVAL_SECONDS, PushService
from app.services.refresh_token import RefreshTokenService
from app.services.user import UserService
from app.services.video_upload import VideoUploadService

settings = get_settings()

logger = logging.getLogger(__name__)

# Polling resolution for due automations — a fired run lands within a minute of
# its cron slot, which is plenty for hourly/daily schedules.
AUTOMATION_DISPATCH_INTERVAL_SECONDS = 60.0


@dataclass(frozen=True)
class MaintenanceJob:
    name: str
    interval_seconds: float
    run: Callable[[], Awaitable[dict[str, Any]]]
    # Lets producers run the job before its interval elapses; signals coalesce.
    wake: asyncio.Event | None = None


class MaintenanceService:
    def __init__(self) -> None:
        self._stop_event = asyncio.Event()
        self._tasks: list[asyncio.Task[None]] = []
        self._chat_service = ChatService(UserService())
        self._automation_service = AutomationService(self._chat_service)

    async def start(self) -> None:
        self._tasks = [
            asyncio.create_task(self._run_job_loop(self._refresh_tokens_job())),
            asyncio.create_task(self._run_job_loop(self._stale_uploads_job())),
            asyncio.create_task(self._run_job_loop(self._idle_session_cleanup_job())),
            asyncio.create_task(self._run_job_loop(self._automation_dispatch_job())),
            asyncio.create_task(self._run_job_loop(self._push_send_job())),
            asyncio.create_task(self._run_job_loop(self._idle_chat_archive_job())),
        ]

    async def stop(self) -> None:
        self._stop_event.set()
        for task in self._tasks:
            task.cancel()
        for task in self._tasks:
            with suppress(asyncio.CancelledError):
                await task
        self._tasks.clear()

    def _refresh_tokens_job(self) -> MaintenanceJob:
        return MaintenanceJob(
            name="refresh_token_cleanup",
            interval_seconds=86400.0,
            run=RefreshTokenService.cleanup_expired_tokens_job,
        )

    @staticmethod
    def _stale_uploads_job() -> MaintenanceJob:
        return MaintenanceJob(
            name="stale_upload_cleanup",
            interval_seconds=86400.0,
            run=VideoUploadService.delete_stale_uploads,
        )

    def _automation_dispatch_job(self) -> MaintenanceJob:
        return MaintenanceJob(
            name="automation_dispatch",
            interval_seconds=AUTOMATION_DISPATCH_INTERVAL_SECONDS,
            run=self._automation_service.run_due_automations,
        )

    def _idle_chat_archive_job(self) -> MaintenanceJob:
        return MaintenanceJob(
            name="idle_chat_archive",
            interval_seconds=3600.0,
            run=self._chat_service.archive_idle_chats,
        )

    @staticmethod
    def _push_send_job() -> MaintenanceJob:
        return MaintenanceJob(
            name="push_send",
            interval_seconds=SEND_INTERVAL_SECONDS,
            run=PushService().send_due,
            wake=PushService.wake,
        )

    def _idle_session_cleanup_job(self) -> MaintenanceJob:
        return MaintenanceJob(
            name="idle_session_cleanup",
            interval_seconds=IDLE_CHECK_INTERVAL_SECONDS,
            run=self._reap_idle_sessions,
        )

    @staticmethod
    async def _reap_idle_sessions() -> dict[str, Any]:
        await session_registry.close_idle_sessions(
            settings.CHAT_PROCESS_IDLE_TTL_SECONDS
        )
        await browser_registry.close_idle(settings.BROWSER_IDLE_TTL_SECONDS)
        return {}

    async def _run_job_loop(self, job: MaintenanceJob) -> None:
        while not self._stop_event.is_set():
            # Cleared before running so a signal raised during the run isn't lost.
            if job.wake is not None:
                job.wake.clear()
            try:
                await job.run()
            except Exception:
                logger.exception("Maintenance job %s crashed", job.name)
            # Interval sleep; wake immediately on shutdown or the job's signal.
            events = [self._stop_event] + ([job.wake] if job.wake is not None else [])
            waiters = [asyncio.create_task(event.wait()) for event in events]
            try:
                await asyncio.wait(
                    waiters,
                    timeout=job.interval_seconds,
                    return_when=asyncio.FIRST_COMPLETED,
                )
            finally:
                # Also runs when stop() cancels this loop mid-wait.
                for waiter in waiters:
                    waiter.cancel()
                await asyncio.gather(*waiters, return_exceptions=True)
