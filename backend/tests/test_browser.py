import asyncio
import json
import logging
import os
import shutil
import socket
import subprocess
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, NoReturn, cast, get_args

import httpx
import pytest
import pytest_asyncio
from fastapi import WebSocket
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.endpoints import websocket as websocket_endpoint
from app.constants import (
    REDIS_KEY_USER_CHATS_LIVE,
    WS_CLOSE_AUTH_FAILED,
    WS_CLOSE_SANDBOX_NOT_FOUND,
    WS_CLOSE_SLOW_VIEWER,
)
from app.core.security import create_mcp_access_token, create_scoped_mcp_token
from app.core.user_manager import password_fingerprint
from app.models.db_models.channel import Channel
from app.models.db_models.chat import Chat
from app.models.db_models.user import User
from app.models.db_models.workspace import Workspace
from app.models.schemas.browser import (
    BROWSER_CONTROL_ACTIONS,
    BrowserActionRequest,
    BrowserErrorMessage,
    BrowserStateMessage,
)
from app.services import chat_events
from app.services.browser import launch
from app.services.browser import registry as registry_module
from app.services.browser.control import BrowserError, Mutation
from app.services.browser.process import BrowserWorker
from app.services.browser.registry import (
    COMPACT_CYCLE_SECONDS,
    DEFAULT_VIEWPORT,
    BrowserSandbox,
    BrowserViewer,
    browser_registry,
)
from app.services.exceptions import SandboxException
from app.services.sandbox_providers import SandboxProvider, SandboxProviderType
from app.services.sandbox_providers.docker_provider import (
    DOCKER_SANDBOX_CONTAINER_PREFIX,
    LocalDockerProvider,
)
from app.utils.cache import CacheError, CachePubSub, CacheStore

from tests.conftest import FakeBrowserWorker, LoginClient, UserFactory
from tests.helpers import (
    EndpointCache,
    create_authenticated_workspace,
    create_chat_row,
)

pytestmark = pytest.mark.anyio

FILE_URL = "file:///etc/passwd"
SENTINEL = "SECRET-SENTINEL-1"
COOKIE = {
    "name": "sid",
    "value": "v",
    "domain": ".example.com",
    "path": "/",
    "httpOnly": True,
    "secure": True,
}
INVALID_COOKIES_RESULT = {
    "type": "cookies_result",
    "id": "r1",
    "error": {
        "code": "invalid_request",
        "message": "The import was rejected as invalid. Nothing was applied.",
    },
}
NODE = shutil.which("node")
BROWSER_ACTIONS = frozenset(
    action
    for model in get_args(get_args(BrowserActionRequest)[0])
    for action in get_args(model.model_fields["action"].annotation)
)
BROWSER_READ_ACTIONS = frozenset(
    {"snapshot", "screenshot", "wait_for", "console", "stop"}
)
BROWSER_ACTION_ARGS: dict[str, dict[str, Any]] = {
    "navigate": {"url": "https://example.com"},
    "click": {"ref": "e1"},
    "type": {"ref": "e1", "text": "x"},
    "press_key": {"key": "Enter"},
    "scroll": {"dy": 100},
    "select": {"ref": "e1", "values": ["a"]},
    "tab_select": {"tab": "t1"},
    "tab_close": {"tab": "t1"},
    "dialog": {"accept": True},
}
READY_STATE = BrowserStateMessage(
    status="ready",
    install_progress=None,
    tabs=[],
    url="",
    loading=False,
    viewport=DEFAULT_VIEWPORT,
    control="idle",
    agent_chat=None,
    dialog=None,
    error=None,
    held=False,
)
VIEWER_ERROR = BrowserErrorMessage(code="input_failed", message="Input failed.")
CHROME_FOR_TESTING_PLIST = """<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>CFBundleExecutable</key>
	<string>Google Chrome for Testing</string>
	<key>CFBundleIdentifier</key>
	<string>com.google.chrome.for.testing</string>
</dict>
</plist>
"""


@dataclass
class BrowserChat:
    user: User
    workspace: Workspace
    chat: Chat
    user_token: str

    def agent_token(self, chat: Chat | None = None) -> str:
        return create_mcp_access_token(
            str(self.user.id),
            self.user.hashed_password,
            frozenset(),
            str((chat or self.chat).id),
        )

    @property
    def sandbox(self) -> BrowserSandbox:
        return browser_registry.sandbox(
            self.workspace.sandbox_id,
            SandboxProviderType.HOST,
            self.workspace.workspace_path,
        )


class AgentActionProbe:
    # Stands in for BrowserSandbox.agent_action and records the pane requests
    # already published when it is entered.
    def __init__(self, live: CachePubSub, error: BrowserError | None = None) -> None:
        self.live = live
        self.error = error
        self.seen_on_entry: list[list[dict[str, Any]]] = []

    async def __call__(
        self, agent: str, owner: str, request: BrowserActionRequest
    ) -> dict[str, Any]:
        self.seen_on_entry.append(await pane_requests(self.live))
        if self.error:
            raise self.error
        return {"probe": request.action}


class FakeBrowserSocket:
    def __init__(self, token: str) -> None:
        self.frames: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.texts: list[tuple[float, dict[str, Any]]] = []
        self.binary: list[bytes] = []
        self.close_code: int | None = None
        self.push({"type": "auth", "token": token})

    async def accept(self) -> None:
        pass

    async def receive(self) -> dict[str, Any]:
        return await self.frames.get()

    async def send_text(self, payload: str) -> None:
        self.texts.append((time.time(), json.loads(payload)))

    async def send_bytes(self, data: bytes) -> None:
        self.binary.append(data)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.close_code = code

    def push(self, message: dict[str, Any]) -> None:
        self.frames.put_nowait(
            {"type": "websocket.receive", "text": json.dumps(message)}
        )

    def disconnect(self) -> None:
        self.frames.put_nowait({"type": "websocket.disconnect"})

    def messages(self, kind: str) -> list[dict[str, Any]]:
        return [message for _, message in self.texts if message["type"] == kind]


class FakeClock:
    def __init__(self) -> None:
        self.now = 100.0

    def monotonic(self) -> float:
        return self.now


class RecordingViewerSocket:
    def __init__(self) -> None:
        self.sent: list[bytes | str] = []
        self.state_gate: asyncio.Event | None = None

    async def send_text(self, payload: str) -> None:
        kind = json.loads(payload)["type"]
        if kind == "state" and self.state_gate is not None:
            await self.state_gate.wait()
        self.sent.append(kind)

    async def send_bytes(self, data: bytes) -> None:
        self.sent.append(data)

    def frames(self) -> list[bytes]:
        return [item for item in self.sent if isinstance(item, bytes)]


class SimulatedLink:
    # Serializes frames at `bandwidth` bytes/s, then acks them `base_rtt` later.
    def __init__(self, bandwidth: float, base_rtt: float) -> None:
        self.bandwidth = bandwidth
        self.base_rtt = base_rtt
        self.free_at = 0.0
        self.ack_times: list[float] = []
        self.seen = 0

    async def step(
        self, viewer: BrowserViewer, socket: RecordingViewerSocket, clock: FakeClock
    ) -> int:
        while viewer.waiting is None:
            await offer(viewer, 50_000)
            self.track(socket, clock)
        clock.now = self.ack_times.pop(0)
        await ack(viewer)
        self.track(socket, clock)
        return len(viewer.frames)

    def track(self, socket: RecordingViewerSocket, clock: FakeClock) -> None:
        for frame in socket.frames()[self.seen :]:
            self.free_at = max(self.free_at, clock.now) + len(frame) / self.bandwidth
            self.ack_times.append(self.free_at + self.base_rtt)
        self.seen = len(socket.frames())


