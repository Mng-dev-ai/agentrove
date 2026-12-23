import asyncio
import json
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import UUID

import pytest
from alembic import command
from alembic.config import Config
from httpx import AsyncClient, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.constants import (
    REDIS_KEY_CHAT_CONTEXT_USAGE,
    REDIS_KEY_CHAT_QUEUE,
    REDIS_KEY_CHAT_QUEUE_SEND_NOW,
)
from app.core.config import get_settings
from app.db.session import SessionLocal
from app.models.db_models.chat import Chat
from app.models.db_models.push import PushDelivery
from app.models.db_models.refresh_token import RefreshToken
from app.models.db_models.user import User, UserSettings
from app.models.db_models.workspace import Workspace
from app.models.schemas.queue import QueuedMessageBase
from app.services.fork import ForkService
from app.services.message import MessageService
from app.services.queue import QueueService
from app.services.streaming.runtime import ChatStreamRuntime
from app.utils.cache import CachePubSub, CacheStore, MemoryStore
from app.services.sandbox_providers.base import SandboxProvider
from app.services.sandbox_providers.types import (
    CommandResult,
    FileContent,
    FileMetadata,
    PtyDataCallbackType,
    PtyExitCallbackType,
    PtySize,
)

from tests.bootstrap import TEST_DIR

if TYPE_CHECKING:
    from tests.conftest import LoginClient, UserFactory

DEVICE_TOKEN = "abc123"
# Long enough for a racing task to finish its lock-free reads and block on the
# write lock a test is holding.
RACE_WINDOW_SECONDS = 0.2
# Minimal-but-valid-enough bytes for upload endpoints that only branch on
# content_type, not on parsing the file itself.
PNG_BYTES = bytes.fromhex("89504e470d0a1a0a0000000d49484452")


class FakeSandboxProvider(SandboxProvider):
    def __init__(self, workspace_path: str | None = None) -> None:
        self._workspace_root = workspace_path or "/tmp/agentrove-test-sandbox"
        self.files = {
            "README.md": FileContent(
                path="README.md",
                content="Initial readme",
                type="file",
                is_binary=False,
            )
        }
        self.writes: list[tuple[str, str, str | bytes]] = []
        self.commands: list[tuple[str, str, dict[str, str] | None]] = []
        self.list_paths: list[str] = []

    @property
    def workspace_root(self) -> str:
        return self._workspace_root

    async def create_sandbox(self, workspace_path: str | None = None) -> str:
        return "sandbox-1"

    async def delete_sandbox(self, sandbox_id: str) -> None:
        return None

    async def execute_command(
        self,
        sandbox_id: str,
        command: str,
        envs: dict[str, str] | None = None,
        timeout: int = 120,
        user_id: str = "",
    ) -> CommandResult:
        self.commands.append((sandbox_id, command, envs))
        if "git for-each-ref" in command:
            return CommandResult(
                stdout=(
                    "main\n"
                    "__BRANCHES_LOCAL__\n"
                    "main\n"
                    "__BRANCHES_REMOTE__\n"
                    "origin/HEAD\n"
                    "origin/feature\n"
                ),
                stderr="",
                exit_code=0,
            )
        if "git rev-parse --is-inside-work-tree" in command:
            return CommandResult(stdout="true\n", stderr="", exit_code=0)
        if "git diff" in command:
            return CommandResult(
                stdout="diff --git a/app.py b/app.py\n",
                stderr="",
                exit_code=0,
            )
        if "git checkout 'feature'" in command:
            return CommandResult(stdout="", stderr="", exit_code=0)
        if "git rev-parse --abbrev-ref HEAD" in command:
            return CommandResult(stdout="feature\n", stderr="", exit_code=0)
        if "git add -A && git commit" in command:
            return CommandResult(stdout="committed\n", stderr="", exit_code=0)
        if "git checkout HEAD --" in command:
            return CommandResult(stdout="restored\n", stderr="", exit_code=0)
        if "git checkout -b 'feature-two' 'main'" in command:
            return CommandResult(stdout="", stderr="", exit_code=0)
        if "git remote get-url origin" in command:
            return CommandResult(
                stdout="https://github.com/agentrove/app.git\n",
                stderr="",
                exit_code=0,
            )
        if "rg " in command:
            payload = {
                "type": "match",
                "data": {
                    "path": {"text": "./app.py"},
                    "line_number": 1,
                    "lines": {"text": "needle = True\n"},
                    "submatches": [{"start": 0, "end": 6}],
                },
            }
            return CommandResult(
                stdout=json.dumps(payload) + "\n",
                stderr="",
                exit_code=0,
            )
        return CommandResult(stdout="", stderr="", exit_code=0)

    async def write_file(
        self,
        sandbox_id: str,
        path: str,
        content: str | bytes,
    ) -> None:
        self.writes.append((sandbox_id, path, content))
        self.files[path] = FileContent(
            path=path,
            content=str(content),
            type="file",
            is_binary=False,
        )

    async def copy_file(self, sandbox_id: str, source: Path, path: str) -> None:
        await self.write_file(sandbox_id, path, source.read_bytes())

    async def read_file(
        self,
        sandbox_id: str,
        path: str,
    ) -> FileContent:
        return self.files[path]

    async def list_files(
        self,
        sandbox_id: str,
        path: str = "",
    ) -> list[FileMetadata]:
        self.list_paths.append(path)
        return [
            FileMetadata(path="src", type="directory"),
            *[
                FileMetadata(path=file_path, type="file", is_binary=file.is_binary)
                for file_path, file in self.files.items()
            ],
        ]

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
        return "pty-1"

    async def send_pty_input(
        self,
        sandbox_id: str,
        pty_id: str,
        data: bytes,
    ) -> None:
        return None

    async def resize_pty(
        self,
        sandbox_id: str,
        pty_id: str,
        size: PtySize,
    ) -> None:
        return None

    async def kill_pty(self, sandbox_id: str, pty_id: str) -> None:
        return None

    async def cleanup(self) -> None:
        return None


