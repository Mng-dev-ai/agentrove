import asyncio
import json
import logging
import os
import re
import signal
from collections.abc import Callable
from contextlib import suppress
from typing import Any

from app.services.browser.control import BrowserError

logger = logging.getLogger(__name__)

STDOUT_LIMIT = 32 * 1024 * 1024
HELLO_TIMEOUT_SECONDS = 15.0
WORKER_FORCED_EXIT_SECONDS = 5.0
CLOSE_TIMEOUT_SECONDS = WORKER_FORCED_EXIT_SECONDS + 3.0
PROTOCOL = 1
MIN_PLAYWRIGHT = (1, 64)
RUNTIME_MISSING_MESSAGE = "The browser runtime isn't installed on this machine."
INSTALL_PROGRESS = re.compile(rb"(\d+)% of ")


class BrowserWorker:
    def __init__(
        self,
        process: asyncio.subprocess.Process,
        on_event: Callable[["BrowserWorker", dict[str, Any]], None],
        on_exit: Callable[["BrowserWorker"], None],
    ) -> None:
        # The Playwright CLI to run when the worker reports Chromium isn't installed.
        self.chromium_installer: str | None = None
        self._process = process
        self._on_event = on_event
        self._on_exit = on_exit
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._next_id = 0
        self._exited = False
        self._tasks: list[asyncio.Task[None]] = []

    @classmethod
    async def spawn(
        cls,
        command: list[str],
        *,
        env: dict[str, str] | None,
        on_event: Callable[["BrowserWorker", dict[str, Any]], None],
        on_exit: Callable[["BrowserWorker"], None],
    ) -> "BrowserWorker":
        try:
            process = await asyncio.create_subprocess_exec(
                *command,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                limit=STDOUT_LIMIT,
                start_new_session=True,
                env=env,
            )
        except FileNotFoundError:
            raise BrowserError(
                "browser_unavailable",
                f"{command[0]} isn't available to start the browser.",
            ) from None
        except OSError as error:
            raise BrowserError(
                "browser_unavailable", f"The browser worker can't start: {error}"
            ) from None
        worker = cls(process, on_event, on_exit)
        assert process.stdout is not None and process.stderr is not None
        try:
            line = await asyncio.wait_for(
                process.stdout.readline(), HELLO_TIMEOUT_SECONDS
            )
            worker.chromium_installer = cls._check_hello(line)
        except BaseException as error:
            await worker.close()
            if isinstance(error, TimeoutError):
                raise BrowserError(
                    "browser_unavailable", "The browser worker didn't start."
                ) from None
            raise
        worker._tasks = [
            asyncio.create_task(worker._read_stdout(process.stdout)),
            asyncio.create_task(cls._drain_stderr(process.stderr)),
        ]
        return worker

    @staticmethod
    def _check_hello(line: bytes) -> str | None:
        try:
            hello = json.loads(line)
        except ValueError:
            hello = None
        if not isinstance(hello, dict) or hello.get("event") != "hello":
            raise BrowserError(
                "browser_unavailable", "The browser worker didn't start."
            )
        if hello.get("error") == "playwright_missing":
            raise BrowserError("browser_unavailable", RUNTIME_MISSING_MESSAGE)
        version = str(hello.get("playwright", ""))
        try:
            major_minor = tuple(int(part) for part in version.split(".")[:2])
        except ValueError:
            major_minor = ()
        if hello.get("protocol") != PROTOCOL or major_minor < MIN_PLAYWRIGHT:
            raise BrowserError(
                "browser_runtime_unsupported",
                f"The browser worker speaks protocol {hello.get('protocol')} with "
                f"Playwright {version or 'unknown'}; this backend needs protocol "
                f"{PROTOCOL} and Playwright "
                f"{'.'.join(map(str, MIN_PLAYWRIGHT))} or newer.",
            )
        return None if hello["chromium_installed"] else str(hello["installer"])

    def submit(
        self, fields: dict[str, Any]
    ) -> tuple[int, asyncio.Future[dict[str, Any]]]:
        if self._exited:
            raise BrowserError("browser_unavailable", "The workspace browser stopped.")
        self._next_id += 1
        future: asyncio.Future[dict[str, Any]] = (
            asyncio.get_running_loop().create_future()
        )
        self._pending[self._next_id] = future
        self._write({"id": self._next_id, **fields})
        return self._next_id, future

    async def request(
        self, fields: dict[str, Any], timeout: float | None = None
    ) -> dict[str, Any]:
        request_id, future = self.submit(fields)
        return await self.reply(request_id, future, fields["op"], timeout)

    async def reply(
        self,
        request_id: int,
        future: asyncio.Future[dict[str, Any]],
        op: str,
        timeout: float | None,
    ) -> dict[str, Any]:
        try:
            return await asyncio.wait_for(future, timeout)
        except TimeoutError:
            raise BrowserError(
                "timeout", f"The browser didn't answer {op} in time."
            ) from None
        finally:
            self._pending.pop(request_id, None)

    def _write(self, fields: dict[str, Any]) -> None:
        assert self._process.stdin is not None
        self._process.stdin.write((json.dumps(fields) + "\n").encode())

    async def _read_stdout(self, stdout: asyncio.StreamReader) -> None:
        try:
            while line := await stdout.readline():
                self._dispatch(json.loads(line))
        except (ValueError, OSError):
            logger.warning("Browser worker sent an unreadable line", exc_info=True)
            self._kill_group()
        finally:
            self._exited = True
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(
                        BrowserError(
                            "browser_unavailable", "The workspace browser stopped."
                        )
                    )
            self._pending.clear()
            self._on_exit(self)

    def _dispatch(self, message: dict[str, Any]) -> None:
        if "id" not in message:
            self._on_event(self, message)
            return
        future = self._pending.pop(message["id"], None)
        if future is None or future.done():
            return
        if message.get("ok"):
            future.set_result(message.get("result") or {})
        else:
            error = message.get("error") or {}
            future.set_exception(
                BrowserError(
                    str(error.get("code", "action_failed")),
                    str(error.get("message", "The browser action failed.")),
                )
            )

    @staticmethod
    async def _drain_stderr(stderr: asyncio.StreamReader) -> None:
        while line := await stderr.readline():
            logger.debug("browser worker: %s", line.decode(errors="replace").rstrip())

    def _kill_group(self) -> None:
        with suppress(ProcessLookupError):
            os.killpg(self._process.pid, signal.SIGKILL)

    async def close(self) -> None:
        if self._process.returncode is None:
            with suppress(OSError, RuntimeError):
                self._write({"op": "close"})
                assert self._process.stdin is not None
                self._process.stdin.close()
            try:
                await asyncio.wait_for(self._process.wait(), CLOSE_TIMEOUT_SECONDS)
            except TimeoutError:
                self._kill_group()
                await self._process.wait()
        await asyncio.gather(*self._tasks, return_exceptions=True)