async def wait_until(predicate: Callable[[], object], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise TimeoutError("condition not met before timeout")
        await asyncio.sleep(0.01)


async def settle() -> None:
    for _ in range(10):
        await asyncio.sleep(0)


async def offer(viewer: BrowserViewer, size: int, label: bytes = b"f") -> bytes:
    data = label.ljust(size, b".")
    viewer.offer_frame(data)
    await settle()
    return data


async def ack(viewer: BrowserViewer) -> None:
    viewer.ack()
    await settle()


@asynccontextmanager
async def running_viewer(
    max_in_flight: int = 1,
) -> AsyncIterator[tuple[BrowserViewer, RecordingViewerSocket]]:
    socket = RecordingViewerSocket()
    viewer = BrowserViewer(cast(WebSocket, socket))
    viewer.max_in_flight = max_in_flight
    viewer.set_visible(True)
    task = asyncio.create_task(viewer.run())
    try:
        yield viewer, socket
    finally:
        viewer.close(1000)
        await asyncio.wait_for(task, 1.0)


async def warm(
    viewer: BrowserViewer, clock: FakeClock, size: int, cycle: float, count: int = 3
) -> None:
    for _ in range(count):
        await offer(viewer, size)
        clock.now += cycle
        await ack(viewer)


def serve_browser(
    sandbox_id: str, token: str
) -> tuple[FakeBrowserSocket, "asyncio.Task[None]"]:
    browser_socket = FakeBrowserSocket(token)
    task = asyncio.create_task(
        websocket_endpoint.browser_websocket(
            cast(WebSocket, browser_socket), sandbox_id
        )
    )
    return browser_socket, task


async def open_viewer(
    setup: BrowserChat, *, visible: bool = False
) -> tuple[FakeBrowserSocket, "asyncio.Task[None]"]:
    browser_socket, task = serve_browser(setup.workspace.sandbox_id, setup.user_token)
    await wait_until(lambda: browser_socket.messages("state"))
    if visible:
        browser_socket.push(
            {"type": "view", "width": 1280, "height": 800, "visible": True}
        )
        await wait_until(lambda: setup.sandbox.status == "ready")
    return browser_socket, task


async def close_viewer(
    browser_socket: FakeBrowserSocket, task: "asyncio.Task[None]"
) -> None:
    browser_socket.disconnect()
    await asyncio.wait_for(task, 5.0)


async def browser_call(
    client: httpx.AsyncClient, token: str, action: str, /, **args: Any
) -> httpx.Response:
    return await client.post(
        "/api/v1/chat/browser",
        json={"action": action, **args},
        headers={"Authorization": f"Bearer {token}"},
    )


async def agent_call(
    client: httpx.AsyncClient, token: str, action: str, /, **args: Any
) -> dict[str, Any]:
    response = await browser_call(client, token, action, **args)
    assert response.status_code == 200, response.text
    return dict(response.json())


def user_has_control(browser_socket: FakeBrowserSocket) -> bool:
    states = browser_socket.messages("state")
    return bool(states) and states[-1]["control"] == "user"


def error_code(body: dict[str, Any]) -> str | None:
    error = body.get("error")
    return error["code"] if error else None


def cookies_import(request_id: str, cookie: dict[str, Any]) -> dict[str, Any]:
    return {"type": "cookies_import", "id": request_id, "cookies": [cookie]}


async def pane_requests(live: CachePubSub) -> list[dict[str, Any]]:
    events = []
    while (message := await live.get_message(timeout=0.01)) is not None:
        event = json.loads(message["data"])
        if event["kind"] == "pane_requested":
            events.append(event)
    return events


@asynccontextmanager
async def unavailable_cache() -> AsyncIterator[CacheStore]:
    raise CacheError("cache down")
    yield


def fail_if_called(*_args: Any) -> NoReturn:
    raise AssertionError("an oversized frame was parsed")


async def missing_container(
    provider: LocalDockerProvider, sandbox_id: str, name: str, content: bytes
) -> None:
    raise SandboxException(f"Container {sandbox_id} not found")


@pytest_asyncio.fixture
async def setup(
    db_session: AsyncSession, create_user: UserFactory, login: LoginClient
) -> BrowserChat:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, title="Chat A")
    return BrowserChat(
        user, workspace, chat, headers["Authorization"].removeprefix("Bearer ")
    )


@pytest_asyncio.fixture
async def live(setup: BrowserChat, endpoint_cache: EndpointCache) -> CachePubSub:
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(REDIS_KEY_USER_CHATS_LIVE.format(user_id=setup.user.id))
    return pubsub


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> FakeClock:
    fake = FakeClock()
    monkeypatch.setattr(
        registry_module, "time", SimpleNamespace(monotonic=fake.monotonic)
    )
    return fake


@pytest.mark.parametrize("action", sorted(BROWSER_ACTIONS))
async def test_control_actions_request_the_browser_pane_and_reads_do_not(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    setup: BrowserChat,
    live: CachePubSub,
    fake_browser: FakeBrowserWorker,
    action: str,
) -> None:
    probe = AgentActionProbe(live)
    monkeypatch.setattr(BrowserSandbox, "agent_action", probe)

    body = await agent_call(
        client, setup.agent_token(), action, **BROWSER_ACTION_ARGS.get(action, {})
    )

    assert BROWSER_CONTROL_ACTIONS | BROWSER_READ_ACTIONS == BROWSER_ACTIONS
    assert not BROWSER_CONTROL_ACTIONS & BROWSER_READ_ACTIONS
    assert body == {"result": {"probe": action}}
    expected = (
        [
            {
                "kind": "pane_requested",
                "chat_id": str(setup.chat.id),
                "channel_id": None,
                "view": "browser",
            }
        ]
        if action in BROWSER_CONTROL_ACTIONS
        else []
    )
    assert probe.seen_on_entry == [expected]
    assert await pane_requests(live) == []


async def test_rejected_browser_calls_request_no_pane(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    endpoint_cache: EndpointCache,
    setup: BrowserChat,
    live: CachePubSub,
) -> None:
    _headers, intruder, _workspace = await create_authenticated_workspace(
        db_session, create_user, login, email="intruder@example.com", username="intr"
    )
    intruder_live = endpoint_cache.store.pubsub()
    await intruder_live.subscribe(REDIS_KEY_USER_CHATS_LIVE.format(user_id=intruder.id))
    intruder_token = create_mcp_access_token(
        str(intruder.id), intruder.hashed_password, frozenset(), str(setup.chat.id)
    )
    url = {"url": "https://example.com"}

    by_user = await browser_call(client, setup.user_token, "navigate", **url)
    by_intruder = await browser_call(client, intruder_token, "navigate", **url)
    setup.workspace.deleted_at = datetime.now(timezone.utc)
    await db_session.commit()
    deleted = await browser_call(client, setup.agent_token(), "navigate", **url)

    assert [by_user.status_code, by_intruder.status_code, deleted.status_code] == [
        400,
        404,
        404,
    ]
    assert await pane_requests(live) == []
    assert await pane_requests(intruder_live) == []


async def test_a_failed_publish_keeps_the_browser_result(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    setup: BrowserChat,
    live: CachePubSub,
    fake_browser: FakeBrowserWorker,
) -> None:
    monkeypatch.setattr(BrowserSandbox, "agent_action", AgentActionProbe(live))
    monkeypatch.setattr(chat_events, "cache_connection", unavailable_cache)

    body = await agent_call(
        client, setup.agent_token(), "navigate", url="https://example.com"
    )

    assert body == {"result": {"probe": "navigate"}}


async def test_a_channel_members_browser_call_names_its_channel(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    setup: BrowserChat,
    live: CachePubSub,
    fake_browser: FakeBrowserWorker,
) -> None:
    channel = Channel(user_id=setup.user.id, workspace_id=setup.workspace.id, name="C")
    db_session.add(channel)
    await db_session.flush()
    member = await create_chat_row(db_session, setup.user, setup.workspace)
    member.channel_id = channel.id
    await db_session.commit()
    probe = AgentActionProbe(live)
    monkeypatch.setattr(BrowserSandbox, "agent_action", probe)

    await agent_call(client, setup.agent_token(member), "click", ref="e1")

    assert probe.seen_on_entry == [
        [
            {
                "kind": "pane_requested",
                "chat_id": str(member.id),
                "channel_id": str(channel.id),
                "view": "browser",
            }
        ]
    ]


async def test_pane_request_precedes_a_failing_browser_action(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    setup: BrowserChat,
    live: CachePubSub,
    fake_browser: FakeBrowserWorker,
) -> None:
    probe = AgentActionProbe(live, BrowserError("human_has_control", "Paused"))
    monkeypatch.setattr(BrowserSandbox, "agent_action", probe)

    body = await agent_call(
        client, setup.agent_token(), "navigate", url="https://example.com"
    )

    assert body == {"error": {"code": "human_has_control", "message": "Paused"}}
    assert [len(seen) for seen in probe.seen_on_entry] == [1]


