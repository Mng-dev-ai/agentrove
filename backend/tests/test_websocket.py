import asyncio
import errno
import json
import shlex
from collections.abc import AsyncIterator
from typing import Any, Callable, cast

import pytest
import pytest_asyncio
from fastapi import WebSocket
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.endpoints import websocket as websocket_endpoint
from app.constants import (
    DEFAULT_PTY_COLS,
    DEFAULT_PTY_ROWS,
    PTY_OUTPUT_QUEUE_SIZE,
    WS_CLOSE_AUTH_FAILED,
    WS_CLOSE_INVALID_CWD,
    WS_CLOSE_SANDBOX_NOT_FOUND,
    WS_MSG_AUTH,
)
from app.services.sandbox_providers import SandboxProviderType
from app.services.sandbox_providers.base import SandboxProvider
from app.services.sandbox_providers.types import (
    CommandResult,
    PtyDataCallbackType,
    PtyExitCallbackType,
    PtySize,
)

from tests.conftest import LoginClient, UserFactory
from tests.helpers import create_authenticated_workspace


pytestmark = pytest.mark.anyio


async def wait_until(predicate: Callable[[], bool], timeout: float = 5.0) -> None:
    # Generic polling helper for asserting on background-task side effects
    # (PTY provider calls, forwarded websocket frames) without a fixed sleep.
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not predicate():
        if loop.time() >= deadline:
            raise TimeoutError("condition not met before timeout")
        await asyncio.sleep(0.01)


class LiveFakeWebSocket:
    # Queueable frames while the endpoint runs as a task (interleave PTY out).
    def __init__(
        self,
        query_params: dict[str, str] | None = None,
        close_error: OSError | None = None,
    ) -> None:
        self.query_params = query_params or {}
        self.accepted = False
        self.sent_text: list[str] = []
        self.close_code: int | None = None
        self.close_reason: str | None = None
        self._frames: "asyncio.Queue[dict[str, Any]]" = asyncio.Queue()
        self._close_error = close_error
        # A NAT/network-dead peer: sends fail, but no disconnect frame arrives.
        self.dead = False
        self._disconnected = False

    async def accept(self) -> None:
        self.accepted = True

    async def receive(self) -> dict[str, Any]:
        if self._disconnected:
            raise RuntimeError(
                'Cannot call "receive" once a disconnect message has been received.'
            )
        frame = await self._frames.get()
        if frame.get("type") == "websocket.disconnect":
            self._disconnected = True
        return frame

    async def send_text(self, payload: str) -> None:
        if self.dead:
            raise RuntimeError("send on closed connection")
        self.sent_text.append(payload)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.close_code = code
        self.close_reason = reason
        if self._close_error is not None:
            raise self._close_error

    def push_text(self, payload: str) -> None:
        self._frames.put_nowait({"text": payload})

    def push_bytes(self, data: bytes) -> None:
        self._frames.put_nowait({"bytes": data})

    def push_raw(self, frame: dict[str, Any]) -> None:
        self._frames.put_nowait(frame)

    def push_disconnect(self) -> None:
        self._frames.put_nowait({"type": "websocket.disconnect", "code": 1000})

    def drained(self) -> bool:
        return self._frames.empty()


