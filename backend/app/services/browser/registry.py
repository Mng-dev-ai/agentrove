import asyncio
import base64
import json
import logging
import shutil
import time
from collections import deque
from collections.abc import Coroutine
from contextlib import suppress
from dataclasses import dataclass
from functools import partial
from typing import Any

from fastapi import WebSocket

from app.constants import WS_CLOSE_SLOW_VIEWER
from app.core.config import get_settings
from app.models.schemas.browser import (
    BrowserActionRequest,
    BrowserAgentChat,
    BrowserClientMessage,
    BrowserCookiesClearedMessage,
    BrowserCookiesFailedMessage,
    BrowserCookiesImportedMessage,
    BrowserErrorBody,
    BrowserErrorMessage,
    BrowserPage,
    BrowserServerMessage,
    BrowserStateMessage,
    BrowserStatus,
    BrowserViewport,
    ClickAction,
    ConsoleAction,
    ControlMessage,
    CookiesClearMessage,
    CookiesImportMessage,
    DialogAction,
    DialogMessage,
    FrameAckMessage,
    HistoryMessage,
    KeyMessage,
    MouseMessage,
    NavigateAction,
    NavigateMessage,
    PageAction,
    PressKeyAction,
    ScrollAction,
    SelectAction,
    TabAction,
    TabMessage,
    TabNewAction,
    TabNewMessage,
    TextMessage,
    TypeAction,
    ViewMessage,
    WaitForAction,
    WheelMessage,
)
from app.services.browser.control import (
    BrowserControl,
    BrowserError,
    Mutation,
)
from app.services.browser.launch import (
    RUNTIME_MISSING_MESSAGES,
    install_command,
    prepare_launch,
    profile_path,
    spawn_command,
    validate_url,
    worker_env,
)
from app.services.browser.process import BrowserWorker, ChromiumInstaller
from app.services.sandbox_providers import SandboxProvider, SandboxProviderType
from app.services.sandbox_providers.registry import sandbox_provider_registry

CookiesSuccess = (
    type[BrowserCookiesImportedMessage] | type[BrowserCookiesClearedMessage]
)

logger = logging.getLogger(__name__)
settings = get_settings()

VIEWER_ACK_TIMEOUT_SECONDS = 30.0
START_TIMEOUT_SECONDS = 60.0
ATTACH_SCREENSHOT_TIMEOUT_SECONDS = 3.0
WAIT_LOAD_TIMEOUT_MS = 15000
# Above Playwright's 30 s default navigation timeout, the longest worker op.
MUTATION_TIMEOUT_SECONDS = 35.0
SCREENCAST_TIMEOUT_SECONDS = 5.0
CANCEL_TIMEOUT_SECONDS = 2.0
COMPACT_CYCLE_SECONDS = 0.08
DEFAULT_VIEWPORT = BrowserViewport(width=1280, height=800)
EMPTY_PAGE = BrowserPage(
    tabs=[], url="", loading=False, viewport=DEFAULT_VIEWPORT, dialog=None
)

INTERRUPTED_ERROR = BrowserErrorBody(
    code="interrupted",
    message="The operation was interrupted; the import may be partial.",
)


@dataclass
class InFlightFrame:
    sent_at: float
    deadline: float
    size: int
    lone_full: bool
    sampled: bool
    sampled_depth: int
    delivered_at_send: int
    delivered_time_at_send: float