class FakeProviderFactory:
    def __init__(self, provider: FakeSandboxProvider | None = None) -> None:
        self.provider = provider

    def __call__(
        self,
        provider_type: str,
        workspace_path: str | None = None,
    ) -> FakeSandboxProvider:
        if self.provider is not None:
            return self.provider
        return FakeSandboxProvider(workspace_path=workspace_path)


class EndpointCache:
    def __init__(self) -> None:
        self.store = MemoryStore()

    @asynccontextmanager
    async def connect(self) -> AsyncIterator[CacheStore]:
        yield self.store


class PublishedEvents:
    def __init__(self) -> None:
        self.raw: list[str] = []

    async def publish(self, channel: str, data: str) -> None:
        self.raw.append(data)

    @asynccontextmanager
    async def connection(self) -> AsyncIterator["PublishedEvents"]:
        yield self


class CommitGate:
    # A session factory whose sessions stop just before commit, write lock
    # still held, until released.
    def __init__(self) -> None:
        self.reached = asyncio.Event()
        self.release = asyncio.Event()

    @asynccontextmanager
    async def __call__(self) -> AsyncIterator[AsyncSession]:
        async with SessionLocal() as db:
            db.commit = partial(self._held_commit, db.commit)
            yield db

    async def _held_commit(self, commit: Any) -> None:
        self.reached.set()
        await self.release.wait()
        await commit()


def alembic_config() -> Config:
    config = Config()
    config.set_main_option(
        "script_location", str(Path(__file__).parents[1] / "migrations")
    )
    return config


def upgrade_to_head(db_path: Path) -> None:
    with pytest.MonkeyPatch.context() as monkeypatch:
        monkeypatch.setattr(
            get_settings(), "DATABASE_URL", f"sqlite+aiosqlite:///{db_path}"
        )
        command.upgrade(alembic_config(), "head")


async def create_authenticated_workspace(
    db_session: AsyncSession,
    create_user: "UserFactory",
    login: "LoginClient",
    *,
    email: str = "user@example.com",
    username: str = "testuser",
) -> tuple[dict[str, str], User, Workspace]:
    user = await create_user(email=email, username=username)
    tokens = await login(email=email)
    headers = {"Authorization": f"Bearer {tokens['access_token']}"}
    workspace = Workspace(
        name="Test Workspace",
        user_id=user.id,
        sandbox_id=f"sandbox-{username}",
        sandbox_provider="host",
        workspace_path=str(TEST_DIR / f"workspace-{username}"),
        source_type="empty",
        source_url=None,
    )
    db_session.add(workspace)
    await db_session.commit()
    await db_session.refresh(workspace)
    return headers, user, workspace


async def create_chat_row(
    db_session: AsyncSession,
    user: User,
    workspace: Workspace,
    *,
    title: str = "Existing Chat",
    session_id: str | None = None,
) -> Chat:
    chat = Chat(
        title=title,
        user_id=user.id,
        workspace_id=workspace.id,
        session_id=session_id,
    )
    db_session.add(chat)
    await db_session.commit()
    await db_session.refresh(chat)
    return chat