class FakePtySandboxProvider(SandboxProvider):
    # Records pty lifecycle; tests drive output via the registered on_data.
    def __init__(self) -> None:
        self._workspace_root = "/tmp/agentrove-pty-test"
        self._pty_sessions: dict[str, dict[str, Any]] = {}
        self.on_data_callbacks: dict[str, PtyDataCallbackType] = {}
        self.on_exit_callbacks: dict[str, PtyExitCallbackType] = {}
        self.created_ptys: list[tuple[str, str, int, int, str, str]] = []
        self.sent_inputs: list[tuple[str, str, bytes]] = []
        self.resizes: list[tuple[str, str, PtySize]] = []
        self.killed: list[tuple[str, str]] = []
        self.executed_commands: list[tuple[str, str]] = []
        self._counter = 0
        # When set, create_pty parks until released so tests can race inits.
        self.create_gate: asyncio.Event | None = None
        self.create_calls = 0

    @property
    def workspace_root(self) -> str:
        return self._workspace_root

    async def create_sandbox(self, workspace_path: str | None = None) -> str:
        return "sandbox-1"

    async def delete_sandbox(self, sandbox_id: str) -> None:
        return None

    async def create_pty(
        self,
        sandbox_id: str,
        rows: int,
        cols: int,
        tmux_session: str,
        cwd: str,
        on_data: PtyDataCallbackType,
        on_exit: PtyExitCallbackType,
        user_id: str = "",
    ) -> str:
        self.create_calls += 1
        if self.create_gate is not None:
            await self.create_gate.wait()
        self._counter += 1
        pty_id = f"pty-{self._counter}"
        self.on_data_callbacks[pty_id] = on_data
        self.on_exit_callbacks[pty_id] = on_exit
        self.created_ptys.append((pty_id, sandbox_id, rows, cols, tmux_session, cwd))
        self.register_pty_session(sandbox_id, pty_id, {})
        return pty_id

    async def send_pty_input(self, sandbox_id: str, pty_id: str, data: bytes) -> None:
        self.sent_inputs.append((sandbox_id, pty_id, data))

    async def resize_pty(self, sandbox_id: str, pty_id: str, size: PtySize) -> None:
        self.resizes.append((sandbox_id, pty_id, size))

    async def kill_pty(self, sandbox_id: str, pty_id: str) -> None:
        self.killed.append((sandbox_id, pty_id))
        self.cleanup_pty_session_tracking(sandbox_id, pty_id)

    async def execute_command(
        self,
        sandbox_id: str,
        command: str,
        envs: dict[str, str] | None = None,
        timeout: int = 120,
    ) -> CommandResult:
        self.executed_commands.append((sandbox_id, command))
        return CommandResult(stdout="", stderr="", exit_code=0)


class FailingPtySandboxProvider(FakePtySandboxProvider):
    # Every pty op raises after recording — session must keep the WS up.
    async def send_pty_input(self, sandbox_id: str, pty_id: str, data: bytes) -> None:
        self.sent_inputs.append((sandbox_id, pty_id, data))
        raise RuntimeError("send failed")

    async def resize_pty(self, sandbox_id: str, pty_id: str, size: PtySize) -> None:
        self.resizes.append((sandbox_id, pty_id, size))
        raise RuntimeError("resize failed")

    async def kill_pty(self, sandbox_id: str, pty_id: str) -> None:
        self.killed.append((sandbox_id, pty_id))
        raise OSError("kill failed")


class FakePtyProviderFactory:
    def __init__(self, provider: SandboxProvider) -> None:
        self.provider = provider

    def __call__(
        self,
        provider_type: SandboxProviderType | str,
        workspace_path: str | None = None,
    ) -> SandboxProvider:
        return self.provider


@pytest_asyncio.fixture
async def pty_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[FakePtySandboxProvider]:
    provider = FakePtySandboxProvider()
    monkeypatch.setattr(
        SandboxProvider, "create_provider", FakePtyProviderFactory(provider)
    )
    yield provider
    # Real TerminalSessionRecord tasks are bound to this test's event loop —
    # tear them all down so a lingering task doesn't leak into the next test.
    await websocket_endpoint.terminal_session_registry.terminate_all()


@pytest_asyncio.fixture
async def failing_pty_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[FailingPtySandboxProvider]:
    provider = FailingPtySandboxProvider()
    monkeypatch.setattr(
        SandboxProvider, "create_provider", FakePtyProviderFactory(provider)
    )
    yield provider
    await websocket_endpoint.terminal_session_registry.terminate_all()


def start_terminal(
    sandbox_id: str, token: str, query_params: dict[str, str] | None = None
) -> tuple[LiveFakeWebSocket, "asyncio.Task[None]"]:
    websocket = LiveFakeWebSocket(query_params=query_params)
    task = asyncio.create_task(
        websocket_endpoint.terminal_websocket(cast(WebSocket, websocket), sandbox_id)
    )
    websocket.push_text(json.dumps({"type": WS_MSG_AUTH, "token": token}))
    return websocket, task