class BrowserViewer:
    def __init__(self, websocket: WebSocket) -> None:
        self.websocket = websocket
        self.visible = False
        self.waiting: tuple[bytes, bool] | None = None
        self.frames: deque[InFlightFrame] = deque()
        self.max_in_flight = 1
        self.delivered = 0
        self._delivered_at = 0.0
        self.rate: float | None = None
        self.rtts: deque[tuple[float, float]] = deque(maxlen=256)
        self.cycle: float | None = None
        self.close_code: int | None = None
        self._texts: deque[str] = deque()
        self._state: str | None = None
        self._wake = asyncio.Event()

    # model_dump_json raises on a lone surrogate in page text; json.dumps escapes it.
    def send(self, message: BrowserServerMessage) -> None:
        self._texts.append(json.dumps(message.model_dump()))
        self._wake.set()

    def send_state(self, message: BrowserStateMessage) -> None:
        self._state = json.dumps(message.model_dump())
        self._wake.set()

    def offer_frame(self, data: bytes, scaled: bool = False) -> None:
        if self.visible:
            self.waiting = (data, scaled)
            self._wake.set()

    def set_visible(self, visible: bool) -> None:
        if visible and not self.visible:
            deadline = time.monotonic() + VIEWER_ACK_TIMEOUT_SECONDS
            for frame in self.frames:
                frame.deadline = deadline
            self._wake.set()
        if not visible:
            self.waiting = None
            for frame in self.frames:
                frame.sampled = False
        self.visible = visible

    def ack(self) -> None:
        if not self.frames:
            return
        frame = self.frames.popleft()
        # A frame in flight across a hide waited on the hidden window, not the link.
        if frame.sampled:
            now = time.monotonic()
            self.delivered += frame.size
            self._delivered_at = now
            rtt = now - frame.sent_at
            self.rtts.append((now, rtt))
            sample = (self.delivered - frame.delivered_at_send) / max(
                rtt, now - frame.delivered_time_at_send, 0.001
            )
            if self.rate is None or sample > self.rate:
                self.rate = sample
            elif frame.sampled_depth >= 2:
                # A lone frame leaves the link idle, so only a queued one shows its rate.
                self.rate = 0.5 * self.rate + 0.5 * sample
            if frame.lone_full:
                self.cycle = rtt
        self._wake.set()

    def close(self, code: int) -> None:
        self.close_code = code
        self._wake.set()

    def _admitted(self) -> bool:
        depth = len(self.frames)
        if depth < min(2, self.max_in_flight):
            return True
        if depth >= self.max_in_flight or self.rate is None:
            return False
        horizon = time.monotonic() - 10
        while self.rtts and self.rtts[0][0] < horizon:
            self.rtts.popleft()
        if not self.rtts:
            return False
        budget = 1.25 * self.rate * min(rtt for _, rtt in self.rtts)
        return sum(frame.size for frame in self.frames) < budget

    def _track(self, data: bytes, scaled: bool) -> None:
        now = time.monotonic()
        sampled_depth = 1 + sum(frame.sampled for frame in self.frames)
        if sampled_depth == 1:
            self._delivered_at = now
        self.frames.append(
            InFlightFrame(
                sent_at=now,
                deadline=now + VIEWER_ACK_TIMEOUT_SECONDS,
                size=len(data),
                lone_full=not scaled and not self.frames,
                sampled=True,
                sampled_depth=sampled_depth,
                delivered_at_send=self.delivered,
                delivered_time_at_send=self._delivered_at,
            )
        )

    async def run(self) -> int:
        try:
            while self.close_code is None:
                self._wake.clear()
                if self._texts:
                    await self.websocket.send_text(self._texts.popleft())
                    continue
                if self._state is not None:
                    state, self._state = self._state, None
                    await self.websocket.send_text(state)
                    continue
                if self.waiting is not None and self._admitted():
                    (data, scaled), self.waiting = self.waiting, None
                    self._track(data, scaled)
                    await self.websocket.send_bytes(data)
                    continue
                await self._wait()
        except (RuntimeError, OSError):
            return 1000
        return self.close_code

    async def _wait(self) -> None:
        timeout = None
        # A hidden window may never ack the frames in flight; don't time them out.
        if self.frames and self.visible:
            timeout = self.frames[0].deadline - time.monotonic()
            if timeout <= 0:
                self.close_code = WS_CLOSE_SLOW_VIEWER
                return
        with suppress(TimeoutError):
            await asyncio.wait_for(self._wake.wait(), timeout)