def register_chat_turn(
    monkeypatch: pytest.MonkeyPatch,
    chat_id: UUID,
    state: asyncio.Task[str] | asyncio.Event,
) -> None:
    if isinstance(state, asyncio.Event):
        monkeypatch.setitem(ChatStreamRuntime._starting_chat_ids, str(chat_id), state)
    else:
        monkeypatch.setitem(
            ChatStreamRuntime._background_task_chat_ids, state, str(chat_id)
        )


async def get_user_by_email(db: AsyncSession, email: str) -> User | None:
    result = await db.execute(select(User).where(User.email == email))
    return result.scalar_one_or_none()


async def get_user_settings(db: AsyncSession, user_id: UUID) -> UserSettings | None:
    result = await db.execute(
        select(UserSettings).where(UserSettings.user_id == user_id)
    )
    return result.scalar_one_or_none()


async def count_refresh_tokens(db: AsyncSession, user_id: UUID) -> int:
    result = await db.execute(
        select(RefreshToken).where(RefreshToken.user_id == user_id)
    )
    return len(result.scalars().all())


async def post_message(
    client: AsyncClient, headers: dict[str, str], chat_id: UUID, title: str = "Hi"
) -> Response:
    return await client.post(
        "/api/v1/inbox/messages",
        json={"chat_id": str(chat_id), "title": title, "body": "Body"},
        headers=headers,
    )


async def register_device(
    client: AsyncClient,
    headers: dict[str, str],
    token: str = DEVICE_TOKEN,
    sandbox: bool = True,
) -> None:
    response = await client.post(
        "/api/v1/push/devices",
        json={"token": token, "sandbox": sandbox},
        headers=headers,
    )
    assert response.status_code == 204


async def deliveries(db_session: AsyncSession) -> list[PushDelivery]:
    result = await db_session.scalars(
        select(PushDelivery).execution_options(populate_existing=True)
    )
    return list(result.all())