async def attach_then_detach_terminal(
    sandbox_id: str, token: str, terminal_id: str
) -> str:
    # Open a terminal via the endpoint, read its pty id, then detach cleanly —
    # leaves a live-but-unattached session record, like a closed tab/refresh.
    websocket, task = start_terminal(
        sandbox_id, token, query_params={"terminalId": terminal_id}
    )
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)
    pty_id = json.loads(websocket.sent_text[0])["id"]
    websocket.push_text(json.dumps({"type": "detach"}))
    await asyncio.wait_for(task, timeout=5.0)
    return pty_id


def tmux_killed(provider: FakePtySandboxProvider, tmux_session: str) -> bool:
    return any(
        f"tmux kill-session -t {shlex.quote(tmux_session)}" in cmd
        for _sid, cmd in provider.executed_commands
    )


async def assert_terminal_terminated(
    provider: FakePtySandboxProvider, sandbox_id: str, pty_id: str
) -> None:
    # Sandbox/terminal teardown runs as a background task — poll for both the
    # tmux kill-session command and the pty kill instead of a fixed sleep.
    tmux_session = next(
        created[4] for created in provider.created_ptys if created[0] == pty_id
    )
    await wait_until(lambda: tmux_killed(provider, tmux_session))
    await wait_until(lambda: (sandbox_id, pty_id) in provider.killed)


@pytest.mark.parametrize(
    "first_frame",
    [
        pytest.param({"type": WS_MSG_AUTH, "token": "invalid"}, id="bad-token"),
        pytest.param({"type": "init", "rows": 24, "cols": 80}, id="no-auth"),
    ],
)
async def test_terminal_websocket_rejects_unauthenticated_client(
    first_frame: dict[str, Any],
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    _headers, _user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    websocket = LiveFakeWebSocket()
    websocket.push_text(json.dumps(first_frame))

    await websocket_endpoint.terminal_websocket(
        cast(WebSocket, websocket), workspace.sandbox_id
    )

    assert websocket.close_code == WS_CLOSE_AUTH_FAILED
    assert pty_provider.created_ptys == []


async def test_terminal_websocket_rejects_other_users_sandbox(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    _owner_headers, _owner, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    intruder_headers, _intruder, _ = await create_authenticated_workspace(
        db_session, create_user, login, email="intruder@example.com", username="intr"
    )
    token = intruder_headers["Authorization"].removeprefix("Bearer ")
    websocket, task = start_terminal(workspace.sandbox_id, token)
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))

    await asyncio.wait_for(task, timeout=5.0)

    assert websocket.close_code == WS_CLOSE_SANDBOX_NOT_FOUND
    assert pty_provider.created_ptys == []