class BrowserSandbox:
    def __init__(
        self,
        sandbox_id: str,
        provider: SandboxProviderType,
        workspace_path: str,
        installer: ChromiumInstaller,
    ) -> None:
        self.sandbox_id = sandbox_id
        self.provider = provider
        self.workspace_path = workspace_path
        self.installer = installer
        self.control = BrowserControl(self, on_change=self.broadcast_state)
        self.worker: BrowserWorker | None = None
        self.status: BrowserStatus = "stopped"
        self.install_progress: int | None = None
        self.error: BrowserError | None = None
        self.held = False
        self.viewers: set[BrowserViewer] = set()
        self.latest_frame: bytes | None = None
        self.latest_frame_scaled = False
        self.page = EMPTY_PAGE
        self.wanted_viewport = DEFAULT_VIEWPORT
        self.last_activity = time.monotonic()
        self._screencast = False
        self._closed = False
        self._start_lock = asyncio.Lock()
        self._tasks: set[asyncio.Task[Any]] = set()

    @property
    def idle_since(self) -> float | None:
        if self.worker is None or self.viewers or self.control.busy:
            return None
        return self.last_activity

    def touch(self) -> None:
        self.last_activity = time.monotonic()

    def state_message(self) -> BrowserStateMessage:
        agent = self.control.agent
        return BrowserStateMessage(
            status=self.status,
            install_progress=self.install_progress,
            tabs=self.page.tabs,
            url=self.page.url,
            loading=self.page.loading,
            viewport=self.page.viewport,
            control=self.control.state,
            agent_chat=BrowserAgentChat(title=agent) if agent is not None else None,
            dialog=self.page.dialog,
            error=self.error.body() if self.error else None,
            held=self.held,
        )

    def broadcast_state(self) -> None:
        message = self.state_message()
        for viewer in self.viewers:
            viewer.send_state(message)

    def _spawn(self, coroutine: Coroutine[Any, Any, Any]) -> None:
        task = asyncio.create_task(coroutine)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def attach(self, viewer: BrowserViewer) -> None:
        self.viewers.add(viewer)
        self.touch()
        viewer.send_state(self.state_message())

    async def detach(self, viewer: BrowserViewer) -> None:
        self.viewers.discard(viewer)
        self.touch()
        await self._sync_screencast()

    async def view(
        self,
        viewer: BrowserViewer,
        width: int,
        height: int,
        visible: bool,
        auto: bool,
        max_in_flight: int,
    ) -> None:
        self.touch()
        shown = visible and not viewer.visible
        viewer.max_in_flight = max_in_flight
        viewer.set_visible(visible)
        if not visible:
            await self._sync_screencast()
            return
        self.wanted_viewport = BrowserViewport(width=width, height=height)
        if self.worker is None:
            self._spawn(self._start_quietly(viewer, auto))
            return
        if self.wanted_viewport != self.page.viewport:
            await self.user_input(
                viewer,
                {"op": "viewport", **self.wanted_viewport.model_dump()},
                passive=True,
            )
        if shown:
            if self.latest_frame is not None:
                viewer.offer_frame(self.latest_frame, self.latest_frame_scaled)
            else:
                self._spawn(self._attach_screenshot(viewer))
        await self._sync_screencast()

    async def handle_message(
        self, viewer: BrowserViewer, message: BrowserClientMessage
    ) -> None:
        try:
            await self._handle_message(viewer, message)
        except BrowserError as error:
            viewer.send(BrowserErrorMessage(code=error.code, message=error.message))

    async def _handle_message(
        self, viewer: BrowserViewer, message: BrowserClientMessage
    ) -> None:
        match message:
            case ViewMessage(
                width=width,
                height=height,
                visible=visible,
                auto=auto,
                max_in_flight=max_in_flight,
            ):
                await self.view(viewer, width, height, visible, auto, max_in_flight)
            case FrameAckMessage():
                viewer.ack()
            case MouseMessage() | WheelMessage() | KeyMessage() | TextMessage():
                fields = message.model_dump(exclude={"type"})
                op = {"op": "input", "kind": message.type, **fields}
                if viewer.cycle is not None and viewer.cycle > COMPACT_CYCLE_SECONDS:
                    op["compact"] = True
                await self.user_input(viewer, op)
            case NavigateMessage(url=url):
                await self.user_input(
                    viewer, {"op": "navigate", "url": validate_url(url)}
                )
            case HistoryMessage(type=op):
                await self.user_input(viewer, {"op": op})
            case TabMessage(type=kind, tab=tab):
                action = kind.removeprefix("tab_")
                await self.user_input(
                    viewer,
                    {"op": "tab", "action": action, "tab": tab},
                    passive=action == "select",
                )
            case TabNewMessage():
                await self.user_input(viewer, {"op": "tab", "action": "new"})
            case DialogMessage(accept=accept, text=text):
                await self.user_input(
                    viewer, {"op": "dialog", "accept": accept, "text": text}
                )
            case ControlMessage(type="take_control"):
                await self.control.take_control()
            case ControlMessage(type="release"):
                self.control.release()
            case ControlMessage(type="reset"):
                await self.control.reset()
            case ControlMessage(type="stop"):
                self.hold()
                await self.control.reset()
            case CookiesImportMessage(id=request_id, cookies=cookies):
                await self.control.take_control()
                await self.cookies_op(
                    viewer,
                    request_id,
                    {
                        "op": "cookies_add",
                        "cookies": [
                            cookie.model_dump(exclude_none=True) for cookie in cookies
                        ],
                    },
                    BrowserCookiesImportedMessage,
                )
            case CookiesClearMessage(id=request_id):
                await self.cookies_op(
                    viewer,
                    request_id,
                    {"op": "cookies_clear"},
                    BrowserCookiesClearedMessage,
                )

    async def user_input(
        self, viewer: BrowserViewer, op: dict[str, Any], *, passive: bool = False
    ) -> None:
        self.touch()
        mutation = await self.control.submit_user(op, passive=passive)
        mutation.future.add_done_callback(partial(self._report, viewer))

    @staticmethod
    def _report(
        viewer: BrowserViewer, future: "asyncio.Future[dict[str, Any]]"
    ) -> None:
        if future.cancelled():
            return
        error = future.exception()
        if isinstance(error, BrowserError) and error.code != "browser_stopped":
            viewer.send(BrowserErrorMessage(code=error.code, message=error.message))

    async def cookies_op(
        self,
        viewer: BrowserViewer,
        request_id: str,
        op: dict[str, Any],
        success: CookiesSuccess,
    ) -> None:
        self.touch()
        mutation = await self.control.submit_user(op)
        mutation.future.add_done_callback(
            partial(self._cookies_result, viewer, request_id, success)
        )

    @staticmethod
    def _cookies_result(
        viewer: BrowserViewer,
        request_id: str,
        success: CookiesSuccess,
        future: "asyncio.Future[dict[str, Any]]",
    ) -> None:
        if future.cancelled():
            viewer.send(
                BrowserCookiesFailedMessage(id=request_id, error=INTERRUPTED_ERROR)
            )
        elif isinstance(error := future.exception(), BrowserError):
            viewer.send(BrowserCookiesFailedMessage(id=request_id, error=error.body()))
        else:
            viewer.send(success.model_validate({"id": request_id, **future.result()}))

    async def _start_quietly(self, viewer: BrowserViewer, auto: bool) -> None:
        with suppress(BrowserError):
            await self.ensure_worker(unless_held=auto)
            if viewer.visible and self.wanted_viewport != self.page.viewport:
                await self.user_input(
                    viewer,
                    {"op": "viewport", **self.wanted_viewport.model_dump()},
                    passive=True,
                )

    async def _attach_screenshot(self, viewer: BrowserViewer) -> None:
        with suppress(BrowserError):
            worker = await self.ensure_worker(unless_held=True)
            shot = await worker.request(
                {"op": "screenshot"}, ATTACH_SCREENSHOT_TIMEOUT_SECONDS
            )
            if viewer.waiting is None and not viewer.frames:
                viewer.offer_frame(base64.b64decode(shot["jpeg_b64"]))

    async def ensure_worker(self, *, unless_held: bool = False) -> BrowserWorker:
        async with self._start_lock:
            if self._closed:
                raise BrowserError(
                    "browser_unavailable", "The workspace browser closed."
                )
            if self.worker is not None:
                return self.worker
            if unless_held and self.held:
                raise BrowserError("browser_stopped", "The workspace browser stopped.")
            self.status, self.error, self.held = "starting", None, False
            self.broadcast_state()
            try:
                self.worker = await self._launch()
            except BrowserError as error:
                self.status, self.error = "unavailable", error
                self.broadcast_state()
                raise
            except BaseException:
                self._reset_page_state()
                self.status = "stopped"
                self.broadcast_state()
                raise
            self.status = "ready"
            self.broadcast_state()
            await self._sync_screencast()
            return self.worker

    async def _launch(self) -> BrowserWorker:
        command = spawn_command(self.provider)
        env = worker_env(self.provider)
        sandbox_provider = sandbox_provider_registry.get(
            self.provider, self.workspace_path
        )
        try:
            profile = await prepare_launch(
                sandbox_provider, self.provider, self.sandbox_id
            )
        except OSError as error:
            raise BrowserError(
                "browser_unavailable", f"The browser profile isn't usable: {error}"
            ) from None
        worker = await BrowserWorker.spawn(
            sandbox_provider,
            self.sandbox_id,
            command,
            env=env,
            runtime_missing_message=RUNTIME_MISSING_MESSAGES[self.provider],
            on_event=self._on_event,
            on_exit=self._on_exit,
        )
        try:
            if worker.chromium_installer is not None:
                await self._install_chromium(
                    sandbox_provider, command, env, worker.chromium_installer
                )
            await worker.request(
                {
                    "op": "start",
                    "profile_dir": profile,
                    "viewport": self.wanted_viewport.model_dump(),
                    "chromium_sandbox": self.provider == SandboxProviderType.HOST,
                    # Only the desktop app's host Chromium runs where a sound
                    # device is.
                    "sound": settings.DESKTOP_MODE
                    and self.provider == SandboxProviderType.HOST,
                },
                timeout=START_TIMEOUT_SECONDS,
            )
        except BaseException:
            await worker.close()
            raise
        return worker

    async def _install_chromium(
        self,
        sandbox_provider: SandboxProvider,
        command: list[str],
        env: dict[str, str],
        installer: str,
    ) -> None:
        if not settings.DESKTOP_MODE or self.provider != SandboxProviderType.HOST:
            raise BrowserError(
                "browser_unavailable", RUNTIME_MISSING_MESSAGES[self.provider]
            )
        self.status, self.install_progress = "installing", None
        self.broadcast_state()
        try:
            await self.installer.install(
                sandbox_provider,
                self.sandbox_id,
                install_command(command, installer),
                env,
                self._on_install_progress,
            )
        finally:
            self.install_progress = None
        self.status = "starting"
        self.broadcast_state()

    def _on_install_progress(self, percent: int) -> None:
        self.install_progress = percent
        self.broadcast_state()

    def _on_event(self, worker: BrowserWorker, event: dict[str, Any]) -> None:
        # A worker's first state arrives while its start op is still running.
        if worker is not self.worker and self.status != "starting":
            return
        match event.get("event"):
            case "frame":
                self.latest_frame = base64.b64decode(event["data"])
                self.latest_frame_scaled = event.get("scaled", False)
                for viewer in self.viewers:
                    viewer.offer_frame(self.latest_frame, self.latest_frame_scaled)
                return
            case "state":
                self.page = BrowserPage.model_validate(event)
        self.broadcast_state()

    def _on_exit(self, worker: BrowserWorker) -> None:
        if worker is not self.worker:
            return
        self.worker = None
        self._reset_page_state()
        self.status = "stopped"
        self.broadcast_state()

    def _reset_page_state(self) -> None:
        self._screencast = False
        self.latest_frame = None
        self.latest_frame_scaled = False
        self.page = EMPTY_PAGE.model_copy(update={"viewport": self.page.viewport})

    async def _sync_screencast(self) -> None:
        wanted = any(viewer.visible for viewer in self.viewers)
        if self.worker is None or wanted == self._screencast:
            return
        self._screencast = wanted
        with suppress(BrowserError):
            await self.worker.request(
                {"op": "screencast", "on": wanted},
                SCREENCAST_TIMEOUT_SECONDS,
            )

    async def read(
        self, fields: dict[str, Any], timeout: float | None = None
    ) -> dict[str, Any]:
        worker = await self.ensure_worker()
        return await worker.request(fields, timeout)

    async def run(self, mutation: Mutation) -> dict[str, Any]:
        release = mutation.op["op"] == "release"
        # A stop on a stopped browser must not launch Chromium.
        if release and self.worker is None:
            self.hold()
            await self.stop()
            return {"others": False}
        worker = await self.ensure_worker(
            unless_held=mutation.op["op"] in ("input", "viewport")
        )
        if mutation.taken_over:
            raise BrowserError("cancelled", "The action was cancelled.")
        mutation.worker = worker
        mutation.request_id, reply = worker.submit(mutation.op)
        try:
            result = await worker.reply(
                mutation.request_id, reply, mutation.op["op"], MUTATION_TIMEOUT_SECONDS
            )
        except BrowserError:
            if reply.cancelled():
                await self.cancel(mutation)
            raise
        if release and mutation.taken_over:
            raise BrowserError("cancelled", "The action was cancelled.")
        if release and not result["others"]:
            self.hold()
            await self.stop()
        return result

    async def cancel(self, mutation: Mutation) -> None:
        if self.worker is None or mutation.request_id is None:
            return
        try:
            await self.worker.request(
                {"op": "cancel", "target": mutation.request_id},
                CANCEL_TIMEOUT_SECONDS,
            )
        except BrowserError as error:
            # A worker that can't take a cancel could still run the action late.
            if error.code == "timeout":
                await self.stop()

    def hold(self) -> None:
        if self.worker is not None or self.status in ("starting", "installing"):
            self.held = True

    async def stop(self) -> None:
        async with self._start_lock:
            worker, self.worker = self.worker, None
            if worker is not None:
                await worker.close()
            self._reset_page_state()
            self.status, self.error = "stopped", None
        self.broadcast_state()

    async def terminate(self) -> None:
        self._closed = True
        self.control.close()
        for viewer in self.viewers:
            viewer.close(1001)
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        await self.stop()

    async def read_tab(
        self, worker: BrowserWorker | None, tab: str | None, fields: dict[str, Any]
    ) -> dict[str, Any]:
        if worker is None or worker is not self.worker:
            raise BrowserError(
                "browser_unavailable",
                "The workspace browser restarted during this call.",
            )
        return await worker.request({**fields, "tab": tab})

    async def agent_action(
        self, agent: str, owner: str, request: BrowserActionRequest
    ) -> dict[str, Any]:
        self.touch()
        fields = request.model_dump(exclude={"action"})
        match request:
            case NavigateAction(url=url):
                done = await self.control.submit_agent(
                    agent, {"op": "navigate", "url": validate_url(url), "owner": owner}
                )
                await self.read_tab(
                    done.worker,
                    done.future.result()["tab"],
                    {
                        "op": "wait_load",
                        "timeout_ms": WAIT_LOAD_TIMEOUT_MS,
                        "owner": owner,
                    },
                )
            case PageAction(action="snapshot" | "screenshot" as action):
                return await self.read({"op": action, "owner": owner})
            case PageAction(action="back"):
                done = await self.control.submit_agent(
                    agent, {"op": "back", "owner": owner}
                )
            case (
                ClickAction()
                | TypeAction()
                | PressKeyAction()
                | ScrollAction()
                | SelectAction()
            ):
                done = await self.control.submit_agent(
                    agent,
                    {"op": "act", "kind": request.action, **fields, "owner": owner},
                )
            case TabNewAction(url=None):
                done = await self.control.submit_agent(
                    agent, {"op": "tab", "action": "new", "owner": owner}
                )
            case TabNewAction(url=str(url)):
                done = await self.control.submit_agent(
                    agent,
                    {
                        "op": "tab",
                        "action": "new",
                        "url": validate_url(url),
                        "owner": owner,
                    },
                )
                await self.read_tab(
                    done.worker,
                    done.future.result()["tab"],
                    {
                        "op": "wait_load",
                        "timeout_ms": WAIT_LOAD_TIMEOUT_MS,
                        "owner": owner,
                    },
                )
            case TabAction(action=action, tab=tab):
                done = await self.control.submit_agent(
                    agent,
                    {
                        "op": "tab",
                        "action": action.removeprefix("tab_"),
                        "tab": tab,
                        "owner": owner,
                    },
                )
            case DialogAction():
                done = await self.control.submit_agent(
                    agent, {"op": "dialog", **fields, "owner": owner}
                )
            case WaitForAction(text=text, seconds=seconds):
                worker = await self.ensure_worker()
                waited = await worker.request(
                    {
                        "op": "wait_for",
                        "text": text,
                        "timeout_ms": int(seconds * 1000),
                        "owner": owner,
                    }
                )
                return await self.read_tab(
                    worker, waited["tab"], {"op": "snapshot", "owner": owner}
                )
            case ConsoleAction():
                return await self.read({"op": "console", **fields, "owner": owner})
            case PageAction(action="stop"):
                done = await self.control.submit_agent(
                    agent, {"op": "release", "owner": owner}
                )
                others = done.future.result()["others"]
                return {"status": "tabs_closed" if others else "stopped"}
        return await self.read_tab(
            done.worker, done.future.result()["tab"], {"op": "snapshot", "owner": owner}
        )