async def create_chat(
    client: AsyncClient,
    headers: dict[str, str],
    workspace: Workspace,
    *,
    model_id: str,
    title: str = "ACP Test Chat",
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/chat/chats",
        json={"title": title, "model_id": model_id, "workspace_id": str(workspace.id)},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()


async def send_message(
    client: AsyncClient,
    headers: dict[str, str],
    *,
    chat_id: str,
    model_id: str,
    prompt: str,
    permission_mode: str = "default",
    thinking_mode: str | None = None,
    attached_files: list[tuple[str, tuple[str, bytes, str]]] | None = None,
) -> Response:
    data = {
        "prompt": prompt,
        "chat_id": chat_id,
        "model_id": model_id,
        "permission_mode": permission_mode,
    }
    if thinking_mode is not None:
        data["thinking_mode"] = thinking_mode
    return await client.post(
        "/api/v1/chat/chat",
        data=data,
        files=attached_files or [],
        headers=headers,
    )


async def wait_for_message(
    client: AsyncClient,
    headers: dict[str, str],
    *,
    chat_id: str,
    message_id: str,
    timeout: float = 10.0,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        response = await client.get(
            f"/api/v1/chat/chats/{chat_id}/messages",
            headers=headers,
            params={"limit": 50},
        )
        assert response.status_code == 200, response.text
        # The turn task outlives the status flip; a resend before it unwinds 409s.
        if ChatStreamRuntime.has_active_chat(chat_id):
            await asyncio.sleep(0.05)
            continue
        for item in response.json()["items"]:
            if item["id"] == message_id and item["stream_status"] != "in_progress":
                await _settle_background_chat_work()
                return item
        await asyncio.sleep(0.05)
    raise AssertionError(f"message {message_id} did not leave in_progress in time")


async def _settle_background_chat_work(timeout: float = 5.0) -> None:
    # Drain pending title-gen tasks so they don't race the next test's DB drop.
    pending = [
        t
        for t in asyncio.all_tasks()
        if not t.done() and t.get_coro().__qualname__.endswith("_generate_title")
    ]
    if pending:
        await asyncio.wait(pending, timeout=timeout)


async def read_message_events(
    message_id: str | UUID, after_seq: int = 0
) -> list[dict[str, Any]]:
    async with SessionLocal() as db:
        events = await MessageService.read_message_events_after_seq(
            db, UUID(str(message_id)), after_seq, 5000
        )
    return [
        {
            "event_type": event.event_type,
            "seq": event.seq,
            "render_payload": event.render_payload,
        }
        for event in events
    ]


async def wait_for_message_event(
    message_id: str,
    event_type: str,
    *,
    where: Callable[[dict[str, Any]], bool] = lambda _event: True,
    timeout: float = 10.0,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in await read_message_events(message_id):
            if event["event_type"] == event_type and where(event):
                return event
        await asyncio.sleep(0.01)
    raise AssertionError(f"event {event_type} for message {message_id} never arrived")


async def wait_for_published_envelope(
    pubsub: CachePubSub, kind: str, timeout: float = 5.0
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        published = await pubsub.get_message(timeout=0.25)
        if published is None:
            continue
        envelope: dict[str, Any] = json.loads(published["data"])
        if envelope["kind"] == kind:
            return envelope
    raise AssertionError(f"envelope {kind} was never published")


async def pair_device(
    client: AsyncClient, headers: dict[str, str], device_name: str = "Laptop"
) -> Response:
    pairing = await client.post("/api/v1/auth/pairing", headers=headers)
    assert pairing.status_code == 200, pairing.text
    return await client.post(
        "/api/v1/auth/pair",
        json={"secret": pairing.json()["secret"], "device_name": device_name},
    )


async def wait_for_channel_activity(
    client: AsyncClient,
    headers: dict[str, str],
    channel_id: str,
    predicate: Any,
) -> dict[str, Any]:
    deadline = time.monotonic() + 10
    while True:
        response = await client.get(
            f"/api/v1/channels/{channel_id}/member-activity", headers=headers
        )
        assert response.status_code == 200, response.text
        if predicate(response.json()):
            return dict(response.json())
        assert time.monotonic() < deadline, response.json()
        await asyncio.sleep(0.05)


async def wait_for_latest_assistant(
    client: AsyncClient, headers: dict[str, str], chat_id: str
) -> dict[str, Any]:
    messages = await client.get(
        f"/api/v1/chat/chats/{chat_id}/messages",
        headers=headers,
        params={"limit": 50},
    )
    assistant = max(
        (m for m in messages.json()["items"] if m["role"] == "assistant"),
        key=lambda m: m["created_at"],
    )
    return await wait_for_message(
        client, headers, chat_id=chat_id, message_id=assistant["id"]
    )


async def run_chat_turn(
    client: AsyncClient,
    headers: dict[str, str],
    chat_id: str,
    prompt: str,
    *,
    model_id: str = "sonnet",
) -> dict[str, Any]:
    response = await send_message(
        client, headers, chat_id=chat_id, model_id=model_id, prompt=prompt
    )
    assert response.status_code == 200, response.text
    return await wait_for_message(
        client, headers, chat_id=chat_id, message_id=response.json()["message_id"]
    )


async def fork_chat(
    client: AsyncClient, headers: dict[str, str], chat_id: str, **body: Any
) -> Response:
    response = await client.post(
        f"/api/v1/chat/chats/{chat_id}/fork", json=body, headers=headers
    )
    # The native fork runs behind the response; let it finish before asserting.
    await asyncio.gather(*ForkService._inflight.values(), return_exceptions=True)
    return response


async def advertised_names(
    client: AsyncClient,
    headers: dict[str, str],
    workspace_id: UUID | str,
    kind: str = "claude",
) -> list[str]:
    response = await client.get(
        f"/api/v1/workspaces/{workspace_id}/resources", headers=headers
    )
    assert response.status_code == 200, response.text
    return [
        command["value"] for command in response.json()["builtin_slash_commands"][kind]
    ]


async def fill_chat_cache(store: CacheStore, chat_id: UUID) -> list[str]:
    queue_id = str(chat_id)
    queue = QueueService(store)
    queued = await queue.add_message(
        queue_id,
        QueuedMessageBase(content="queued", device_ids=frozenset(), model_id="sonnet"),
    )
    await queue.mark_send_now(queue_id, str(queued.id), frozenset())
    context_usage_key = REDIS_KEY_CHAT_CONTEXT_USAGE.format(chat_id=queue_id)
    await store.set(context_usage_key, "{}")
    keys = [
        REDIS_KEY_CHAT_QUEUE.format(queue_id=queue_id),
        REDIS_KEY_CHAT_QUEUE_SEND_NOW.format(chat_id=queue_id),
        context_usage_key,
    ]
    assert await remaining_keys(store, keys) == keys
    return keys


async def remaining_keys(store: CacheStore, keys: list[str]) -> list[str]:
    return [key for key in keys if await store.get(key) is not None]