async def test_terminal_websocket_rejects_escaping_cwd(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    websocket, task = start_terminal(
        workspace.sandbox_id, token, query_params={"cwd": "../outside"}
    )

    await asyncio.wait_for(task, timeout=5.0)

    assert websocket.close_code == WS_CLOSE_INVALID_CWD
    assert pty_provider.created_ptys == []


async def test_terminal_websocket_real_session_lifecycle(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    # Real registry/record against FakePtySandboxProvider (full pty lifecycle).
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-lifecycle@example.com",
        username="ptylifecycle",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    websocket, task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-live"}
    )
    websocket.push_text(json.dumps({"type": "init", "rows": 30, "cols": 100}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)

    init_payload = json.loads(websocket.sent_text[0])
    assert init_payload["type"] == "init"
    pty_id = init_payload["id"]
    assert len(pty_provider.created_ptys) == 1
    _pty_id, _sandbox_id, rows, cols, tmux_session, cwd = pty_provider.created_ptys[0]
    assert (rows, cols, cwd) == (30, 100, "")

    websocket.push_bytes(b"echo hi\n")
    await wait_until(lambda: len(pty_provider.sent_inputs) >= 1)
    assert pty_provider.sent_inputs == [(workspace.sandbox_id, pty_id, b"echo hi\n")]

    websocket.push_text(json.dumps({"type": "resize", "rows": 40, "cols": 120}))
    await wait_until(lambda: len(pty_provider.resizes) >= 1)
    assert pty_provider.resizes == [
        (workspace.sandbox_id, pty_id, PtySize(rows=40, cols=120))
    ]

    await pty_provider.on_data_callbacks[pty_id](b"hello from pty")
    await wait_until(lambda: len(websocket.sent_text) >= 2)
    assert json.loads(websocket.sent_text[1]) == {
        "type": "stdout",
        "data": "hello from pty",
    }

    websocket.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(task, timeout=5.0)

    # Close (unlike detach) ends the shell for good: pty and tmux both die.
    assert pty_provider.killed == [(workspace.sandbox_id, pty_id)]
    assert tmux_killed(pty_provider, tmux_session)
    assert websocket.close_code == 1000


async def test_terminal_websocket_buffered_output_replays_on_reconnect(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-reconnect@example.com",
        username="ptyreconnect",
    )
    token = headers["Authorization"].removeprefix("Bearer ")

    first_ws, first_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-r"}
    )
    first_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(first_ws.sent_text) >= 1)
    pty_id = json.loads(first_ws.sent_text[0])["id"]

    first_ws.push_text(json.dumps({"type": "detach"}))
    await asyncio.wait_for(first_task, timeout=5.0)

    # Output arrives while nobody is attached — it must be buffered, not
    # dropped, and replayed as one batched frame on the next attach.
    await pty_provider.on_data_callbacks[pty_id](b"buffered-1 ")
    await pty_provider.on_data_callbacks[pty_id](b"buffered-2")

    second_ws, second_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-r"}
    )
    second_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(second_ws.sent_text) >= 2)

    assert json.loads(second_ws.sent_text[0])["id"] == pty_id
    assert json.loads(second_ws.sent_text[1]) == {
        "type": "stdout",
        "data": "buffered-1 buffered-2",
    }
    assert len(pty_provider.created_ptys) == 1

    # The repaint is client-driven: nothing is redrawn until the reconnected
    # client asks, so the restored screen lands on the socket displaying it.
    assert not any(
        "tmux refresh-client" in cmd for _sid, cmd in pty_provider.executed_commands
    )
    second_ws.push_text(json.dumps({"type": "refresh"}))
    await wait_until(
        lambda: any(
            "tmux refresh-client" in cmd for _sid, cmd in pty_provider.executed_commands
        )
    )

    second_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(second_task, timeout=5.0)


async def test_terminal_websocket_concurrent_inits_share_one_pty(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    # Two connections racing ensure_started: one PTY, second reattaches.
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-race@example.com",
        username="ptyrace",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    pty_provider.create_gate = asyncio.Event()

    connections = [
        start_terminal(workspace.sandbox_id, token, {"terminalId": "term-race"})
        for _ in range(2)
    ]
    sockets = [ws for ws, _task in connections]
    tasks = [task for _ws, task in connections]
    for ws in sockets:
        ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))

    # A consumed INIT runs straight into ensure_started, so once both are
    # drained one connection is parked in create_pty and the other has
    # already decided whether to spawn its own.
    await wait_until(
        lambda: all(ws.drained() for ws in sockets) and pty_provider.create_calls > 0
    )
    pty_provider.create_gate.set()
    await wait_until(lambda: all(ws.sent_text for ws in sockets))
    assert len(pty_provider.created_ptys) == 1
    # The loser of the create race went down the reattach path.
    assert len(pty_provider.resizes) == 1

    for ws in sockets:
        ws.push_text(json.dumps({"type": "detach"}))
    for task in tasks:
        await asyncio.wait_for(task, timeout=5.0)


