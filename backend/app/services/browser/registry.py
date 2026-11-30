import asyncio
import base64
import json
import logging
import shutil
import time
from collections import deque
from collections.abc import Coroutine
from contextlib import suppress
from functools import partial
from typing import Any, Literal

from fastapi import WebSocket

from app.constants import (
    WS_CLOSE_SLOW_VIEWER,
    WS_MSG_CONTROL,
    WS_MSG_ERROR,
    WS_MSG_STATE,
)
from app.core.config import get_settings
from app.models.schemas.browser import (
    BrowserActionRequest,
    BrowserClientMessage,
    BrowserClick,
    BrowserConsole,
    BrowserDialog,
    BrowserNavigate,
    BrowserNoArgs,
    BrowserPressKey,
    BrowserScroll,
    BrowserSelect,
    BrowserTabs,
    BrowserType,
    BrowserWaitFor,
    ControlMessage,
    DialogMessage,
    FrameAckMessage,
    HistoryMessage,
    KeyMessage,
    MouseMessage,
    NavigateMessage,
    TabMessage,
    TabNewMessage,
    TabsList,
    TabsNew,
    TabsSelect,
    TextMessage,
    ViewMessage,
    WheelMessage,
)
from app.services.browser.control import (
    AgentRef,
    BrowserControl,
    BrowserError,
    Mutation,
)
from app.services.browser.launch import (
    clear_stale_lock,
    install_command,
    profile_dir,
    profile_path,
    spawn_command,
    validate_url,
    worker_env,
)
from app.services.browser.process import (
    RUNTIME_MISSING_MESSAGE,
    BrowserWorker,
    ChromiumInstaller,
)
from app.services.sandbox_providers import SandboxProviderType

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
DEFAULT_VIEWPORT = {"width": 1280, "height": 800}
SCREENCAST_QUALITY = 60

BrowserStatus = Literal["installing", "starting", "ready", "stopped", "unavailable"]