class BrowserRegistry:
    def __init__(self) -> None:
        self._sandboxes: dict[str, BrowserSandbox] = {}
        self._installer = ChromiumInstaller()

    def sandbox(
        self, sandbox_id: str, provider: SandboxProviderType, workspace_path: str
    ) -> BrowserSandbox:
        sandbox = self._sandboxes.get(sandbox_id)
        if sandbox is None:
            sandbox = self._sandboxes[sandbox_id] = BrowserSandbox(
                sandbox_id, provider, workspace_path, self._installer
            )
        return sandbox

    async def terminate_for_sandbox(self, sandbox_id: str) -> None:
        sandbox = self._sandboxes.pop(sandbox_id, None)
        if sandbox is not None:
            await sandbox.terminate()
        await asyncio.to_thread(
            shutil.rmtree, profile_path(sandbox_id), ignore_errors=True
        )

    async def terminate_all(self) -> None:
        sandboxes = list(self._sandboxes.values())
        self._sandboxes.clear()
        # A start waiting on the download holds its sandbox's start lock.
        await self._installer.close()
        await asyncio.gather(*(sandbox.terminate() for sandbox in sandboxes))

    async def close_idle(self, ttl: float) -> None:
        now = time.monotonic()
        for sandbox in list(self._sandboxes.values()):
            idle_since = sandbox.idle_since
            if idle_since is not None and now - idle_since >= ttl:
                await sandbox.stop()


browser_registry = BrowserRegistry()