async def test_terminal_websocket_input_and_resize_before_init_are_noops(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-noop@example.com",
        username="ptynoop",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    websocket, task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-noop"}
    )
    # Bytes and resize arrive before INIT — the session record exists (via
    # get_or_create) but has no pty yet, so both must be silently dropped.
    websocket.push_bytes(b"too-early")
    websocket.push_text(json.dumps({"type": "resize", "rows": 10, "cols": 10}))
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)

    assert pty_provider.sent_inputs == []
    assert pty_provider.resizes == []
    assert len(pty_provider.created_ptys) == 1

    websocket.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(task, timeout=5.0)


async def test_terminal_registry_scopes_sessions_by_cwd(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-cwd@example.com",
        username="ptycwd",
    )
    token = headers["Authorization"].removeprefix("Bearer ")

    root_ws, root_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-shared"}
    )
    root_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(root_ws.sent_text) >= 1)
    root_pty_id = json.loads(root_ws.sent_text[0])["id"]
    root_ws.push_text(json.dumps({"type": "detach"}))
    await asyncio.wait_for(root_task, timeout=5.0)

    worktree_ws, worktree_task = start_terminal(
        workspace.sandbox_id,
        token,
        {"terminalId": "term-shared", "cwd": ".worktrees/abc12345"},
    )
    worktree_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(worktree_ws.sent_text) >= 1)
    worktree_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(worktree_task, timeout=5.0)

    # Same terminal_id, different cwd — a distinct pty/tmux session whose
    # shell starts inside the worktree.
    assert len(pty_provider.created_ptys) == 2
    *_, root_tmux, root_cwd = pty_provider.created_ptys[0]
    *_, worktree_tmux, worktree_cwd = pty_provider.created_ptys[1]
    assert root_tmux != worktree_tmux
    assert (root_cwd, worktree_cwd) == ("", ".worktrees/abc12345")

    root_ws2, root_task2 = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-shared"}
    )
    root_ws2.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(root_ws2.sent_text) >= 1)

    # Reattaching to the root-cwd terminal reuses the original pty — no
    # third pty gets created.
    assert json.loads(root_ws2.sent_text[0])["id"] == root_pty_id
    assert len(pty_provider.created_ptys) == 2

    root_ws2.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(root_task2, timeout=5.0)


async def test_closing_one_terminal_keeps_another_terminals_pty(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-shared@example.com",
        username="ptyshared",
    )
    token = headers["Authorization"].removeprefix("Bearer ")

    kept_ws, kept_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-kept"}
    )
    kept_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(kept_ws.sent_text) >= 1)
    kept_pty_id = json.loads(kept_ws.sent_text[0])["id"]

    closed_ws, closed_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-closed"}
    )
    closed_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(closed_ws.sent_text) >= 1)
    closed_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(closed_task, timeout=5.0)

    assert (workspace.sandbox_id, kept_pty_id) not in pty_provider.killed
    assert pty_provider.get_pty_session(workspace.sandbox_id, kept_pty_id) is not None

    kept_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(kept_task, timeout=5.0)


async def test_terminal_websocket_new_attach_closes_stale_websocket(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-steal@example.com",
        username="ptysteal",
    )
    token = headers["Authorization"].removeprefix("Bearer ")

    first_ws, first_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-steal"}
    )
    first_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(first_ws.sent_text) >= 1)

    second_ws, second_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-steal"}
    )
    second_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: first_ws.close_code is not None)

    # attach() force-closes the previous connection's websocket when a new
    # one attaches to the same session without a clean detach first.
    assert first_ws.close_code == 1000
    assert len(pty_provider.created_ptys) == 1

    # Fake has no real disconnect — detach manually (don't wait for ping).
    first_ws.push_text(json.dumps({"type": "detach"}))
    await asyncio.wait_for(first_task, timeout=5.0)

    second_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(second_task, timeout=5.0)