class BrowserViewer:
    def __init__(self, websocket: WebSocket) -> None:
        self.websocket = websocket
        self.visible = False
        self.waiting: bytes | None = None
        self.sent_at: float | None = None
        self.close_code: int | None = None
        self._texts: deque[str] = deque()
        self._state: str | None = None
        self._wake = asyncio.Event()

    def send_json(self, message: dict[str, Any]) -> None:
        self._texts.append(json.dumps(message))
        self._wake.set()

    def send_state(self, message: dict[str, Any]) -> None:
        self._state = json.dumps(message)
        self._wake.set()

    def offer_frame(self, data: bytes) -> None:
        if self.visible:
            self.waiting = data
            self._wake.set()

    def ack(self) -> None:
        self.sent_at = None
        self._wake.set()

    def close(self, code: int) -> None:
        self.close_code = code
        self._wake.set()

    async def run(self) -> int:
        try:
            while self.close_code is None:
                self._wake.clear()
                while self._texts:
                    await self.websocket.send_text(self._texts.popleft())
                if self._state is not None:
                    state, self._state = self._state, None
                    await self.websocket.send_text(state)
                if self.sent_at is None and self.waiting is not None:
                    frame, self.waiting = self.waiting, None
                    self.sent_at = time.monotonic()
                    await self.websocket.send_bytes(frame)
                await self._wait()
        except (RuntimeError, OSError):
            return 1000
        return self.close_code

    async def _wait(self) -> None:
        timeout = None
        if self.sent_at is not None:
            timeout = self.sent_at + VIEWER_ACK_TIMEOUT_SECONDS - time.monotonic()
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
        installer: ChromiumInstaller,
    ) -> None:
        self.sandbox_id = sandbox_id
        self.provider = provider
        self.installer = installer
        self.control = BrowserControl(
            self, on_change=self.broadcast_state, on_takeover=self._ack_takeover
        )
        self.worker: BrowserWorker | None = None
        self.status: BrowserStatus = "stopped"
        self.install_progress: int | None = None
        self.error: BrowserError | None = None
        self.viewers: set[BrowserViewer] = set()
        self.latest_frame: bytes | None = None
        self.tabs: list[dict[str, Any]] = []
        self.active_tab: str | None = None
        self.loading = False
        self.viewport = dict(DEFAULT_VIEWPORT)
        self.wanted_viewport = dict(DEFAULT_VIEWPORT)
        self.dialog: dict[str, Any] | None = None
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

    def state_message(self) -> dict[str, Any]:
        active = next((t for t in self.tabs if t["id"] == self.active_tab), None)
        agent = self.control.agent
        return {
            "type": WS_MSG_STATE,
            "status": self.status,
            "install_progress": self.install_progress,
            "tabs": [{**t, "active": t["id"] == self.active_tab} for t in self.tabs],
            "url": active["url"] if active else "",
            "title": active["title"] if active else "",
            "loading": self.loading,
            "viewport": self.viewport,
            "control": self.control.state,
            "agent_chat": (
                {"id": agent.chat_id, "title": agent.title} if agent else None
            ),
            "dialog": self.dialog,
            "error": self.error.body() if self.error else None,
        }

    def broadcast_state(self) -> None:
        message = self.state_message()
        for viewer in self.viewers:
            viewer.send_state(message)

    def _ack_takeover(self) -> None:
        for viewer in self.viewers:
            viewer.send_json({"type": WS_MSG_CONTROL, "control": "user"})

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
        self, viewer: BrowserViewer, width: int, height: int, visible: bool
    ) -> None:
        self.touch()
        shown = visible and not viewer.visible
        viewer.visible = visible
        if not visible:
            viewer.waiting = None
            await self._sync_screencast()
            return
        self.wanted_viewport = {"width": width, "height": height}
        if self.worker is None:
            self._spawn(self._start_quietly(viewer))
            return
        if self.wanted_viewport != self.viewport:
            await self.user_input(
                viewer, {"op": "viewport", **self.wanted_viewport}, passive=True
            )
        if shown:
            if self.latest_frame is not None:
                viewer.offer_frame(self.latest_frame)
            else:
                self._spawn(self._attach_screenshot(viewer))
        await self._sync_screencast()

    async def handle_message(
        self, viewer: BrowserViewer, message: BrowserClientMessage
    ) -> None:
        try:
            await self._handle_message(viewer, message)
        except BrowserError as error:
            viewer.send_json({"type": WS_MSG_ERROR, **error.body()})

    async def _handle_message(
        self, viewer: BrowserViewer, message: BrowserClientMessage
    ) -> None:
        match message:
            case ViewMessage(width=width, height=height, visible=visible):
                await self.view(viewer, width, height, visible)
            case FrameAckMessage():
                viewer.ack()
            case MouseMessage() | WheelMessage() | KeyMessage() | TextMessage():
                fields = message.model_dump(exclude={"type"})
                await self.user_input(
                    viewer, {"op": "input", "kind": message.type, **fields}
                )
            case NavigateMessage(url=url):
                await self.user_input(
                    viewer, {"op": "navigate", "url": validate_url(url)}
                )
            case HistoryMessage(type=op):
                await self.user_input(viewer, {"op": op})
            case TabMessage(type=kind, tab=tab):
                action = kind.removeprefix("tab_")
                await self.user_input(
                    viewer, {"op": "tab", "action": action, "tab": tab}
                )
            case TabNewMessage(url=url):
                fields = {"url": validate_url(url)} if url else {}
                await self.user_input(viewer, {"op": "tab", "action": "new", **fields})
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
        if isinstance(error, BrowserError):
            viewer.send_json({"type": WS_MSG_ERROR, **error.body()})

    async def _start_quietly(self, viewer: BrowserViewer) -> None:
        with suppress(BrowserError):
            await self.ensure_worker()
            if viewer.visible and self.wanted_viewport != self.viewport:
                await self.user_input(
                    viewer, {"op": "viewport", **self.wanted_viewport}, passive=True
                )

    async def _attach_screenshot(self, viewer: BrowserViewer) -> None:
        with suppress(BrowserError):
            shot = await self.read(
                {"op": "screenshot"}, timeout=ATTACH_SCREENSHOT_TIMEOUT_SECONDS
            )
            if viewer.waiting is None and viewer.sent_at is None:
                viewer.offer_frame(base64.b64decode(shot["jpeg_b64"]))

    async def ensure_worker(self) -> BrowserWorker:
        async with self._start_lock:
            if self._closed:
                raise BrowserError(
                    "browser_unavailable", "The workspace browser closed."
                )
            if self.worker is not None:
                return self.worker
            self.status, self.error = "starting", None
            self.broadcast_state()
            try:
                self.worker = await self._launch()
            except BrowserError as error:
                self.status, self.error = "unavailable", error
                self.broadcast_state()
                raise
            self.status = "ready"
            self.broadcast_state()
            await self._sync_screencast()
            return self.worker

    async def _launch(self) -> BrowserWorker:
        command = spawn_command(self.provider)
        try:
            profile = profile_dir(self.sandbox_id)
            clear_stale_lock(profile)
        except OSError as error:
            raise BrowserError(
                "browser_unavailable", f"The browser profile isn't usable: {error}"
            ) from None
        worker = await BrowserWorker.spawn(
            command, env=worker_env(), on_event=self._on_event, on_exit=self._on_exit
        )
        try:
            if worker.chromium_installer is not None:
                await self._install_chromium(command, worker.chromium_installer)
            await worker.request(
                {
                    "op": "start",
                    "profile_dir": str(profile),
                    "viewport": self.wanted_viewport,
                    "sandbox": True,
                },
                timeout=START_TIMEOUT_SECONDS,
            )
        except BaseException:
            await worker.close()
            raise
        return worker

    async def _install_chromium(self, command: list[str], installer: str) -> None:
        if not settings.DESKTOP_MODE:
            raise BrowserError("browser_unavailable", RUNTIME_MISSING_MESSAGE)
        self.status, self.install_progress = "installing", None
        self.broadcast_state()
        try:
            await self.installer.install(
                install_command(command, installer),
                worker_env(),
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
                for viewer in self.viewers:
                    viewer.offer_frame(self.latest_frame)
                return
            case "state":
                self.tabs = event["tabs"]
                self.active_tab = event["active"]
                self.loading = event["loading"]
                self.viewport = event["viewport"]
                self.dialog = event["dialog"]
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
        self.tabs, self.active_tab, self.loading, self.dialog = [], None, False, None

    async def _sync_screencast(self) -> None:
        wanted = any(viewer.visible for viewer in self.viewers)
        if self.worker is None or wanted == self._screencast:
            return
        self._screencast = wanted
        with suppress(BrowserError):
            await self.worker.request(
                {"op": "screencast", "on": wanted, "quality": SCREENCAST_QUALITY},
                SCREENCAST_TIMEOUT_SECONDS,
            )

    async def read(
        self, fields: dict[str, Any], timeout: float | None = None
    ) -> dict[str, Any]:
        worker = await self.ensure_worker()
        return await worker.request(fields, timeout)

    async def run(self, mutation: Mutation) -> dict[str, Any]:
        worker = await self.ensure_worker()
        if mutation.taken_over:
            raise BrowserError("cancelled", "The action was cancelled.")
        mutation.request_id, reply = worker.submit(mutation.op)
        try:
            return await worker.reply(
                mutation.request_id, reply, mutation.op["op"], MUTATION_TIMEOUT_SECONDS
            )
        except BrowserError:
            if reply.cancelled():
                await self.cancel(mutation)
            raise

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

    async def agent_action(
        self, agent: AgentRef, request: BrowserActionRequest
    ) -> dict[str, Any]:
        self.touch()
        match request:
            case BrowserNavigate(args=args):
                await self._agent_mutation(
                    agent, {"op": "navigate", "url": validate_url(args.url)}
                )
                await self.read({"op": "wait_load", "timeout_ms": WAIT_LOAD_TIMEOUT_MS})
            case BrowserNoArgs(action="snapshot"):
                pass
            case BrowserNoArgs(action="screenshot"):
                return await self._screenshot()
            case BrowserNoArgs(action="back"):
                await self._agent_mutation(agent, {"op": "back"})
            case BrowserClick(args=args):
                await self._act(agent, "click", ref=args.ref, double=args.double)
            case BrowserType(args=args):
                await self._act(
                    agent, "type", ref=args.ref, text=args.text, submit=args.submit
                )
            case BrowserPressKey(args=args):
                await self._act(agent, "press", key=args.key)
            case BrowserScroll(args=args):
                await self._act(agent, "scroll", dy=args.dy)
            case BrowserSelect(args=args):
                await self._act(agent, "select", ref=args.ref, values=args.values)
            case BrowserTabs(args=TabsList()):
                pass
            case BrowserTabs(args=TabsNew(url=None)):
                await self._agent_mutation(agent, {"op": "tab", "action": "new"})
            case BrowserTabs(args=TabsNew(url=str(url))):
                await self._agent_mutation(
                    agent, {"op": "tab", "action": "new", "url": validate_url(url)}
                )
                await self.read({"op": "wait_load", "timeout_ms": WAIT_LOAD_TIMEOUT_MS})
            case BrowserTabs(args=TabsSelect(action=action, tab=tab)):
                await self._agent_mutation(
                    agent, {"op": "tab", "action": action, "tab": tab}
                )
            case BrowserDialog(args=args):
                await self._agent_mutation(
                    agent, {"op": "dialog", "accept": args.accept, "text": args.text}
                )
            case BrowserWaitFor(args=args):
                await self.read(
                    {
                        "op": "wait_for",
                        "text": args.text,
                        "timeout_ms": int(args.seconds * 1000),
                    }
                )
            case BrowserConsole(args=args):
                return await self.read({"op": "console", "clear": args.clear})
        return await self._page_state()

    async def _act(self, agent: AgentRef, kind: str, **fields: Any) -> None:
        await self._agent_mutation(agent, {"op": "act", "kind": kind, **fields})

    async def _agent_mutation(self, agent: AgentRef, op: dict[str, Any]) -> None:
        if self.dialog is not None and op["op"] not in ("dialog", "tab"):
            raise BrowserError(
                "dialog_open",
                f"A page dialog is open: '{self.dialog['message']}'. Answer it "
                "with browser_dialog.",
            )
        await self.control.submit_agent(agent, op)

    async def _screenshot(self) -> dict[str, Any]:
        shot = await self.read({"op": "screenshot"})
        active = self._active_tab()
        return {**shot, "url": active["url"], "title": active["title"]}

    def _active_tab(self) -> dict[str, Any]:
        return next(
            (t for t in self.tabs if t["id"] == self.active_tab),
            {"id": self.active_tab, "url": "", "title": ""},
        )

    async def _page_state(self) -> dict[str, Any]:
        try:
            page = await self.read({"op": "snapshot"})
        except BrowserError as error:
            if error.code != "dialog_open":
                raise
            active = self._active_tab()
            page = {
                "tab": active["id"],
                "url": active["url"],
                "title": active["title"],
                "snapshot": None,
            }
        state = self.state_message()
        return {**page, "tabs": state["tabs"], "dialog": state["dialog"]}


class BrowserRegistry:
    def __init__(self) -> None:
        self._sandboxes: dict[str, BrowserSandbox] = {}
        self._installer = ChromiumInstaller()

    def sandbox(self, sandbox_id: str, provider: SandboxProviderType) -> BrowserSandbox:
        sandbox = self._sandboxes.get(sandbox_id)
        if sandbox is None:
            sandbox = self._sandboxes[sandbox_id] = BrowserSandbox(
                sandbox_id, provider, self._installer
            )
        return sandbox

    async def agent_action(
        self,
        sandbox_id: str,
        provider: SandboxProviderType,
        agent: AgentRef,
        request: BrowserActionRequest,
    ) -> dict[str, Any]:
        return await self.sandbox(sandbox_id, provider).agent_action(agent, request)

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
        await asyncio.gather(*(sandbox.terminate() for sandbox in sandboxes))
        await self._installer.close()

    async def close_idle(self, ttl: float) -> None:
        now = time.monotonic()
        for sandbox in list(self._sandboxes.values()):
            idle_since = sandbox.idle_since
            if idle_since is not None and now - idle_since >= ttl:
                await sandbox.stop()


browser_registry = BrowserRegistry()