class ChromiumInstaller:
    def __init__(self) -> None:
        self._task: asyncio.Task[None] | None = None
        self._listeners: set[Callable[[int], None]] = set()
        self._closed = False

    async def install(
        self,
        command: list[str],
        env: dict[str, str] | None,
        on_progress: Callable[[int], None],
    ) -> None:
        if self._closed:
            raise BrowserError("browser_unavailable", "The workspace browser closed.")
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run(command, env))
        self._listeners.add(on_progress)
        try:
            # One sandbox giving up must not kill the download the others wait on.
            await asyncio.shield(self._task)
        finally:
            self._listeners.discard(on_progress)

    async def close(self) -> None:
        self._closed = True
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)

    async def _run(self, command: list[str], env: dict[str, str] | None) -> None:
        try:
            process = await asyncio.create_subprocess_exec(
                *command,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                start_new_session=True,
                env=env,
            )
        except OSError as error:
            raise BrowserError(
                "browser_install_failed", f"The browser download can't start: {error}"
            ) from None
        assert process.stdout is not None
        last_line = b""
        try:
            async for line in process.stdout:
                if match := INSTALL_PROGRESS.search(line):
                    for listener in list(self._listeners):
                        listener(int(match.group(1)))
                elif line.strip():
                    last_line = line.strip()
            returncode = await process.wait()
        except BaseException:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            await process.wait()
            raise
        if returncode == 0:
            return
        if returncode < 0:
            reason = f"the installer was stopped by signal {-returncode}"
        else:
            reason = last_line.decode(errors="replace") or f"exit code {returncode}"
        raise BrowserError(
            "browser_install_failed", f"The browser download failed: {reason}"
        )