async def test_terminal_websocket_output_queue_drops_oldest_when_full(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-overflow@example.com",
        username="ptyoverflow",
    )
    token = headers["Authorization"].removeprefix("Bearer ")

    websocket, task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-overflow"}
    )
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)
    pty_id = json.loads(websocket.sent_text[0])["id"]

    websocket.push_text(json.dumps({"type": "detach"}))
    await asyncio.wait_for(task, timeout=5.0)

    # Overflow PTY_OUTPUT_QUEUE_SIZE unattached — drop oldest, don't block.
    on_data = pty_provider.on_data_callbacks[pty_id]
    for i in range(PTY_OUTPUT_QUEUE_SIZE + 20):
        await on_data(f"{i}\n".encode())

    reconnect_ws, reconnect_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-overflow"}
    )
    reconnect_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(reconnect_ws.sent_text) >= 2)

    replayed = json.loads(reconnect_ws.sent_text[1])["data"]
    replayed_numbers = replayed.strip().split("\n")
    assert "0" not in replayed_numbers
    assert str(PTY_OUTPUT_QUEUE_SIZE + 19) in replayed_numbers

    reconnect_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(reconnect_task, timeout=5.0)


async def test_terminal_websocket_survives_provider_pty_errors(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    failing_pty_provider: FailingPtySandboxProvider,
) -> None:
    # Pty ops catch provider errors — WS must survive input/resize/close.
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-errors@example.com",
        username="ptyerrors",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    websocket, task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-errors"}
    )
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)

    websocket.push_bytes(b"echo hi\n")
    await wait_until(lambda: len(failing_pty_provider.sent_inputs) >= 1)
    # send_pty_input's failure path calls cleanup_pty_session -> kill_pty.
    await wait_until(lambda: len(failing_pty_provider.killed) >= 1)

    websocket.push_text(json.dumps({"type": "resize", "rows": 40, "cols": 100}))
    await wait_until(lambda: len(failing_pty_provider.resizes) >= 1)

    websocket.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(task, timeout=5.0)

    assert websocket.close_code == 1000
    # terminate()'s own cleanup_pty_session call means kill_pty was attempted
    # at least twice (once from the input failure, once from close()).
    assert len(failing_pty_provider.killed) >= 2


async def test_terminal_websocket_ignores_malformed_frames_and_handles_disconnect(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    # Bad control frames skipped; disconnect frame + failing close handled.
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-malformed@example.com",
        username="ptymalformed",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    websocket = LiveFakeWebSocket(
        query_params={"terminalId": "term-malformed"},
        close_error=OSError(errno.ECONNRESET, "connection reset"),
    )
    task = asyncio.create_task(
        websocket_endpoint.terminal_websocket(
            cast(WebSocket, websocket), workspace.sandbox_id
        )
    )

    websocket.push_text(json.dumps({"type": WS_MSG_AUTH, "token": token}))
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)

    websocket.push_raw({})
    websocket.push_raw({"text": "{not-json"})
    websocket.push_raw({"text": "[1, 2, 3]"})
    websocket.push_raw({"text": json.dumps({"no_type": "here"})})
    websocket.push_raw({"text": json.dumps({"type": "nope"})})
    websocket.push_raw({"text": json.dumps({"type": None})})
    websocket.push_raw({"text": json.dumps({"type": "auth"})})
    websocket.push_text(json.dumps({"type": "resize", "rows": 40, "cols": 100}))
    await wait_until(lambda: len(pty_provider.resizes) >= 1)

    pty_id = json.loads(websocket.sent_text[0])["id"]
    assert pty_provider.resizes == [
        (workspace.sandbox_id, pty_id, PtySize(rows=40, cols=100))
    ]
    assert websocket.close_code is None
    websocket.push_disconnect()

    await asyncio.wait_for(task, timeout=5.0)

    # Junk frames: one pty kept; final close still attempted despite raise.
    assert len(pty_provider.created_ptys) == 1
    assert websocket.close_code == 1000