async def test_browser_route_rejects_user_tokens(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    response = await browser_call(client, setup.user_token, "snapshot")

    assert response.status_code == 400
    assert fake_browser.entries() == []


async def test_browser_route_rejects_a_chat_of_another_user(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
) -> None:
    _headers, intruder, _workspace = await create_authenticated_workspace(
        db_session, create_user, login, email="intruder@example.com", username="intr"
    )
    token = create_mcp_access_token(
        str(intruder.id), intruder.hashed_password, frozenset(), str(setup.chat.id)
    )

    response = await browser_call(client, token, "snapshot")

    assert response.status_code == 404
    assert fake_browser.entries() == []


@pytest.mark.parametrize("deleted", ["chat", "workspace"])
async def test_browser_route_rejects_a_deleted_chat_or_workspace(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    deleted: str,
) -> None:
    getattr(setup, deleted).deleted_at = datetime.now(timezone.utc)
    await db_session.commit()

    response = await browser_call(client, setup.agent_token(), "snapshot")

    assert response.status_code == 404
    assert fake_browser.entries() == []


async def test_browser_route_scoped_token_cannot_reach_another_workspace(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
) -> None:
    other = Workspace(
        name="Other",
        user_id=setup.user.id,
        sandbox_id="sandbox-other",
        sandbox_provider="docker",
        workspace_path="/tmp/other",
        source_type="empty",
    )
    db_session.add(other)
    await db_session.commit()
    token = create_scoped_mcp_token(
        {
            "sub": str(setup.user.id),
            "wid": str(other.id),
            "cid": str(setup.chat.id),
            "did": [],
            "pwd": password_fingerprint(setup.user.hashed_password),
        }
    )

    response = await browser_call(client, token, "snapshot")

    assert response.status_code == 404
    assert fake_browser.entries() == []


async def test_docker_workspace_runs_the_browser_in_its_container(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
) -> None:
    setup.workspace.sandbox_provider = "docker"
    await db_session.commit()
    token = create_scoped_mcp_token(
        {
            "sub": str(setup.user.id),
            "wid": str(setup.workspace.id),
            "cid": str(setup.chat.id),
            "did": [],
            "pwd": password_fingerprint(setup.user.hashed_password),
        }
    )
    fake_browser.release()

    body = await agent_call(client, token, "snapshot")

    assert error_code(body) is None
    assert body["result"]["snapshot"] == "- button [ref=e1]"
    assert fake_browser.written == [
        (
            setup.workspace.sandbox_id,
            "agentrove-browser-worker.cjs",
            launch.WORKER_SCRIPT.read_bytes(),
        )
    ]
    [start] = fake_browser.ops("start")
    assert start["chromium_sandbox"] is False
    assert start["sound"] is False
    assert start["profile_dir"] == "/home/user/.cache/agentrove-browser"


@pytest.mark.parametrize("missing", ["playwright", "chromium"])
async def test_a_docker_container_without_the_runtime_asks_to_recreate_the_workspace(
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    missing: str,
) -> None:
    setup.workspace.sandbox_provider = "docker"
    await db_session.commit()
    if missing == "playwright":
        monkeypatch.setenv("FAKE_BROWSER_PLAYWRIGHT_MISSING", "1")
    else:
        monkeypatch.setattr(registry_module.settings, "DESKTOP_MODE", True)
        monkeypatch.setenv("FAKE_BROWSER_CHROMIUM", str(tmp_path / "chromium"))
    fake_browser.release()
    browser_socket, task = await open_viewer(setup)

    view_visible(browser_socket)
    await wait_until(lambda: setup.sandbox.status == "unavailable")
    await close_viewer(browser_socket, task)

    assert browser_socket.messages("state")[-1]["error"] == {
        "code": "browser_unavailable",
        "message": launch.RUNTIME_MISSING_MESSAGES[SandboxProviderType.DOCKER],
    }
    assert not [e for e in fake_browser.entries() if "installer" in e]
    assert fake_browser.ops("start") == []


async def test_an_unreachable_docker_container_is_reported_unavailable(
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    setup.workspace.sandbox_provider = "docker"
    await db_session.commit()
    monkeypatch.setattr(LocalDockerProvider, "write_tmp_file", missing_container)
    browser_socket, task = await open_viewer(setup)

    view_visible(browser_socket)
    await wait_until(lambda: setup.sandbox.status == "unavailable")
    await close_viewer(browser_socket, task)

    assert browser_socket.messages("state")[-1]["error"] == {
        "code": "browser_unavailable",
        "message": f"Container {setup.workspace.sandbox_id} not found",
    }
    assert fake_browser.entries() == []


async def test_browser_ws_rejects_agent_tokens(
    setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    browser_socket, task = serve_browser(
        setup.workspace.sandbox_id, setup.agent_token()
    )
    await asyncio.wait_for(task, 5.0)

    assert browser_socket.close_code == WS_CLOSE_AUTH_FAILED
    assert browser_socket.texts == []


async def test_browser_ws_rejects_another_users_sandbox(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
) -> None:
    headers, _intruder, _workspace = await create_authenticated_workspace(
        db_session, create_user, login, email="intruder@example.com", username="intr"
    )
    browser_socket, task = serve_browser(
        setup.workspace.sandbox_id, headers["Authorization"].removeprefix("Bearer ")
    )
    await asyncio.wait_for(task, 5.0)

    assert browser_socket.close_code == WS_CLOSE_SANDBOX_NOT_FOUND
    assert browser_socket.texts == []


async def test_idle_user_input_does_not_pause_the_agent(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    browser_socket, task = await open_viewer(setup)
    browser_socket.push(
        {"type": "mouse", "action": "down", "x": 5, "y": 5, "button": "left"}
    )
    await wait_until(lambda: fake_browser.ops("input"))

    body = await agent_call(client, setup.agent_token(), "click", ref="e1")
    await close_viewer(browser_socket, task)

    assert error_code(body) is None
    assert [op["ref"] for op in fake_browser.ops("act")] == ["e1"]


async def test_take_control_blocks_agent_mutations_but_not_reads(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    browser_socket, task = await open_viewer(setup)
    browser_socket.push({"type": "take_control"})
    await wait_until(lambda: user_has_control(browser_socket))
    token = setup.agent_token()

    click = await agent_call(client, token, "click", ref="e1")
    snapshot = await agent_call(client, token, "snapshot")
    screenshot = await agent_call(client, token, "screenshot")
    console = await agent_call(client, token, "console")
    await close_viewer(browser_socket, task)

    assert error_code(click) == "human_has_control"
    assert snapshot["result"]["snapshot"] == "- button [ref=e1]"
    assert screenshot["result"]["jpeg_b64"]
    assert console["result"]["entries"]
    assert fake_browser.ops("act") == []


async def test_user_input_during_agent_action_takes_over(
    client: httpx.AsyncClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_CANCEL_DELAY", "0.3")
    token = setup.agent_token()
    browser_socket, task = await open_viewer(setup)
    held = asyncio.create_task(agent_call(client, token, "click", ref="hold"))
    await wait_until(lambda: fake_browser.ops("act"))
    queued = asyncio.create_task(agent_call(client, token, "click", ref="e1"))
    await wait_until(lambda: setup.sandbox.control._queue)

    browser_socket.push(
        {"type": "mouse", "action": "down", "x": 1, "y": 2, "button": "left"}
    )
    held_body, queued_body = await asyncio.gather(held, queued)
    await wait_until(lambda: fake_browser.ops("input"))
    await close_viewer(browser_socket, task)

    entries = fake_browser.entries()
    held_id = fake_browser.ops("act")[0]["id"]
    order = [
        e.get("op") or e.get("step")
        for e in entries
        if e.get("op") in ("act", "cancel", "input") or e.get("step") == "cancelled"
    ]
    assert order == ["act", "cancel", "cancelled", "input"]
    assert fake_browser.ops("cancel")[0]["target"] == held_id
    assert [op["ref"] for op in fake_browser.ops("act")] == ["hold"]
    assert error_code(held_body) == error_code(queued_body) == "human_has_control"


async def test_pause_survives_viewer_disconnect_and_idle_stop(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    browser_socket, task = await open_viewer(setup, visible=True)
    browser_socket.push({"type": "take_control"})
    await wait_until(lambda: user_has_control(browser_socket))
    await close_viewer(browser_socket, task)

    await browser_registry.close_idle(0)
    body = await agent_call(client, setup.agent_token(), "click", ref="e1")

    assert setup.sandbox.worker is None
    assert len(fake_browser.ops("close")) == 1
    assert error_code(body) == "human_has_control"
    assert fake_browser.ops("act") == []


async def test_release_and_reset_clear_the_pause(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    token = setup.agent_token()
    browser_socket, task = await open_viewer(setup)

    results = []
    for command in ("release", "reset"):
        browser_socket.texts.clear()
        browser_socket.push({"type": "take_control"})
        await wait_until(lambda: user_has_control(browser_socket))
        browser_socket.push({"type": command})
        await wait_until(
            lambda: browser_socket.messages("state")[-1]["control"] == "idle"
        )
        results.append(await agent_call(client, token, "click", ref="e1"))
    await close_viewer(browser_socket, task)

    assert [error_code(body) for body in results] == [None, None]
    assert len(fake_browser.ops("close")) == 1
    assert len(fake_browser.ops("start")) == 2


async def test_a_stopped_browser_starts_only_on_a_requested_view(
    setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    browser_socket, task = await open_viewer(setup, visible=True)
    browser_socket.push({"type": "stop"})
    await wait_until(lambda: browser_socket.messages("state")[-1]["held"])

    browser_socket.push(
        {"type": "view", "width": 900, "height": 600, "visible": True, "auto": True}
    )
    browser_socket.push(cookies_import("r1", {**COOKIE, "secure": "false"}))
    await wait_until(lambda: browser_socket.messages("cookies_result"))
    status_after_auto_view = setup.sandbox.status
    browser_socket.push({"type": "mouse", "action": "move", "x": 5, "y": 5})
    browser_socket.push(
        {"type": "view", "width": 800, "height": 500, "visible": True, "auto": True}
    )
    browser_socket.push(cookies_import("r2", {**COOKIE, "secure": "false"}))
    await wait_until(lambda: len(browser_socket.messages("cookies_result")) == 2)
    status_after_input, held_after_input = setup.sandbox.status, setup.sandbox.held
    view_visible(browser_socket)
    await wait_until(lambda: setup.sandbox.status == "ready")
    await close_viewer(browser_socket, task)

    assert status_after_auto_view == "stopped"
    assert (status_after_input, held_after_input) == ("stopped", True)
    assert browser_socket.messages("error") == []
    assert len(fake_browser.ops("start")) == 2
    assert browser_socket.messages("state")[-1]["held"] is False


async def test_a_stop_holds_when_the_page_never_answers_the_cancel(
    client: httpx.AsyncClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(registry_module, "CANCEL_TIMEOUT_SECONDS", 0)
    browser_socket, task = await open_viewer(setup, visible=True)
    hung = asyncio.create_task(
        agent_call(client, setup.agent_token(), "click", ref="hold")
    )
    await wait_until(lambda: fake_browser.ops("act"))

    browser_socket.push({"type": "stop"})
    await hung
    await wait_until(lambda: browser_socket.messages("state")[-1]["control"] == "idle")
    browser_socket.push(
        {"type": "view", "width": 900, "height": 600, "visible": True, "auto": True}
    )
    browser_socket.push(cookies_import("r1", {**COOKIE, "secure": "false"}))
    await wait_until(lambda: browser_socket.messages("cookies_result"))
    await close_viewer(browser_socket, task)

    assert setup.sandbox.held is True
    assert setup.sandbox.status == "stopped"
    assert len(fake_browser.ops("start")) == 1


async def test_agent_stop_ends_the_browser_unless_the_user_has_control(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    token = setup.agent_token()
    browser_socket, task = await open_viewer(setup, visible=True)
    browser_socket.push({"type": "take_control"})
    await wait_until(lambda: user_has_control(browser_socket))

    refused = await agent_call(client, token, "stop")
    browser_socket.push({"type": "release"})
    await wait_until(lambda: browser_socket.messages("state")[-1]["control"] == "idle")
    stopped = await agent_call(client, token, "stop")
    await close_viewer(browser_socket, task)

    assert error_code(refused) == "human_has_control"
    assert stopped["result"] == {"status": "stopped"}
    assert setup.sandbox.worker is None
    assert len(fake_browser.ops("start")) == 1
    assert [op["owner"] for op in fake_browser.ops("release")] == [str(setup.chat.id)]


async def test_take_control_during_a_reset_survives_it(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_HOLD_START", "1")
    resetter, resetter_task = await open_viewer(setup)
    taker, taker_task = await open_viewer(setup)
    launching = asyncio.create_task(setup.sandbox.ensure_worker())
    await wait_until(lambda: fake_browser.ops("start"))

    resetter.push({"type": "reset"})
    await wait_until(lambda: setup.sandbox.control.paused)
    taker.push({"type": "take_control"})
    await wait_until(taker.frames.empty)
    fake_browser.release()
    await launching
    await wait_until(
        lambda: [s["status"] for s in taker.messages("state")].count("stopped") == 2
    )
    after_reset = taker.messages("state")[-1]["control"]
    taker.push({"type": "release"})
    await wait_until(lambda: taker.messages("state")[-1]["control"] == "idle")
    await close_viewer(resetter, resetter_task)
    await close_viewer(taker, taker_task)

    assert after_reset == "user"


async def test_a_terminating_sandbox_never_starts_another_worker(
    fake_browser: FakeBrowserWorker, tmp_path: Path
) -> None:
    sandbox = browser_registry.sandbox(
        "sandbox-closing", SandboxProviderType.HOST, str(tmp_path)
    )
    await sandbox.ensure_worker()

    terminating = asyncio.create_task(
        browser_registry.terminate_for_sandbox("sandbox-closing")
    )
    await asyncio.sleep(0)
    with pytest.raises(BrowserError) as error:
        await sandbox.read({"op": "snapshot"})
    await terminating

    assert error.value.code == "browser_unavailable"
    assert len(fake_browser.ops("start")) == 1


async def test_a_cancelled_launch_leaves_the_browser_startable(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_HOLD_START", "1")
    browser_socket, task = await open_viewer(setup)
    launching = asyncio.create_task(setup.sandbox.ensure_worker())
    await wait_until(lambda: fake_browser.ops("start"))

    launching.cancel()
    with pytest.raises(asyncio.CancelledError):
        await launching

    await wait_until(
        lambda: browser_socket.messages("state")[-1]["status"] == "stopped"
    )
    fake_browser.release()
    await setup.sandbox.ensure_worker()
    await wait_until(lambda: browser_socket.messages("state")[-1]["status"] == "ready")
    await close_viewer(browser_socket, task)


async def test_an_unanswered_mutation_times_out_and_the_queue_moves_on(
    client: httpx.AsyncClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(registry_module, "MUTATION_TIMEOUT_SECONDS", 0.3)
    token = setup.agent_token()

    hung = await agent_call(client, token, "click", ref="hold")
    after = await agent_call(client, token, "click", ref="e1")

    assert error_code(hung) == "timeout"
    assert error_code(after) is None
    held = fake_browser.ops("act")[0]
    order = [
        (e["op"], e.get("target", e.get("ref")))
        for e in fake_browser.entries()
        if e.get("op") in ("act", "cancel")
    ]
    assert order == [("act", "hold"), ("cancel", held["id"]), ("act", "e1")]


async def test_a_cookie_import_takes_control_from_idle_and_from_the_agent(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    token = setup.agent_token()
    browser_socket, task = await open_viewer(setup)
    browser_socket.push(cookies_import("r1", COOKIE))
    await wait_until(lambda: browser_socket.messages("cookies_result"))
    user_after_idle = user_has_control(browser_socket)
    idle_click = await agent_call(client, token, "click", ref="e1")

    browser_socket.push({"type": "release"})
    await wait_until(lambda: browser_socket.messages("state")[-1]["control"] == "idle")
    held = asyncio.create_task(agent_call(client, token, "click", ref="hold"))
    await wait_until(lambda: fake_browser.ops("act"))
    browser_socket.push(cookies_import("r2", COOKIE))
    held_click = await held
    await wait_until(lambda: len(browser_socket.messages("cookies_result")) == 2)
    after_click = await agent_call(client, token, "click", ref="e1")
    state = browser_socket.messages("state")[-1]
    await close_viewer(browser_socket, task)

    assert user_after_idle
    assert state["control"] == "user" and state["cookie_import"] is True
    assert [error_code(body) for body in (idle_click, held_click, after_click)] == [
        "human_has_control"
    ] * 3
    assert [op["ref"] for op in fake_browser.ops("act")] == ["hold"]
    assert [
        result["stored"] for result in browser_socket.messages("cookies_result")
    ] == [1, 1]
    assert len(fake_browser.ops("cookies_add")) == 2


async def test_cookies_reach_no_viewer_frame_or_log(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    importer, importer_task = await open_viewer(setup)
    watcher, watcher_task = await open_viewer(setup)
    for name in ("sid", "fail"):
        importer.push(cookies_import(name, {**COOKIE, "name": name, "value": SENTINEL}))
    await wait_until(lambda: len(importer.messages("cookies_result")) == 2)
    await close_viewer(importer, importer_task)
    await close_viewer(watcher, watcher_task)

    results = importer.messages("cookies_result")
    assert [error_code(result) for result in results] == [None, "cookies_failed"]
    assert len(fake_browser.ops("cookies_add")) == 2
    frames = [message for viewer in (importer, watcher) for _, message in viewer.texts]
    assert SENTINEL not in json.dumps(frames)
    assert SENTINEL not in caplog.text


async def test_reset_interrupts_a_cookie_import(
    setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    browser_socket, task = await open_viewer(setup)
    browser_socket.push(cookies_import("r1", {**COOKIE, "name": "hold"}))
    await wait_until(
        lambda: any(e.get("step") == "cookies_add" for e in fake_browser.entries())
    )
    browser_socket.push({"type": "reset"})
    await wait_until(lambda: setup.sandbox.status == "stopped")
    await close_viewer(browser_socket, task)

    assert browser_socket.messages("cookies_result") == [
        {
            "type": "cookies_result",
            "id": "r1",
            "error": {
                "code": "interrupted",
                "message": "The operation was interrupted; the import may be partial.",
            },
        }
    ]


@pytest.mark.parametrize("field", [{"domain": "a..b.com"}, {"secure": "false"}])
async def test_an_invalid_cookie_import_is_answered_and_never_applied(
    setup: BrowserChat, fake_browser: FakeBrowserWorker, field: dict[str, Any]
) -> None:
    browser_socket, task = await open_viewer(setup)
    browser_socket.push({"type": "navigate", "url": ""})
    browser_socket.push({"type": []})
    browser_socket.push(cookies_import("r1", {**COOKIE, **field}))
    await wait_until(lambda: browser_socket.messages("cookies_result"))
    await close_viewer(browser_socket, task)

    replies = [m for _, m in browser_socket.texts if m["type"] != "state"]
    assert replies == [INVALID_COOKIES_RESULT]
    assert fake_browser.ops("cookies_add") == fake_browser.ops("navigate") == []


async def test_an_oversized_frame_is_refused_unparsed(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    browser_socket, task = await open_viewer(setup)
    monkeypatch.setattr(
        websocket_endpoint, "json", SimpleNamespace(loads=fail_if_called)
    )
    monkeypatch.setattr(
        websocket_endpoint,
        "BROWSER_CLIENT_MESSAGE",
        SimpleNamespace(validate_json=fail_if_called),
    )
    # Under 2 MiB in characters, over it in UTF-8.
    text = json.dumps(
        {"type": "cookies_import", "id": "big", "pad": "é" * (1024 * 1024)},
        ensure_ascii=False,
    )
    browser_socket.frames.put_nowait({"type": "websocket.receive", "text": text})
    await wait_until(lambda: browser_socket.messages("cookies_result"))
    await close_viewer(browser_socket, task)

    assert browser_socket.messages("cookies_result") == [
        {
            "type": "cookies_result",
            "id": None,
            "error": {
                "code": "too_large",
                "message": "The import is larger than 2 MiB.",
            },
        }
    ]


async def test_two_chats_take_turns(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
) -> None:
    chat_b = await create_chat_row(db_session, setup.user, setup.workspace, title="B")
    first = asyncio.create_task(
        agent_call(client, setup.agent_token(), "click", ref="hold")
    )
    await wait_until(lambda: fake_browser.ops("act"))
    second = asyncio.create_task(
        agent_call(client, setup.agent_token(chat_b), "click", ref="e1")
    )
    await wait_until(lambda: setup.sandbox.control._queue)
    queued_agent = setup.sandbox.control.agent

    assert [op["ref"] for op in fake_browser.ops("act")] == ["hold"]
    released_at = time.time()
    fake_browser.release()
    bodies = await asyncio.gather(first, second)

    assert [error_code(body) for body in bodies] == [None, None]
    assert queued_agent == setup.chat.title
    [_held, later] = fake_browser.ops("act")
    assert later["ref"] == "e1" and later["ts"] >= released_at


async def test_every_op_carries_its_own_chats_id_as_owner(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
) -> None:
    chat_b = await create_chat_row(
        db_session, setup.user, setup.workspace, title=setup.chat.title
    )
    owners = []
    for chat in (setup.chat, chat_b):
        logged = len(fake_browser.entries())
        token = setup.agent_token(chat)
        for action, args in [
            ("navigate", {"url": "https://example.com"}),
            ("back", {}),
            ("click", {"ref": "e1"}),
            ("type", {"ref": "e1", "text": "x"}),
            ("press_key", {"key": "Enter"}),
            ("scroll", {"dy": 100}),
            ("select", {"ref": "e1", "values": ["a"]}),
            ("tab_new", {}),
            ("tab_select", {"tab": "t1"}),
            ("tab_close", {"tab": "t1"}),
            ("dialog", {"accept": True}),
            ("wait_for", {"text": "Done", "seconds": 1}),
            ("snapshot", {}),
            ("screenshot", {}),
            ("console", {}),
            ("stop", {}),
        ]:
            await agent_call(client, token, action, **args)
        ops = [
            entry
            for entry in fake_browser.entries()[logged:]
            if entry.get("op") not in (None, "start", "close")
        ]
        owners.append({op.get("owner") for op in ops})

    assert owners == [{str(setup.chat.id)}, {str(chat_b.id)}]


async def test_closing_the_chats_tab_returns_an_empty_page_state(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    body = await agent_call(client, setup.agent_token(), "tab_close", tab="t1")

    assert body["result"]["tab"] is None
    assert (body["result"]["url"], body["result"]["snapshot"]) == ("", None)


async def test_a_navigates_trailing_reads_are_pinned_to_its_tab(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    await agent_call(client, setup.agent_token(), "navigate", url="https://a.test")

    pinned = fake_browser.ops("wait_load") + fake_browser.ops("snapshot")
    assert [op.get("tab") for op in pinned] == ["t1", "t1"]


async def test_a_restart_between_a_mutation_and_its_snapshot_fails_the_call(
    client: httpx.AsyncClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sandbox = setup.sandbox
    submit_agent = sandbox.control.submit_agent

    async def restart_after(agent: str, op: dict[str, Any]) -> Mutation:
        done = await submit_agent(agent, op)
        await sandbox.stop()
        await sandbox.ensure_worker()
        return done

    monkeypatch.setattr(sandbox.control, "submit_agent", restart_after)

    body = await agent_call(
        client, setup.agent_token(), "navigate", url="https://a.test"
    )

    assert error_code(body) == "browser_unavailable"
    assert len(fake_browser.ops("start")) == 2
    assert fake_browser.ops("wait_load") == fake_browser.ops("snapshot") == []


async def test_a_stop_keeps_the_browser_while_another_chat_has_a_tab(
    client: httpx.AsyncClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_OTHERS", "1")
    token = setup.agent_token()
    await agent_call(client, token, "navigate", url="https://a.test")

    stopped = await agent_call(client, token, "stop")

    assert stopped["result"] == {"status": "tabs_closed"}
    assert setup.sandbox.worker is not None
    assert fake_browser.ops("close") == []


async def test_taking_control_during_an_agent_stop_keeps_the_browser(
    client: httpx.AsyncClient,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_HOLD_RELEASE", "1")
    token = setup.agent_token()
    await agent_call(client, token, "navigate", url="https://a.test")
    browser_socket, task = await open_viewer(setup)
    stop = asyncio.create_task(agent_call(client, token, "stop"))
    await wait_until(lambda: fake_browser.ops("release"))

    browser_socket.push({"type": "take_control"})
    await wait_until(lambda: user_has_control(browser_socket))
    fake_browser.release()
    body = await stop
    await close_viewer(browser_socket, task)

    assert error_code(body) == "human_has_control"
    assert setup.sandbox.worker is not None
    assert fake_browser.ops("close") == []


async def test_a_navigate_queued_behind_a_stop_restarts_the_browser(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
) -> None:
    chat_b = await create_chat_row(db_session, setup.user, setup.workspace, title="B")
    held = asyncio.create_task(
        agent_call(client, setup.agent_token(), "click", ref="hold")
    )
    await wait_until(lambda: fake_browser.ops("act"))
    stop = asyncio.create_task(agent_call(client, setup.agent_token(), "stop"))
    await wait_until(lambda: len(setup.sandbox.control._queue) == 1)
    navigate = asyncio.create_task(
        agent_call(client, setup.agent_token(chat_b), "navigate", url="https://b.test")
    )
    await wait_until(lambda: len(setup.sandbox.control._queue) == 2)

    fake_browser.release()
    _, stopped, navigated = await asyncio.gather(held, stop, navigate)

    assert stopped["result"] == {"status": "stopped"}
    assert navigated["result"]["url"] == "https://b.test"
    assert len(fake_browser.ops("start")) == 2


async def test_a_tab_select_during_an_agent_action_waits_without_taking_over(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    held = asyncio.create_task(
        agent_call(client, setup.agent_token(), "click", ref="hold")
    )
    await wait_until(lambda: fake_browser.ops("act"))
    browser_socket, task = await open_viewer(setup)
    browser_socket.push({"type": "tab_select", "tab": "t1"})
    await wait_until(lambda: setup.sandbox.control._queue)
    control = setup.sandbox.control.state

    released_at = time.time()
    fake_browser.release()
    body = await held
    await wait_until(lambda: fake_browser.ops("tab"))
    await close_viewer(browser_socket, task)

    assert error_code(body) is None
    assert control == "agent"
    assert fake_browser.ops("cancel") == []
    [tab] = fake_browser.ops("tab")
    assert tab["ts"] >= released_at


async def test_a_stop_on_a_stopped_browser_never_launches_it(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    body = await agent_call(client, setup.agent_token(), "stop")

    assert body["result"] == {"status": "stopped"}
    assert fake_browser.ops("start") == []


async def test_resize_never_reaches_the_worker_during_an_agent_action(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    held = asyncio.create_task(
        agent_call(client, setup.agent_token(), "click", ref="hold")
    )
    await wait_until(lambda: fake_browser.ops("act"))
    browser_socket, task = await open_viewer(setup)
    browser_socket.push({"type": "view", "width": 1000, "height": 700, "visible": True})
    await wait_until(lambda: setup.sandbox.control._queue)

    assert fake_browser.ops("viewport") == []
    released_at = time.time()
    fake_browser.release()
    body = await held
    await wait_until(lambda: fake_browser.ops("viewport"))
    await close_viewer(browser_socket, task)

    assert error_code(body) is None
    [viewport] = fake_browser.ops("viewport")
    assert (viewport["width"], viewport["height"]) == (1000, 700)
    assert viewport["ts"] >= released_at
    assert setup.sandbox.control.state == "idle"


async def test_queued_wheels_and_moves_collapse_between_clicks(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    held = asyncio.create_task(
        agent_call(client, setup.agent_token(), "click", ref="hold")
    )
    await wait_until(lambda: fake_browser.ops("act"))
    control = setup.sandbox.control
    wheel = {"op": "input", "kind": "wheel", "y": 10, "dx": 0, "modifiers": 0}
    move = {"op": "input", "kind": "mouse", "action": "move", "y": 10, "modifiers": 0}
    click = {**move, "action": "down", "x": 0}
    for x in (1, 2, 3, None, 11, 12, 13):
        if x is None:
            await control.submit_user(click, passive=True)
            continue
        await control.submit_user({**wheel, "x": x, "dy": x}, passive=True)
        await control.submit_user({**move, "x": x}, passive=True)

    fake_browser.release()
    await held
    await wait_until(lambda: not control.busy)

    assert [
        (op["kind"], op.get("action"), op["x"], op.get("dy"))
        for op in fake_browser.ops("input")
    ] == [
        ("wheel", None, 3, 6),
        ("mouse", "move", 3, None),
        ("mouse", "down", 0, None),
        ("wheel", None, 13, 36),
        ("mouse", "move", 13, None),
    ]


async def test_viewer_gets_one_frame_in_flight_and_only_the_latest(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_FRAMES", "3")
    browser_socket, task = await open_viewer(setup, visible=True)
    await wait_until(lambda: setup.sandbox.latest_frame == b"frame-3")
    await asyncio.sleep(0.05)
    before_ack = list(browser_socket.binary)

    browser_socket.push({"type": "frame_ack"})
    await wait_until(lambda: len(browser_socket.binary) == 2)
    browser_socket.push({"type": "frame_ack"})
    await asyncio.sleep(0.05)
    await close_viewer(browser_socket, task)

    assert before_ack == [b"frame-1"]
    assert browser_socket.binary == [b"frame-1", b"frame-3"]


async def test_stalled_viewer_is_closed_without_more_frames(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_FRAMES", "3")
    monkeypatch.setattr(registry_module, "VIEWER_ACK_TIMEOUT_SECONDS", 0.5)
    browser_socket, task = await open_viewer(setup, visible=True)

    await asyncio.wait_for(task, 5.0)

    assert browser_socket.close_code == WS_CLOSE_SLOW_VIEWER
    assert setup.sandbox.latest_frame == b"frame-3"
    assert browser_socket.binary == [b"frame-1"]


async def test_only_a_slow_viewer_asks_for_compact_frames(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_FRAMES", "1")
    slow, slow_task = await open_viewer(setup, visible=True)
    fast, fast_task = await open_viewer(setup, visible=True)
    await wait_until(lambda: slow.binary and fast.binary)

    fast.push({"type": "frame_ack"})
    await asyncio.sleep(0.15)
    slow.push({"type": "frame_ack"})
    slow.push({"type": "wheel", "x": 1, "y": 10, "dy": 100})
    await wait_until(lambda: fake_browser.ops("input"))
    fast.push({"type": "wheel", "x": 2, "y": 10, "dy": 100})
    await wait_until(lambda: len(fake_browser.ops("input")) == 2)
    await close_viewer(slow, slow_task)
    await close_viewer(fast, fast_task)

    assert [(op["x"], op.get("compact")) for op in fake_browser.ops("input")] == [
        (1, True),
        (2, None),
    ]


async def test_a_late_ack_of_a_scaled_frame_keeps_full_frames(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_FRAMES", "1")
    monkeypatch.setenv("FAKE_BROWSER_SCALED", "1")
    browser_socket, task = await open_viewer(setup, visible=True)
    await wait_until(lambda: browser_socket.binary)

    await asyncio.sleep(0.15)
    browser_socket.push({"type": "frame_ack"})
    browser_socket.push({"type": "wheel", "x": 1, "y": 10, "dy": 100})
    await wait_until(lambda: fake_browser.ops("input"))
    await close_viewer(browser_socket, task)

    assert "compact" not in fake_browser.ops("input")[0]


def view_hidden(browser_socket: FakeBrowserSocket) -> None:
    browser_socket.push(
        {"type": "view", "width": 1280, "height": 800, "visible": False}
    )


async def test_a_frame_in_flight_across_hide_and_show_keeps_its_ack(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_FRAMES", "3")
    browser_socket, task = await open_viewer(setup, visible=True)
    await wait_until(lambda: setup.sandbox.latest_frame == b"frame-3")
    [viewer] = setup.sandbox.viewers

    view_hidden(browser_socket)
    await wait_until(lambda: not viewer.visible)
    view_visible(browser_socket)
    await wait_until(lambda: viewer.visible)
    await asyncio.sleep(0.15)
    sent_before_ack = len(browser_socket.binary)
    browser_socket.push({"type": "frame_ack"})
    await wait_until(lambda: len(browser_socket.binary) == 2)
    browser_socket.push({"type": "wheel", "x": 1, "y": 10, "dy": 100})
    await wait_until(lambda: fake_browser.ops("input"))
    await close_viewer(browser_socket, task)

    assert sent_before_ack == 1
    assert "compact" not in fake_browser.ops("input")[0]


async def test_a_hidden_viewer_gets_a_full_ack_timeout_once_shown(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_FRAMES", "1")
    monkeypatch.setattr(registry_module, "VIEWER_ACK_TIMEOUT_SECONDS", 0.3)
    browser_socket, task = await open_viewer(setup, visible=True)
    await wait_until(lambda: browser_socket.binary)
    [viewer] = setup.sandbox.viewers

    view_hidden(browser_socket)
    await wait_until(lambda: not viewer.visible)
    await asyncio.sleep(0.5)
    closed_while_hidden = task.done()
    view_visible(browser_socket)
    await wait_until(lambda: viewer.visible)
    await asyncio.sleep(0.2)
    closed_after_show = task.done()
    await asyncio.wait_for(task, 2.0)

    assert (closed_while_hidden, closed_after_show) == (False, False)
    assert browser_socket.close_code == WS_CLOSE_SLOW_VIEWER


def view_visible(browser_socket: FakeBrowserSocket) -> None:
    browser_socket.push({"type": "view", "width": 1280, "height": 800, "visible": True})


async def test_a_viewer_without_max_in_flight_keeps_one_frame_in_flight(
    clock: FakeClock,
) -> None:
    async with running_viewer() as (viewer, socket):
        await warm(viewer, clock, 100_000, 0.01)
        first = await offer(viewer, 10_000, b"a")
        await offer(viewer, 10_000, b"b")
        before_ack = socket.frames()[3:]
        await ack(viewer)

        assert viewer.rate == pytest.approx(10_000_000)
        assert before_ack == [first]
        assert len(socket.frames()) == 5


async def test_two_frames_go_out_and_more_only_within_the_budget(
    clock: FakeClock,
) -> None:
    async with running_viewer(6) as (viewer, socket):
        await warm(viewer, clock, 25_000, 0.13 + 25_000 / 1_250_000)
        await offer(viewer, 100_000, b"a")
        clock.now += 0.01
        await offer(viewer, 100_000, b"b")
        await offer(viewer, 100_000, b"c")

        assert len(viewer.frames) == 2
        assert viewer.waiting is not None

    async with running_viewer(6) as (viewer, socket):
        viewer.rate = 1_250_000
        viewer.rtts.append((clock.now, 0.08))
        await offer(viewer, 50_000, b"a")
        await offer(viewer, 50_000, b"b")
        await offer(viewer, 50_000, b"c")

        assert len(viewer.frames) == 3


async def test_queued_slow_acks_lower_the_rate_and_a_lone_one_does_not(
    clock: FakeClock,
) -> None:
    async with running_viewer(6) as (viewer, socket):
        link = SimulatedLink(5_000_000, 0.05)
        warm_depths = [await link.step(viewer, socket, clock) for _ in range(40)]
        link.bandwidth /= 4
        slow_depths = [await link.step(viewer, socket, clock) for _ in range(40)]

        assert max(warm_depths) == 6
        assert max(slow_depths[-10:]) <= 3

    async with running_viewer(6) as (viewer, socket):
        await warm(viewer, clock, 50_000, 0.05)
        warmed = viewer.rate
        await offer(viewer, 50_000)
        clock.now += 0.2
        await ack(viewer)

        assert viewer.rate == warmed


async def test_frames_in_flight_across_hide_and_show_retire_unsampled(
    clock: FakeClock,
) -> None:
    async with running_viewer(6) as (viewer, socket):
        await warm(viewer, clock, 50_000, 0.06)
        warmed_rate, warmed_cycle = viewer.rate, viewer.cycle
        await offer(viewer, 50_000, b"a")
        await offer(viewer, 50_000, b"b")
        sent_at = [frame.sent_at for frame in viewer.frames]

        viewer.set_visible(False)
        clock.now += 40
        viewer.send(VIEWER_ERROR)
        await settle()
        closed_while_hidden = viewer.close_code
        viewer.set_visible(True)
        await settle()
        closed_on_show = viewer.close_code
        shown_sent_at = [frame.sent_at for frame in viewer.frames]
        c = await offer(viewer, 200_000, b"c")
        c_waited = c not in socket.frames()
        delivered = viewer.delivered
        clock.now += 0.1
        c_sent_at = clock.now
        await ack(viewer)
        c_sent_after_a = socket.frames()[-1] == c
        clock.now += 0.1
        await ack(viewer)
        delivered_after_b = (viewer.delivered, viewer._delivered_at)
        clock.now += 0.1
        await ack(viewer)

        assert (closed_while_hidden, closed_on_show) == (None, None)
        assert shown_sent_at == sent_at
        assert (c_waited, c_sent_after_a) == (True, True)
        assert delivered_after_b == (delivered, c_sent_at)
        assert len(viewer.frames) == 0
        assert warmed_rate is not None and warmed_rate < 200_000 / 0.2
        assert viewer.rate == pytest.approx(200_000 / 0.2)
        assert viewer.cycle == warmed_cycle

        await offer(viewer, 50_000, b"d")
        sent = clock.now
        viewer.set_visible(False)
        clock.now += 5
        viewer.set_visible(True)
        shown = clock.now
        clock.now = sent + registry_module.VIEWER_ACK_TIMEOUT_SECONDS + 1
        viewer.send(VIEWER_ERROR)
        await settle()
        closed_after_send_timeout = viewer.close_code
        clock.now = shown + registry_module.VIEWER_ACK_TIMEOUT_SECONDS
        viewer.send(VIEWER_ERROR)
        await settle()

        assert closed_after_send_timeout is None
        assert viewer.close_code == WS_CLOSE_SLOW_VIEWER


async def test_the_oldest_frame_in_flight_times_the_viewer_out(
    clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(registry_module, "VIEWER_ACK_TIMEOUT_SECONDS", 0.3)
    async with running_viewer(6) as (viewer, socket):
        start = clock.now
        await offer(viewer, 10_000, b"a")
        clock.now = start + 0.2
        await offer(viewer, 10_000, b"b")
        clock.now = start + 0.3
        viewer.send(VIEWER_ERROR)
        await settle()

        assert viewer.close_code == WS_CLOSE_SLOW_VIEWER


async def test_text_queued_during_a_state_send_goes_before_the_next_frame(
    clock: FakeClock,
) -> None:
    async with running_viewer(6) as (viewer, socket):
        socket.state_gate = asyncio.Event()
        viewer.send_state(READY_STATE)
        await settle()
        frame = await offer(viewer, 10_000)
        viewer.send(VIEWER_ERROR)
        await settle()
        socket.state_gate.set()
        await settle()

        assert socket.sent == ["state", "error", frame]


async def test_only_a_lone_frame_sets_the_compact_cycle(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_FRAMES", "1")
    browser_socket, task = await open_viewer(setup)
    browser_socket.push(
        {
            "type": "view",
            "width": 1280,
            "height": 800,
            "visible": True,
            "max_in_flight": 6,
        }
    )
    await wait_until(lambda: browser_socket.binary)
    [viewer] = setup.sandbox.viewers
    browser_socket.push({"type": "frame_ack"})
    await wait_until(lambda: viewer.cycle is not None)

    viewer.offer_frame(b"a")
    await wait_until(lambda: len(browser_socket.binary) == 2)
    viewer.offer_frame(b"b")
    await wait_until(lambda: len(browser_socket.binary) == 3)
    browser_socket.push({"type": "frame_ack"})
    await wait_until(lambda: len(viewer.frames) == 1)
    await asyncio.sleep(0.2)
    browser_socket.push({"type": "frame_ack"})
    browser_socket.push({"type": "wheel", "x": 1, "y": 10, "dy": 100})
    await wait_until(lambda: fake_browser.ops("input"))
    await close_viewer(browser_socket, task)

    assert viewer.cycle is not None and viewer.cycle < COMPACT_CYCLE_SECONDS
    assert "compact" not in fake_browser.ops("input")[0]


async def test_expired_rtt_samples_leave_only_the_floor(clock: FakeClock) -> None:
    async with running_viewer(6) as (viewer, socket):
        await warm(viewer, clock, 100_000, 0.05)
        clock.now += 11
        await offer(viewer, 10_000, b"a")
        await offer(viewer, 10_000, b"b")
        await offer(viewer, 10_000, b"c")

        assert len(viewer.frames) == 2
        assert viewer.waiting is not None


async def test_a_rate_sample_spans_the_deliveries_since_its_send(
    clock: FakeClock,
) -> None:
    async with running_viewer(6) as (viewer, socket):
        start = clock.now
        await offer(viewer, 100_000, b"a")
        clock.now = start + 0.01
        await offer(viewer, 100_000, b"b")
        clock.now = start + 0.21
        await ack(viewer)
        clock.now = start + 0.25
        await offer(viewer, 100_000, b"c")
        clock.now = start + 0.29
        await ack(viewer)
        clock.now = start + 0.37
        await ack(viewer)

        assert viewer.rate == pytest.approx(1_250_000)


def statuses(browser_socket: FakeBrowserSocket) -> list[tuple[str, int | None]]:
    seen: list[tuple[str, int | None]] = []
    for message in browser_socket.messages("state"):
        status = (message["status"], message["install_progress"])
        if not seen or seen[-1] != status:
            seen.append(status)
    return seen


async def test_desktop_start_installs_missing_chromium_once(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(registry_module.settings, "DESKTOP_MODE", True)
    monkeypatch.setenv("FAKE_BROWSER_CHROMIUM", str(tmp_path / "chromium"))
    other = browser_registry.sandbox(
        "sandbox-other", SandboxProviderType.HOST, str(tmp_path)
    )
    browser_socket, task = await open_viewer(setup)

    view_visible(browser_socket)
    await wait_until(lambda: ("installing", 50) in statuses(browser_socket))
    other_start = asyncio.create_task(other.ensure_worker())
    await wait_until(lambda: other.status == "installing")
    fake_browser.release()
    await other_start
    await wait_until(lambda: setup.sandbox.status == "ready")
    await close_viewer(browser_socket, task)

    installs = [e["installer"] for e in fake_browser.entries() if "installer" in e]
    assert installs == [["install", "chromium", "--no-shell"]]
    assert statuses(browser_socket)[-3:] == [
        ("installing", 50),
        ("starting", None),
        ("ready", None),
    ]
    assert len(fake_browser.ops("start")) == 2
    assert all(start["sound"] for start in fake_browser.ops("start"))


async def test_a_failed_chromium_install_is_reported_and_retried_on_view(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(registry_module.settings, "DESKTOP_MODE", True)
    monkeypatch.setenv("FAKE_BROWSER_CHROMIUM", str(tmp_path / "chromium"))
    monkeypatch.setenv("FAKE_BROWSER_INSTALL_FAILS", "1")
    browser_socket, task = await open_viewer(setup)

    view_visible(browser_socket)
    await wait_until(lambda: setup.sandbox.status == "unavailable")
    failed = browser_socket.messages("state")[-1]["error"]
    monkeypatch.delenv("FAKE_BROWSER_INSTALL_FAILS")
    fake_browser.release()
    view_visible(browser_socket)
    await wait_until(lambda: setup.sandbox.status == "ready")
    await close_viewer(browser_socket, task)

    assert failed == {
        "code": "browser_install_failed",
        "message": "The browser download failed: Error: Download failed: server "
        "returned code 503",
    }
    assert len([e for e in fake_browser.entries() if "installer" in e]) == 2
    assert len(fake_browser.ops("start")) == 1


async def test_shutdown_stops_an_install_and_refuses_new_ones(
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(registry_module.settings, "DESKTOP_MODE", True)
    monkeypatch.setenv("FAKE_BROWSER_CHROMIUM", str(tmp_path / "chromium"))
    installing = browser_registry.sandbox(
        "sandbox-a", SandboxProviderType.HOST, str(tmp_path)
    )
    start = asyncio.create_task(installing.ensure_worker())
    await wait_until(lambda: any("installer" in e for e in fake_browser.entries()))

    await asyncio.wait_for(browser_registry.terminate_all(), 5)
    later = browser_registry.sandbox(
        "sandbox-b", SandboxProviderType.HOST, str(tmp_path)
    )
    with pytest.raises(BrowserError):
        await asyncio.wait_for(later.ensure_worker(), 5)
    await asyncio.gather(start, return_exceptions=True)

    [install] = [e for e in fake_browser.entries() if "installer" in e]
    with pytest.raises(ProcessLookupError):
        os.kill(install["pid"], 0)


async def test_missing_chromium_outside_desktop_mode_is_never_installed(
    setup: BrowserChat,
    fake_browser: FakeBrowserWorker,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("FAKE_BROWSER_CHROMIUM", str(tmp_path / "chromium"))
    fake_browser.release()
    browser_socket, task = await open_viewer(setup)

    view_visible(browser_socket)
    await wait_until(lambda: setup.sandbox.status == "unavailable")
    await close_viewer(browser_socket, task)

    assert browser_socket.messages("state")[-1]["error"] == {
        "code": "browser_unavailable",
        "message": "The browser runtime isn't installed on this machine.",
    }
    assert "installing" not in [status for status, _ in statuses(browser_socket)]
    assert not [e for e in fake_browser.entries() if "installer" in e]
    assert fake_browser.ops("start") == []


def test_spawn_drops_to_appuser_only_as_root(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(launch.shutil, "which", lambda name: "/usr/bin/node")
    monkeypatch.setattr(launch.pwd, "getpwnam", lambda name: object())
    monkeypatch.setattr(launch.os, "geteuid", lambda: 0)
    as_root = launch.spawn_command(SandboxProviderType.HOST)

    def no_user(name: str) -> None:
        raise KeyError(name)

    monkeypatch.setattr(launch.pwd, "getpwnam", no_user)
    with pytest.raises(BrowserError) as root_without_user:
        launch.spawn_command(SandboxProviderType.HOST)
    monkeypatch.setattr(launch.os, "geteuid", lambda: 1000)
    as_user = launch.spawn_command(SandboxProviderType.HOST)

    worker = str(launch.WORKER_SCRIPT)
    assert as_root == ["gosu", "appuser", "/usr/bin/node", worker]
    assert root_without_user.value.code == "browser_unavailable"
    assert as_user == ["/usr/bin/node", worker]


async def test_docker_worker_execs_node_without_workdir_or_login_shell(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    argv: list[str] = []

    async def no_docker_cli(*args: str, **kwargs: Any) -> NoReturn:
        argv.extend(args)
        raise FileNotFoundError(2, "No such file or directory", "docker")

    monkeypatch.setattr(asyncio, "create_subprocess_exec", no_docker_cli)
    provider = SandboxProvider.create_provider(SandboxProviderType.DOCKER)
    with pytest.raises(BrowserError) as error:
        await BrowserWorker.spawn(
            provider,
            "sandbox-x",
            launch.spawn_command(SandboxProviderType.DOCKER),
            env=launch.worker_env(SandboxProviderType.DOCKER),
            runtime_missing_message="",
            on_event=lambda _worker, _event: None,
            on_exit=lambda _worker: None,
        )
    await provider.cleanup()

    assert argv == [
        "docker",
        "exec",
        "-i",
        "-u",
        "user",
        "-e",
        "NODE_PATH=/opt/agentrove-browser/node_modules",
        "-e",
        "PLAYWRIGHT_BROWSERS_PATH=/opt/agentrove-browser/ms-playwright",
        f"{DOCKER_SANDBOX_CONTAINER_PREFIX}sandbox-x",
        "node",
        "/tmp/agentrove-browser-worker.cjs",
    ]
    assert error.value.message == "docker isn't available to start the browser."


def lock_profile(path: Path, target: str) -> Path:
    path.mkdir()
    os.symlink(target, path / "SingletonLock")
    os.symlink("/tmp/missing-socket", path / "SingletonSocket")
    os.symlink("123", path / "SingletonCookie")
    return path


def lock_files(path: Path) -> list[str]:
    return sorted(p.name for p in path.iterdir() if p.name.startswith("Singleton"))


def test_live_profile_lock_is_kept_and_dead_or_foreign_locks_removed(
    tmp_path: Path,
) -> None:
    host = socket.gethostname()
    finished = subprocess.Popen(["true"])
    finished.wait()
    live = lock_profile(tmp_path / "live", f"{host}-{os.getpid()}")
    dead = lock_profile(tmp_path / "dead", f"{host}-{finished.pid}")
    foreign = lock_profile(tmp_path / "foreign", f"other-{host}-{os.getpid()}")

    with pytest.raises(BrowserError) as in_use:
        launch.clear_stale_lock(live)
    launch.clear_stale_lock(dead)
    launch.clear_stale_lock(foreign)

    assert in_use.value.code == "browser_in_use"
    assert lock_files(live) == ["SingletonCookie", "SingletonLock", "SingletonSocket"]
    assert lock_files(dead) == lock_files(foreign) == []


def test_lock_check_without_proc_trusts_kill(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    host = socket.gethostname()
    finished = subprocess.Popen(["true"])
    finished.wait()
    live = lock_profile(tmp_path / "live", f"{host}-{os.getpid()}")
    dead = lock_profile(tmp_path / "dead", f"{host}-{finished.pid}")
    read_text = Path.read_text

    def no_proc(path: Path, *args: Any, **kwargs: Any) -> str:
        if path.parts[1:2] == ("proc",):
            raise FileNotFoundError(path)
        return read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", no_proc)
    with pytest.raises(BrowserError) as in_use:
        launch.clear_stale_lock(live)
    launch.clear_stale_lock(dead)

    assert in_use.value.code == "browser_in_use"
    assert lock_files(dead) == []


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("localhost:3000/app", "http://localhost:3000/app"),
        ("example.com", "http://example.com"),
        ("https://example.com/a?b=1", "https://example.com/a?b=1"),
        ("about:blank", "about:blank"),
        (FILE_URL, None),
        ("javascript:alert(1)", None),
        ("data:text/html,hi", None),
        ("chrome://settings", None),
        ("http://example.com:99999/", None),
        ("localhost:5173", "http://localhost:5173"),
        ("example.com/path?q=a%20b", "http://example.com/path?q=a%20b"),
        ("http://[::1]:3000/", "http://[::1]:3000/"),
        ("http://169.254.169.254/", "http://169.254.169.254/"),
    ],
)
def test_validate_url(url: str, expected: str | None) -> None:
    if expected is not None:
        assert launch.validate_url(url) == expected
        return
    with pytest.raises(BrowserError) as error:
        launch.validate_url(url)
    assert error.value.code == "navigation_blocked"


async def test_blocked_urls_never_reach_the_worker(
    client: httpx.AsyncClient, setup: BrowserChat, fake_browser: FakeBrowserWorker
) -> None:
    browser_socket, task = await open_viewer(setup, visible=True)
    browser_socket.push({"type": "navigate", "url": FILE_URL})
    await wait_until(lambda: browser_socket.messages("error"))

    navigate = await agent_call(client, setup.agent_token(), "navigate", url=FILE_URL)
    new_tab = await agent_call(client, setup.agent_token(), "tab_new", url=FILE_URL)
    await close_viewer(browser_socket, task)

    assert {m["code"] for m in browser_socket.messages("error")} == {
        "navigation_blocked"
    }
    assert error_code(navigate) == error_code(new_tab) == "navigation_blocked"
    assert fake_browser.ops("navigate") == fake_browser.ops("tab") == []


@pytest.mark.skipif(NODE is None, reason="needs node on this machine")
async def test_app_nap_bundle_id_comes_from_the_executables_app_bundle() -> None:
    assert NODE is not None
    script = (
        "const worker = require(process.argv[1]);"
        "console.log(JSON.stringify([worker.appBundlePath(process.argv[2]),"
        " worker.appBundlePath('/ms-playwright/chrome-linux64/chrome'),"
        " worker.bundleIdFromPlist(process.argv[3])]))"
    )
    app = "/Users/me/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/"
    app += "Google Chrome for Testing.app"
    executable = f"{app}/Contents/MacOS/Google Chrome for Testing"

    output = subprocess.run(
        [
            NODE,
            "-e",
            script,
            str(launch.WORKER_SCRIPT),
            executable,
            CHROME_FOR_TESTING_PLIST,
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout

    assert json.loads(output) == [app, None, "com.google.chrome.for.testing"]