async def test_terminal_websocket_defaults_and_clamps_dimensions(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-dimensions@example.com",
        username="ptydimensions",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    websocket, task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-dimensions"}
    )
    websocket.push_text(json.dumps({"type": "init"}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)
    init_payload = json.loads(websocket.sent_text[0])
    assert (init_payload["rows"], init_payload["cols"]) == (
        DEFAULT_PTY_ROWS,
        DEFAULT_PTY_COLS,
    )

    websocket.push_text(json.dumps({"type": "resize", "cols": 100}))
    websocket.push_text(json.dumps({"type": "resize", "rows": 0, "cols": 100}))
    websocket.push_text(json.dumps({"type": "resize", "rows": 9999, "cols": 100}))
    await wait_until(lambda: len(pty_provider.resizes) >= 1)
    assert pty_provider.resizes == [
        (workspace.sandbox_id, init_payload["id"], PtySize(rows=500, cols=100))
    ]

    websocket.push_text(json.dumps({"type": "detach"}))
    await asyncio.wait_for(task, timeout=5.0)


async def test_terminal_websocket_pty_exit_drops_session_and_reconnect_starts_fresh(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    # Dead PTY tears down the record; next connect starts a fresh one.
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-exit@example.com",
        username="ptyexit",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    websocket, task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-exit"}
    )
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)
    pty_id = json.loads(websocket.sent_text[0])["id"]

    # Simulate the shell exiting: the provider's reader loop ends and fires
    # the exit callback.
    pty_provider.on_exit_callbacks[pty_id]()

    await wait_until(lambda: (workspace.sandbox_id, pty_id) in pty_provider.killed)
    await wait_until(lambda: websocket.close_code is not None)

    # The endpoint loop is still parked on receive() — the fake close doesn't
    # deliver the disconnect frame a real socket would. Unpark it.
    websocket.push_disconnect()
    await asyncio.wait_for(task, timeout=5.0)

    reconnect_ws, reconnect_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-exit"}
    )
    reconnect_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(reconnect_ws.sent_text) >= 1)

    assert json.loads(reconnect_ws.sent_text[0])["id"] != pty_id
    assert len(pty_provider.created_ptys) == 2

    reconnect_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(reconnect_task, timeout=5.0)


async def test_delete_workspace_terminates_terminal_sessions(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
) -> None:
    # Deleting a workspace must kill its terminal PTYs and tmux sessions —
    # host-provider tmux would otherwise outlive the workspace forever.
    headers, _user, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="pty-wsdelete@example.com",
        username="ptywsdelete",
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    pty_id = await attach_then_detach_terminal(workspace.sandbox_id, token, "term-del")

    response = await client.delete(
        f"/api/v1/workspaces/{workspace.id}", headers=headers
    )
    assert response.status_code == 204

    await assert_terminal_terminated(pty_provider, workspace.sandbox_id, pty_id)


async def test_terminal_websocket_dead_peer_detaches_and_terminal_survives(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    pty_provider: FakePtySandboxProvider,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A silently dropped connection is only discovered by the keepalive ping;
    # the endpoint must exit on its own and keep the shell for a reconnect.
    headers, _user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    token = headers["Authorization"].removeprefix("Bearer ")
    receive_timeout = websocket_endpoint.WS_RECEIVE_TIMEOUT_SECONDS
    monkeypatch.setattr(websocket_endpoint, "WS_RECEIVE_TIMEOUT_SECONDS", 0.05)
    websocket, task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-ping"}
    )
    websocket.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(websocket.sent_text) >= 1)
    pty_id = json.loads(websocket.sent_text[0])["id"]

    websocket.dead = True
    await asyncio.wait_for(task, timeout=5.0)
    monkeypatch.setattr(
        websocket_endpoint, "WS_RECEIVE_TIMEOUT_SECONDS", receive_timeout
    )

    assert pty_provider.killed == []
    await pty_provider.on_data_callbacks[pty_id](b"while you were away")

    reconnect_ws, reconnect_task = start_terminal(
        workspace.sandbox_id, token, {"terminalId": "term-ping"}
    )
    reconnect_ws.push_text(json.dumps({"type": "init", "rows": 24, "cols": 80}))
    await wait_until(lambda: len(reconnect_ws.sent_text) >= 2)
    assert json.loads(reconnect_ws.sent_text[0])["id"] == pty_id
    assert json.loads(reconnect_ws.sent_text[1])["data"] == "while you were away"

    reconnect_ws.push_text(json.dumps({"type": "close"}))
    await asyncio.wait_for(reconnect_task, timeout=5.0)
