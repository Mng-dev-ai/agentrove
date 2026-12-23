import asyncio
import gzip
import json
import logging
import sqlite3
import subprocess
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal
from uuid import UUID, uuid4

import httpx
import pytest
import uvicorn
from acp.schema import PermissionOption, ToolCallStart, ToolCallUpdate, UsageUpdate
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import event as sa_event, select, text, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.catalog import MODELS
from app.constants import (
    REDIS_KEY_CHAT_QUEUE,
    REDIS_KEY_CHAT_QUEUE_SEND_NOW,
    REDIS_KEY_USER_STREAMS_LIVE,
)
from app.core.config import get_settings
from app.db.session import SessionLocal, engine
from app.models.db_models.channel import Channel
from app.models.db_models.chat import Chat, Message, MessageEvent
from app.models.db_models.enums import MessageRole, MessageStreamStatus
from app.models.db_models.memory import Memory
from app.models.db_models.paired_device import PairedDevice
from app.models.schemas.queue import QueuedMessageBase
from app.models.types import AgentKind
from app.services.acp.client import AcpClientHandler
from app.services.acp.session import AcpSession, AcpSessionConfig
from app.services.exceptions import AgentException, ChatException
from app.services.git import Checkpoint, GitService
from app.services.message import MessageService
from app.services.queue import QueueService
from app.services.sandbox import SandboxService
from app.services.send_id import assistant_id_for
from app.services.session_registry import session_registry
from app.services.chat_events import ChatEventPublisher
from app.services.sandbox_providers.base import SandboxProvider
from app.services.sandbox_providers.host_provider import LocalHostProvider
from app.services.sandbox_providers.types import CommandResult
from app.services.streaming import event_log as event_log_module
from app.services import message as message_module
from app.services import session_registry as session_registry_module
from app.services.streaming import runtime as runtime_module
from app.services.streaming.event_log import StreamEventLog
from app.services.streaming.recovery import DeadStreamRecovery
from app.services.streaming.runtime import ChatStreamRuntime
from app.services.streaming.scaffold import TurnScaffold
from app.services.streaming.types import StreamEnvelope, StreamEvent
from app.services.subthread_wake import SubThreadWake

from tests.conftest import LoginClient, UserFactory
from tests.helpers import (
    PNG_BYTES,
    RACE_WINDOW_SECONDS,
    EndpointCache,
    FakeProviderFactory,
    FakeSandboxProvider,
    PublishedEvents,
    create_authenticated_workspace,
    create_chat_row,
    send_message,
    read_message_events,
    wait_for_message_event,
)


TEST_MODEL_ID = "opencode:google-vertex/claude-sonnet-4-6@default"
TEST_CONTEXT_WINDOW = MODELS[TEST_MODEL_ID].context_window

pytestmark = pytest.mark.anyio

# Sentinel script step: makes the fake ACP session block forever on this
# prompt (until the runtime cancels it), simulating a long-running turn.
BLOCK_FOREVER = object()
# Sentinel script step: blocks the prompt until steer_prompt() injects.
WAIT_FOR_STEER = object()
IMAGE = [("attached_files", ("shot.png", PNG_BYTES, "image/png"))]


class ConnectionCounter:
    # NullPool has no checkedout() — count live DBAPI connections via pool
    # checkout/checkin events instead, which fire for every pool implementation.
    def __init__(self) -> None:
        self.active = 0

    def on_checkout(self, *_: Any) -> None:
        self.active += 1

    def on_checkin(self, *_: Any) -> None:
        self.active -= 1


@dataclass
class PermissionStep:
    # Mirrors AcpClientHandler.request_permission's inputs — pushed onto the
    # queue for real via the handler so respond_to_permission can resolve it.
    options: list[tuple[str, str, str]]
    tool_call_id: str
    on_response: dict[str, list[StreamEvent]]


class FakeAcpSession:
    # Duck-types AcpSession so AgentService/SessionRegistry run without spawn.
    def __init__(
        self,
        scripts: list[list[Any]],
        *,
        usage: dict[str, int] | None = None,
        total_cost_usd: float = 0.0,
        session_id: str = "acp-session-1",
        steer_outcome: Literal["injected", "promptRequired"] | None = None,
    ) -> None:
        self.handler: AcpClientHandler | None = None
        self.configs: list[AcpSessionConfig] = []
        self.acp_session_id = session_id
        self.current_model = ""
        self.current_mode = ""
        self.current_fast_mode = False
        self.supports_steering = steer_outcome is not None
        self._steer_outcome = steer_outcome
        self._steered = asyncio.Event()
        self.steer_calls: list[str] = []
        self._scripts = scripts
        self._call_index = 0
        self.usage = usage
        self.total_cost_usd = total_cost_usd
        self.alive = True
        self.cancel_calls = 0
        self.set_mode_calls: list[str] = []
        self.set_model_calls: list[tuple[str, str | None]] = []
        self.close_calls = 0
        self.prompt_calls: list[str] = []

    def is_alive(self) -> bool:
        return self.alive

    def ensure_effort_supported(self, reasoning_effort: str | None) -> None:
        return None

    async def send_prompt(
        self,
        content: str,
        attachments: list[dict[str, Any]] | None = None,
    ) -> None:
        assert self.handler is not None
        self.prompt_calls.append(content)
        self.handler.prepare_for_prompt()
        prompt_completed = False
        try:
            script = self._scripts[self._call_index]
            self._call_index += 1
            for step in script:
                if isinstance(step, PermissionStep):
                    await self._run_permission_step(step)
                elif step is BLOCK_FOREVER:
                    await asyncio.Event().wait()
                elif step is WAIT_FOR_STEER:
                    await self._steered.wait()
                elif isinstance(step, BaseException):
                    raise step
                elif isinstance(step, ToolCallStart):
                    self.handler.apply_session_update(self.acp_session_id, step)
                else:
                    self.handler.event_queue.put_nowait(step)
            prompt_completed = True
        finally:
            if self.usage is not None:
                self.handler.usage = self.usage
            self.handler.total_cost_usd = self.total_cost_usd
            self.handler.finish(prompt_completed=prompt_completed)

    async def _run_permission_step(self, step: PermissionStep) -> None:
        assert self.handler is not None
        options = [
            PermissionOption(kind="allow_once", name=name, option_id=option_id)
            for _kind, name, option_id in step.options
        ]
        tool_call = ToolCallUpdate(tool_call_id=step.tool_call_id)
        response = await self.handler.request_permission(
            options=options, session_id=self.acp_session_id, tool_call=tool_call
        )
        outcome = response.outcome
        option_id = getattr(outcome, "option_id", "")
        for event in step.on_response.get(option_id, []):
            self.handler.event_queue.put_nowait(event)

    async def steer_prompt(
        self, content: str, attachments: list[dict[str, Any]] | None = None
    ) -> Literal["injected", "promptRequired"]:
        assert self._steer_outcome is not None
        self.steer_calls.append(content)
        if self._steer_outcome == "injected":
            self._steered.set()
        return self._steer_outcome

    async def cancel(self) -> None:
        self.cancel_calls += 1

    async def set_model(
        self,
        model_id: str,
        reasoning_effort: str | None = None,
        effort_explicit: bool = False,
    ) -> None:
        self.set_model_calls.append((model_id, reasoning_effort))
        self.current_model = model_id

    async def set_mode(self, mode_id: str) -> None:
        self.set_mode_calls.append(mode_id)
        self.current_mode = mode_id

    async def set_fast_mode(self, enabled: bool) -> None:
        self.current_fast_mode = enabled

    async def close(self) -> None:
        self.close_calls += 1
        self.alive = False


class FakeAcpSessionFactory:
    def __init__(self) -> None:
        self.pending: list[FakeAcpSession] = []
        self.created: list[FakeAcpSession] = []

    def queue(self, session: FakeAcpSession) -> None:
        self.pending.append(session)

    async def create(self, config: AcpSessionConfig) -> FakeAcpSession:
        session = self.pending.pop(0)
        session.handler = AcpClientHandler(agent_kind=config.agent_kind)
        session.configs.append(config)
        session.current_model = config.model
        session.current_mode = config.permission_mode
        session.current_fast_mode = config.fast_mode
        if config.resume_session_id:
            session.acp_session_id = config.resume_session_id
        self.created.append(session)
        return session


@pytest.fixture(autouse=True)
def fake_sandbox_provider(monkeypatch: pytest.MonkeyPatch) -> FakeProviderFactory:
    factory = FakeProviderFactory()
    monkeypatch.setattr(SandboxProvider, "create_provider", factory)
    return factory


@pytest.fixture
def acp_factory(monkeypatch: pytest.MonkeyPatch) -> FakeAcpSessionFactory:
    factory = FakeAcpSessionFactory()
    monkeypatch.setattr(AcpSession, "create", factory.create)
    return factory


def find_background_task(chat_id: UUID) -> "asyncio.Task[str]":
    for task, chat_id_str in ChatStreamRuntime._background_task_chat_ids.items():
        if chat_id_str == str(chat_id) and not task.done():
            return task
    raise AssertionError(f"no running background task for chat {chat_id}")


async def run_background_task(chat_id: UUID, *, timeout: float = 5.0) -> str:
    task = find_background_task(chat_id)
    result = await asyncio.wait_for(task, timeout=timeout)
    # Done-callbacks (registry pruning) run via call_soon — give them a turn.
    await asyncio.sleep(0)
    return result


async def wait_until(predicate: Callable[[], bool], *, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not met before timeout")
        await asyncio.sleep(0.01)


async def get_message_item(
    client: AsyncClient, headers: dict[str, str], chat: Chat, message_id: str
) -> dict[str, Any]:
    response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    assert response.status_code == 200
    return next(i for i in response.json()["items"] if i["id"] == message_id)


async def get_event_types(message_id: str) -> list[str]:
    return [e["event_type"] for e in await read_message_events(message_id)]


async def wait_for_steerable_runtime(chat_id: UUID, *, timeout: float = 5.0) -> None:
    # stream_started precedes steering registration; send-now must land after it.
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        runtime = ChatStreamRuntime._active_runtimes.get(str(chat_id))
        if runtime is not None and runtime._accepts_steering:
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"runtime for chat {chat_id} never accepted steering")


def claude_rate_limit_usage(rate_limit: dict[str, Any]) -> StreamEvent:
    event = AcpClientHandler(AgentKind.CLAUDE)._map_usage_update(
        UsageUpdate(
            session_update="usage_update",
            used=1500,
            size=TEST_CONTEXT_WINDOW,
            field_meta={"_claude/rateLimit": rate_limit},
        )
    )
    assert event is not None
    return event


def git_head(path: Path) -> str:
    return subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=path,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


async def test_send_message_streams_full_turn_and_persists_final_snapshot(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    # Pre-set session_id so this isn't a "new chat" (avoids title-gen session).
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-1")

    tool_payload = {
        "id": "tool-1",
        "name": "Read",
        "title": "Read file",
        "status": "completed",
        "parent_id": None,
        "input": {"path": "README.md"},
        "result": "file contents",
    }
    script = [
        StreamEvent(type="assistant_text", text="Hello "),
        StreamEvent(type="assistant_text", text="world"),
        StreamEvent(type="tool_started", tool={**tool_payload, "status": "started"}),
        StreamEvent(type="tool_completed", tool=tool_payload),
        StreamEvent(
            type="usage",
            data={"input_tokens": 1500, "context_window": TEST_CONTEXT_WINDOW},
        ),
    ]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-1"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    message_id = result["message_id"]

    await run_background_task(chat.id)

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    assert messages_response.status_code == 200
    items = messages_response.json()["items"]
    assistant_item = next(item for item in items if item["id"] == message_id)
    assert assistant_item["stream_status"] == MessageStreamStatus.COMPLETED.value
    assert assistant_item["content_text"] == "Hello world"
    events = assistant_item["content_render"]["events"]
    assert [e["type"] for e in events] == [
        "assistant_text",
        "tool_started",
        "tool_completed",
    ]
    assert events[0]["text"] == "Hello world"
    assert events[2]["tool"]["status"] == "completed"

    status_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/status", headers=headers
    )
    assert status_response.status_code == 200
    assert status_response.json()["has_active_task"] is False

    # Snapshot wipes buffered events; "complete" after cleanup leaves one row.
    terminal_events = await read_message_events(message_id)
    assert [e["event_type"] for e in terminal_events] == ["complete"]

    context_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/context-usage", headers=headers
    )
    assert context_response.status_code == 200
    assert context_response.json() == {
        "tokens_used": 1500,
        "context_window": TEST_CONTEXT_WINDOW,
        "percentage": (1500 / TEST_CONTEXT_WINDOW) * 100,
    }


async def test_rate_limit_usage_emits_even_with_unchanged_tokens(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-rl")
    resets_at = int(time.time()) + 3600
    script: list[Any] = [
        StreamEvent(
            type="usage",
            data={"input_tokens": 1500, "context_window": TEST_CONTEXT_WINDOW},
        ),
        claude_rate_limit_usage(
            {
                "status": "allowed",
                "resetsAt": resets_at,
                "rateLimitType": "seven_day",
                "isUsingOverage": False,
                "unifiedWindows": {
                    "seven_day": {
                        "utilization": 0.61,
                        "resetsAt": resets_at,
                        "status": "allowed",
                    }
                },
            }
        ),
        BLOCK_FOREVER,
    ]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-rl"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    message_id = sent.json()["message_id"]
    event = await wait_for_message_event(
        message_id,
        "system",
        where=lambda event: "rate_limits_changed" in event["render_payload"],
    )

    expected = {
        "windows": {
            "seven_day": {
                "utilization": 0.61,
                "resets_at": resets_at,
                "status": "allowed",
            }
        },
        "is_using_overage": False,
    }
    assert event["render_payload"] == {
        "rate_limits_changed": True,
        "chat_id": str(chat.id),
    }
    context_events = [
        e
        for e in await read_message_events(message_id)
        if "context_usage" in e["render_payload"]
    ]
    assert len(context_events) == 1
    response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/rate-limits", headers=headers
    )
    assert response.status_code == 200
    assert response.json() == expected

    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat.id}/stream", headers=headers
    )
    assert cancel_response.status_code == 204


async def test_rate_limit_windows_merge_and_expire(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-rm")
    now = int(time.time())
    script = [
        claude_rate_limit_usage(
            {
                "status": "allowed_warning",
                "resetsAt": now + 600,
                "rateLimitType": "five_hour",
            }
        ),
        claude_rate_limit_usage(
            {
                "status": "allowed",
                "isUsingOverage": True,
                "unifiedWindows": {
                    "seven_day": {"resetsAt": now + 3600, "status": "allowed"},
                    "seven_day_opus": {
                        "utilization": 1.0,
                        "resetsAt": now - 1,
                        "status": "rejected",
                    },
                },
            }
        ),
    ]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-rm"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await run_background_task(chat.id)

    response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/rate-limits", headers=headers
    )
    assert response.json() == {
        "windows": {
            "five_hour": {
                "utilization": None,
                "resets_at": now + 600,
                "status": "allowed_warning",
            },
            "seven_day": {
                "utilization": None,
                "resets_at": now + 3600,
                "status": "allowed",
            },
        },
        "is_using_overage": True,
    }


async def test_send_message_new_chat_generates_title_in_background(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id=None)

    main_script = [StreamEvent(type="assistant_text", text="Hi there")]
    title_script = [StreamEvent(type="assistant_text", text="Greeting Chat")]
    acp_factory.queue(FakeAcpSession([main_script], session_id="new-session-1"))
    acp_factory.queue(FakeAcpSession([title_script], session_id="title-session"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await run_background_task(chat.id)

    # Title generation runs as an untracked fire-and-forget task (no handle to
    # await), so poll the chat detail endpoint until it lands.
    deadline = time.monotonic() + 5.0
    title = None
    while title != "Greeting Chat" and time.monotonic() < deadline:
        detail_response = await client.get(
            f"/api/v1/chat/chats/{chat.id}", headers=headers
        )
        assert detail_response.status_code == 200
        title = detail_response.json()["title"]
        await asyncio.sleep(0.01)

    assert title == "Greeting Chat"
    await db_session.refresh(chat)
    assert chat.session_id == "new-session-1"


async def test_pinned_memories_reach_only_the_first_prompt_of_a_new_session(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id=None)
    pinned = Memory(
        user_id=user.id,
        workspace_id=workspace.id,
        title="Tabs",
        content="Indent with tabs.",
        pinned=True,
    )
    unpinned = Memory(user_id=user.id, title="Unpinned", content="Not injected.")
    db_session.add_all([pinned, unpinned])
    await db_session.commit()

    session = FakeAcpSession(
        [
            [StreamEvent(type="assistant_text", text="First")],
            [StreamEvent(type="assistant_text", text="Second")],
        ],
        session_id="memory-session",
    )
    acp_factory.queue(session)
    acp_factory.queue(
        FakeAcpSession(
            [[StreamEvent(type="assistant_text", text="Title")]],
            session_id="title-session",
        )
    )

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await run_background_task(chat.id)
    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Second prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await run_background_task(chat.id)

    first, second = session.prompt_calls
    assert (
        "<memory>\nPinned memories (full content):\n"
        f"- {pinned.id} [workspace] Tabs: Indent with tabs.\n"
        "Other memories (titles only; read one by id with read_memories, "
        "use search_memory for topics not listed here):\n"
        f"- {unpinned.id} [global] Unpinned\n</memory>\n\n"
    ) in first
    assert "Not injected." not in first
    assert first.endswith("<user_prompt>First prompt</user_prompt>")
    assert "<memory>" not in second
    assert second.endswith("<user_prompt>Second prompt</user_prompt>")


async def test_send_message_extracts_and_strips_prompt_suggestions(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-2")

    script = [
        StreamEvent(
            type="assistant_text",
            text=(
                'Done.\n<prompt_suggestions>["Add tests", "Update docs"]'
                "</prompt_suggestions>"
            ),
        ),
    ]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-2"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    await run_background_task(chat.id)

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    items = messages_response.json()["items"]
    assistant_item = next(item for item in items if item["id"] == result["message_id"])
    assert assistant_item["content_text"] == "Done."
    events = assistant_item["content_render"]["events"]
    assert events[-1] == {
        "type": "prompt_suggestions",
        "suggestions": ["Add tests", "Update docs"],
    }


async def test_permission_request_respond_allows_and_denies_then_stream_completes(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-3")

    allow_step = PermissionStep(
        options=[("allow_once", "Allow", "allow"), ("reject_once", "Reject", "reject")],
        tool_call_id="tool-allow",
        on_response={
            "allow": [StreamEvent(type="assistant_text", text="Wrote file. ")]
        },
    )
    deny_step = PermissionStep(
        options=[("allow_once", "Allow", "allow")],
        tool_call_id="tool-deny",
        on_response={"": [StreamEvent(type="assistant_text", text="Skipped action.")]},
    )
    script = [allow_step, deny_step]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-3"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    message_id = result["message_id"]

    def request_id_is(request_id: str) -> Callable[[dict[str, Any]], bool]:
        return lambda event: event["render_payload"]["request_id"] == request_id

    await wait_for_message_event(
        message_id,
        "permission_request",
        where=request_id_is("tool-allow"),
    )
    allow_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/permissions/tool-allow/respond",
        data={"option_id": "allow"},
        headers=headers,
    )
    assert allow_response.status_code == 200
    assert allow_response.json() == {"success": True}

    await wait_for_message_event(
        message_id,
        "permission_request",
        where=request_id_is("tool-deny"),
    )
    deny_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/permissions/tool-deny/respond",
        headers=headers,
    )
    assert deny_response.status_code == 200

    await run_background_task(chat.id)

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    items = messages_response.json()["items"]
    assistant_item = next(item for item in items if item["id"] == message_id)
    assert assistant_item["stream_status"] == MessageStreamStatus.COMPLETED.value
    assert assistant_item["content_text"] == "Wrote file. Skipped action."


async def test_respond_to_permission_returns_404_for_unknown_request(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-x")

    response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/permissions/unknown-request/respond",
        data={"option_id": "allow"},
        headers=headers,
    )
    assert response.status_code == 404


async def test_cancel_stream_marks_message_interrupted(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-4")

    script = [
        StreamEvent(type="assistant_text", text="Working..."),
        ToolCallStart(
            session_update="tool_call", tool_call_id="tool-sleep", title="sleep 25"
        ),
        BLOCK_FOREVER,
    ]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-4"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    message_id = result["message_id"]

    await wait_for_message_event(message_id, "stream_started")

    # DELETE holds its response until the turn unwinds, so the background
    # task is already finished and the terminal state persisted.
    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat.id}/stream", headers=headers
    )
    assert cancel_response.status_code == 204

    assistant_item = await get_message_item(client, headers, chat, message_id)
    assert assistant_item["stream_status"] == MessageStreamStatus.INTERRUPTED.value
    assert assistant_item["content_text"] == "Working..."
    tool_events = [
        event
        for event in assistant_item["content_render"]["events"]
        if event["type"].startswith("tool_")
    ]
    assert [(e["type"], e["tool"]["status"]) for e in tool_events] == [
        ("tool_started", "started"),
        ("tool_failed", "failed"),
    ]
    assert await get_event_types(message_id) == ["cancelled"]


async def test_cancel_while_idle_does_not_interrupt_the_next_turn(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    # A stale Stop click must not leave a pending cancel behind for the next
    # turn to consume at bootstrap.
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-idle")
    acp_factory.queue(
        FakeAcpSession(
            [[StreamEvent(type="assistant_text", text="Ran fine")]],
            session_id="resumed-idle",
        )
    )

    response = await client.delete(
        f"/api/v1/chat/chats/{chat.id}/stream", headers=headers
    )
    assert response.status_code == 204

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    await run_background_task(chat.id)

    assistant_item = await get_message_item(client, headers, chat, result["message_id"])
    assert assistant_item["stream_status"] == MessageStreamStatus.COMPLETED.value
    assert assistant_item["content_text"] == "Ran fine"


class GatedSandboxProvider(FakeSandboxProvider):
    # Holds the first sandbox command (the turn-start checkpoint probe) open so
    # a test can act inside the window between reservation and task start.
    def __init__(self) -> None:
        super().__init__()
        self.entered = asyncio.Event()
        self.release = asyncio.Event()

    async def execute_command(
        self,
        sandbox_id: str,
        command: str,
        envs: dict[str, str] | None = None,
        timeout: int = 120,
    ) -> CommandResult:
        if not self.entered.is_set():
            self.entered.set()
            await self.release.wait()
        return await super().execute_command(sandbox_id, command, envs, timeout)


async def test_cancel_during_turn_start_interrupts_before_agent_is_prompted(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    fake_sandbox_provider: FakeProviderFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(
        db_session, user, workspace, session_id="resumed-start"
    )
    provider = GatedSandboxProvider()
    fake_sandbox_provider.provider = provider
    acp_session = FakeAcpSession([], session_id="resumed-start")
    acp_factory.queue(acp_session)
    acp_factory.queue(
        FakeAcpSession([[StreamEvent(type="assistant_text", text="Resent reply")]])
    )

    send_task = asyncio.create_task(
        send_message(
            client,
            headers,
            chat_id=str(chat.id),
            model_id=TEST_MODEL_ID,
            prompt="Stopped early",
            permission_mode="bypassPermissions",
        )
    )
    await asyncio.wait_for(provider.entered.wait(), timeout=5.0)
    assert ChatStreamRuntime.has_pending_start(str(chat.id))

    cancel_task = asyncio.create_task(
        client.delete(f"/api/v1/chat/chats/{chat.id}/stream", headers=headers)
    )
    await wait_until(lambda: str(chat.id) in session_registry._pending_cancels)
    provider.release.set()

    sent = await asyncio.wait_for(send_task, timeout=5.0)
    assert sent.status_code == 200
    message_id = sent.json()["message_id"]
    cancel_response = await asyncio.wait_for(cancel_task, timeout=5.0)
    assert cancel_response.status_code == 204

    # DELETE returned only after the turn unwound: interrupted, agent untouched.
    assistant_item = await get_message_item(client, headers, chat, message_id)
    assert assistant_item["stream_status"] == MessageStreamStatus.INTERRUPTED.value
    assert await get_event_types(message_id) == ["cancelled"]
    assert acp_session.prompt_calls == []

    # The reservation is free again, so an immediate resend starts a turn.
    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Try again",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    resend = sent.json()
    await run_background_task(chat.id)
    resent_item = await get_message_item(client, headers, chat, resend["message_id"])
    assert resent_item["stream_status"] == MessageStreamStatus.COMPLETED.value
    assert resent_item["content_text"] == "Resent reply"


async def test_stream_failure_marks_message_failed_and_emits_bootstrap_error(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-5")

    script = [RuntimeError("boom")]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-5"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    message_id = result["message_id"]

    task = find_background_task(chat.id)
    with pytest.raises(RuntimeError, match="boom"):
        await asyncio.wait_for(task, timeout=5.0)

    assistant_item = await get_message_item(client, headers, chat, message_id)
    assert assistant_item["stream_status"] == MessageStreamStatus.FAILED.value
    events = assistant_item["content_render"]["events"]
    assert events[-1]["type"] == "assistant_text"
    assert "Error: boom" in events[-1]["text"]

    # The error terminal event is appended after the snapshot prune so it
    # survives — reconnecting clients need it to leave streaming mode.
    assert await get_event_types(message_id) == ["error"]


@pytest.mark.parametrize("stored_before_devices", [False, True])
async def test_queued_message_is_processed_automatically_after_stream_completes(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
    stored_before_devices: bool,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-6")

    # Same fingerprint across turns → one ACP session reused, not two.
    first_script = [StreamEvent(type="assistant_text", text="First turn done")]
    second_script = [StreamEvent(type="assistant_text", text="Second turn done")]
    acp_factory.queue(
        FakeAcpSession([first_script, second_script], session_id="resumed-6")
    )

    queue_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue",
        data={"content": "Follow-up prompt", "model_id": TEST_MODEL_ID},
        headers=headers,
    )
    assert queue_response.status_code == 201
    if stored_before_devices:
        key = REDIS_KEY_CHAT_QUEUE.format(queue_id=chat.id)
        stored = json.loads(await endpoint_cache.store.get(key) or "[]")
        for item in stored:
            del item["device_ids"]
        await endpoint_cache.store.set(key, json.dumps(stored))
    listed = await client.get(f"/api/v1/chat/chats/{chat.id}/queue", headers=headers)
    assert [item["content"] for item in listed.json()] == ["Follow-up prompt"]

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    first_result = sent.json()
    first_message_id = first_result["message_id"]

    # The follow-up task is registered by the first one before it finishes.
    await run_background_task(chat.id)
    await run_background_task(chat.id)

    queue_list_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    assert queue_list_response.json() == []

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    items = messages_response.json()["items"]
    assert len(items) == 4

    first_assistant = next(item for item in items if item["id"] == first_message_id)
    assert first_assistant["stream_status"] == MessageStreamStatus.COMPLETED.value

    second_assistant = next(
        item
        for item in items
        if item["role"] == "assistant" and item["id"] != first_message_id
    )
    assert second_assistant["stream_status"] == MessageStreamStatus.COMPLETED.value
    assert second_assistant["content_text"] == "Second turn done"

    assert any(
        item["role"] == "user" and item["content_text"] == "Follow-up prompt"
        for item in items
    )

    # Handoff survives snapshot; turn-one "complete" deferred to follow-up.
    first_events = await read_message_events(first_message_id)
    assert [e["event_type"] for e in first_events] == ["queue_processing"]
    assert first_events[0]["render_payload"]["content"] == "Follow-up prompt"


async def test_message_queued_after_the_turns_queue_check_runs_after_the_turn(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-late")
    acp_factory.queue(
        FakeAcpSession(
            [
                [StreamEvent(type="assistant_text", text="First turn done")],
                [StreamEvent(type="assistant_text", text="Late turn done")],
            ],
            session_id="resumed-late",
        )
    )

    queue_checked = asyncio.Event()
    release_turn = asyncio.Event()
    process_next_queued = ChatStreamRuntime._process_next_queued

    async def check_queue_then_hold(runtime: ChatStreamRuntime, **kwargs: Any) -> bool:
        processed = await process_next_queued(runtime, **kwargs)
        queue_checked.set()
        await release_turn.wait()
        return processed

    monkeypatch.setattr(
        ChatStreamRuntime, "_process_next_queued", check_queue_then_hold
    )
    chat_events: list[dict[str, Any]] = []

    async def record_chat_event(user_id: UUID, payload: dict[str, Any]) -> None:
        chat_events.append(payload)

    monkeypatch.setattr(ChatEventPublisher, "publish", staticmethod(record_chat_event))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await asyncio.wait_for(queue_checked.wait(), timeout=5)

    queue_request = asyncio.create_task(
        client.post(
            f"/api/v1/chat/chats/{chat.id}/queue",
            data={"content": "Late follow-up", "model_id": TEST_MODEL_ID},
            headers=headers,
        )
    )
    key = REDIS_KEY_CHAT_QUEUE.format(queue_id=chat.id)
    deadline = time.monotonic() + 5
    while not await endpoint_cache.store.get(key):
        assert time.monotonic() < deadline
        await asyncio.sleep(0.01)
    release_turn.set()

    queue_response = await asyncio.wait_for(queue_request, timeout=5)
    assert queue_response.status_code == 201
    assert queue_response.json()["started"] is True
    await run_background_task(chat.id)

    items = (
        await client.get(f"/api/v1/chat/chats/{chat.id}/messages", headers=headers)
    ).json()["items"]
    assert [(item["role"], item["content_text"]) for item in items] == [
        ("assistant", "Late turn done"),
        ("user", "Late follow-up"),
        ("assistant", "First turn done"),
        ("user", "First prompt"),
    ]
    late_started = chat_events[-1]
    assert (
        late_started["kind"],
        late_started["message_id"],
        late_started["content"],
    ) == (
        "stream_started",
        items[0]["id"],
        "Late follow-up",
    )
    queue_list = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    assert queue_list.json() == []


async def test_late_queued_message_taken_by_the_turns_chain_returns_started(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(
        db_session, user, workspace, session_id="resumed-chain"
    )
    acp_factory.queue(
        FakeAcpSession(
            [
                [StreamEvent(type="assistant_text", text="First turn done")],
                [StreamEvent(type="assistant_text", text="Chained"), BLOCK_FOREVER],
            ],
            session_id="resumed-chain",
        )
    )

    turn_completing = asyncio.Event()
    message_queued = asyncio.Event()
    process_next_queued = ChatStreamRuntime._process_next_queued

    async def hold_before_queue_check(
        runtime: ChatStreamRuntime, **kwargs: Any
    ) -> bool:
        turn_completing.set()
        await message_queued.wait()
        return await process_next_queued(runtime, **kwargs)

    monkeypatch.setattr(
        ChatStreamRuntime, "_process_next_queued", hold_before_queue_check
    )

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    first = sent.json()
    await asyncio.wait_for(turn_completing.wait(), timeout=5)
    queue_request = asyncio.create_task(
        client.post(
            f"/api/v1/chat/chats/{chat.id}/queue",
            data={"content": "Late follow-up", "model_id": TEST_MODEL_ID},
            headers=headers,
        )
    )
    key = REDIS_KEY_CHAT_QUEUE.format(queue_id=chat.id)
    deadline = time.monotonic() + 5
    while not await endpoint_cache.store.get(key):
        assert time.monotonic() < deadline
        await asyncio.sleep(0.01)
    message_queued.set()

    queue_response = await asyncio.wait_for(queue_request, timeout=5)
    assert queue_response.status_code == 201
    assert queue_response.json()["started"] is True
    await wait_for_message_event(first["message_id"], "queue_processing")
    assert not find_background_task(chat.id).done()

    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat.id}/stream", headers=headers
    )
    assert cancel_response.status_code == 204
    queue_list = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    assert queue_list.json() == []


async def test_send_now_after_the_turns_queue_check_starts_after_the_turn(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(
        db_session, user, workspace, session_id="resumed-late-send-now"
    )
    acp_factory.queue(
        FakeAcpSession(
            [
                [StreamEvent(type="assistant_text", text="First turn done")],
                [StreamEvent(type="assistant_text", text="Send-now turn done")],
            ],
            session_id="resumed-late-send-now",
        )
    )

    queue_checked = asyncio.Event()
    release_turn = asyncio.Event()
    steer_checked = asyncio.Event()
    process_next_queued = ChatStreamRuntime._process_next_queued
    steer_send_now = ChatStreamRuntime.steer_send_now

    async def check_queue_then_hold(runtime: ChatStreamRuntime, **kwargs: Any) -> bool:
        processed = await process_next_queued(runtime, **kwargs)
        queue_checked.set()
        await release_turn.wait()
        return processed

    async def record_steer_check(chat_id: str) -> bool:
        steered = await steer_send_now(chat_id)
        steer_checked.set()
        return steered

    monkeypatch.setattr(
        ChatStreamRuntime, "_process_next_queued", check_queue_then_hold
    )
    monkeypatch.setattr(ChatStreamRuntime, "steer_send_now", record_steer_check)

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await asyncio.wait_for(queue_checked.wait(), timeout=5)
    queue_request = asyncio.create_task(
        client.post(
            f"/api/v1/chat/chats/{chat.id}/queue",
            data={
                "content": "Late send-now",
                "model_id": TEST_MODEL_ID,
                "send_now": "true",
            },
            headers=headers,
        )
    )
    await asyncio.wait_for(steer_checked.wait(), timeout=5)
    release_turn.set()

    queue_response = await asyncio.wait_for(queue_request, timeout=5)
    assert queue_response.status_code == 201
    assert queue_response.json()["send_now_failed"] is False
    await run_background_task(chat.id)

    items = (
        await client.get(f"/api/v1/chat/chats/{chat.id}/messages", headers=headers)
    ).json()["items"]
    assert [(item["role"], item["content_text"]) for item in items] == [
        ("assistant", "Send-now turn done"),
        ("user", "Late send-now"),
        ("assistant", "First turn done"),
        ("user", "First prompt"),
    ]
    assert {item["stream_status"] for item in items} == {
        MessageStreamStatus.COMPLETED.value
    }
    assert not session_registry._pending_cancels
    queue_list = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    assert queue_list.json() == []


@pytest.mark.parametrize(
    ("steer_outcome", "queued_mode", "expected_steer_calls"),
    [
        pytest.param(None, "bypassPermissions", 0, id="agent-cannot-steer"),
        pytest.param("promptRequired", "bypassPermissions", 1, id="steer-refused"),
        # Injecting would run the message under the active turn's settings.
        pytest.param("injected", "build", 0, id="settings-differ"),
    ],
)
async def test_send_now_cancels_active_generation_and_starts_queued_message(
    steer_outcome: Literal["injected", "promptRequired"] | None,
    queued_mode: str,
    expected_steer_calls: int,
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-7")

    first_script = [StreamEvent(type="assistant_text", text="Working"), BLOCK_FOREVER]
    second_script = [StreamEvent(type="assistant_text", text="Send-now turn done")]
    acp_session = FakeAcpSession(
        [first_script, second_script],
        session_id="resumed-7",
        steer_outcome=steer_outcome,
    )
    acp_factory.queue(acp_session)

    queue_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue",
        data={
            "content": "Urgent follow-up",
            "model_id": TEST_MODEL_ID,
            "permission_mode": queued_mode,
        },
        headers=headers,
    )
    assert queue_response.status_code == 201
    queued_id = queue_response.json()["id"]

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    first_result = sent.json()
    first_message_id = first_result["message_id"]
    await wait_for_steerable_runtime(chat.id)

    send_now_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue/{queued_id}/send-now", headers=headers
    )
    assert send_now_response.status_code == 204

    await run_background_task(chat.id)
    await run_background_task(chat.id)

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    items = messages_response.json()["items"]
    first_assistant = next(item for item in items if item["id"] == first_message_id)
    assert first_assistant["stream_status"] == MessageStreamStatus.INTERRUPTED.value

    second_assistant = next(
        item
        for item in items
        if item["role"] == "assistant" and item["id"] != first_message_id
    )
    assert second_assistant["content_text"] == "Send-now turn done"
    assert second_assistant["stream_status"] == MessageStreamStatus.COMPLETED.value
    assert "Urgent follow-up" in acp_session.prompt_calls[-1]
    assert len(acp_session.steer_calls) == expected_steer_calls
    if queued_mode == "build":
        assert acp_session.set_mode_calls[-1] == "build"

    queue_list_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    assert queue_list_response.json() == []


async def test_send_now_steers_active_turn_inline(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-9")

    script = [
        StreamEvent(type="assistant_text", text="Working"),
        WAIT_FOR_STEER,
        StreamEvent(type="assistant_text", text="Steered reply"),
    ]
    acp_session = FakeAcpSession(
        [script], session_id="resumed-9", steer_outcome="injected"
    )
    acp_factory.queue(acp_session)

    queue_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue",
        data={"content": "Change course", "model_id": TEST_MODEL_ID},
        headers=headers,
    )
    queued_id = queue_response.json()["id"]

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await wait_for_steerable_runtime(chat.id)

    send_now_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue/{queued_id}/send-now", headers=headers
    )
    assert send_now_response.status_code == 204

    await run_background_task(chat.id)

    assert acp_session.cancel_calls == 0
    assert len(acp_session.prompt_calls) == 1
    assert "Change course" in acp_session.steer_calls[0]

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    items = messages_response.json()["items"]
    assert len(items) == 2
    assistant = next(item for item in items if item["role"] == "assistant")
    assert assistant["stream_status"] == MessageStreamStatus.COMPLETED.value
    events = assistant["content_render"]["events"]
    assert [(e["type"], e.get("text")) for e in events] == [
        ("assistant_text", "Working"),
        ("user_steering", "Change course"),
        ("assistant_text", "Steered reply"),
    ]

    queue_list_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    assert queue_list_response.json() == []


async def test_send_now_never_steers_a_queued_video(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-9")
    acp_session = FakeAcpSession(
        [[BLOCK_FOREVER]], session_id="resumed-9", steer_outcome="injected"
    )
    acp_factory.queue(acp_session)
    queue = QueueService(endpoint_cache.store)
    queued = await queue.add_message(
        str(chat.id),
        QueuedMessageBase(
            content="Watch", model_id=TEST_MODEL_ID, device_ids=frozenset()
        ),
        [
            {
                "file_url": "/preview",
                "file_path": "temp/clip.mp4",
                "file_type": "video",
                "filename": "clip.mp4",
            }
        ],
    )
    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await wait_for_steerable_runtime(chat.id)
    assert await queue.mark_send_now(str(chat.id), str(queued.id), frozenset())

    assert await ChatStreamRuntime.steer_send_now(str(chat.id)) is False

    assert acp_session.steer_calls == []
    assert [item.id for item in await queue.get_queue(str(chat.id))] == [queued.id]
    await queue.clear_queue(str(chat.id))


@pytest.mark.parametrize("child_on_device", [False, True])
async def test_child_result_steers_only_a_turn_acting_for_its_devices(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    child_on_device: bool,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    parent = await create_chat_row(db_session, user, workspace, session_id="p-1")
    child = await create_chat_row(db_session, user, workspace, title="Child")
    device = PairedDevice(user_id=user.id, name="Laptop")
    db_session.add(device)
    await db_session.flush()
    child.parent_chat_id = parent.id
    await db_session.commit()
    child_devices = frozenset({device.id}) if child_on_device else frozenset()
    script = [
        StreamEvent(type="assistant_text", text="Working"),
        WAIT_FOR_STEER,
        StreamEvent(type="assistant_text", text="Done"),
    ]
    acp_session = FakeAcpSession([script], session_id="p-1", steer_outcome="injected")
    acp_factory.queue(acp_session)
    sent = await send_message(
        client,
        headers,
        chat_id=str(parent.id),
        model_id=TEST_MODEL_ID,
        prompt="Delegate",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await wait_for_steerable_runtime(parent.id)

    wake = SubThreadWake()
    wake._pending[str(parent.id)] = {str(child.id): child_devices}
    await wake._flush(str(parent.id))

    if child_on_device:
        assert acp_session.steer_calls == []
        assert wake._pending == {str(parent.id): {str(child.id): child_devices}}
        await client.delete(f"/api/v1/chat/chats/{parent.id}/stream", headers=headers)
    else:
        [steered] = acp_session.steer_calls
        assert str(child.id) in steered
        assert wake._pending == {}
        await run_background_task(parent.id)


async def test_send_now_starts_immediately_when_chat_is_idle(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-8")

    script = [StreamEvent(type="assistant_text", text="Idle send-now turn")]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-8"))

    queue_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue",
        data={"content": "Idle follow-up", "model_id": TEST_MODEL_ID},
        headers=headers,
    )
    queued_id = queue_response.json()["id"]

    assert ChatStreamRuntime.has_active_chat(str(chat.id)) is False

    send_now_response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue/{queued_id}/send-now", headers=headers
    )
    assert send_now_response.status_code == 204

    await run_background_task(chat.id)

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    items = messages_response.json()["items"]
    assert len(items) == 2
    assistant_item = next(item for item in items if item["role"] == "assistant")
    assert assistant_item["content_text"] == "Idle send-now turn"
    assert assistant_item["stream_status"] == MessageStreamStatus.COMPLETED.value

    queue_list_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    assert queue_list_response.json() == []


async def queued_contents(cache: EndpointCache, chat_id: UUID) -> list[str]:
    raw = await cache.store.get(REDIS_KEY_CHAT_QUEUE.format(queue_id=chat_id))
    return [item["content"] for item in json.loads(raw or "[]")]


async def user_prompts(db_session: AsyncSession, chat_id: UUID) -> list[str]:
    result = await db_session.scalars(
        select(Message.content_text).where(
            Message.chat_id == chat_id, Message.role == MessageRole.USER
        )
    )
    return list(result)


async def test_idle_queue_does_not_start_a_turn_in_a_deleted_chat(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    chat.deleted_at = datetime.now(timezone.utc)
    await db_session.commit()
    monkeypatch.setattr(ChatStreamRuntime, "_completed_turn_chat_ids", {str(chat.id)})
    await QueueService(endpoint_cache.store).add_message(
        str(chat.id),
        QueuedMessageBase(
            content="Queued after delete",
            model_id=TEST_MODEL_ID,
            device_ids=frozenset(),
        ),
    )

    with pytest.raises(AgentException, match="not found for idle queue"):
        await ChatStreamRuntime.process_queue_idle(str(chat.id), SessionLocal)

    assert await user_prompts(db_session, chat.id) == []
    assert await queued_contents(endpoint_cache, chat.id) == []


async def test_post_turn_handoff_does_not_start_a_turn_in_a_deleted_chat(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="deleted-1")
    acp_factory.queue(
        FakeAcpSession(
            [
                [StreamEvent(type="assistant_text", text="First turn done")],
                [StreamEvent(type="assistant_text", text="Must not run")],
            ],
            session_id="deleted-1",
        )
    )
    process_next_queued = ChatStreamRuntime._process_next_queued

    async def delete_then_process(runtime: ChatStreamRuntime, **kwargs: Any) -> bool:
        async with SessionLocal() as db:
            await db.execute(
                update(Chat)
                .where(Chat.id == chat.id)
                .values(deleted_at=datetime.now(timezone.utc))
            )
            await db.commit()
        await QueueService(endpoint_cache.store).add_message(
            str(chat.id),
            QueuedMessageBase(
                content="Queued after delete",
                model_id=TEST_MODEL_ID,
                device_ids=frozenset(),
            ),
        )
        return await process_next_queued(runtime, **kwargs)

    monkeypatch.setattr(ChatStreamRuntime, "_process_next_queued", delete_then_process)

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await run_background_task(chat.id)

    assert ChatStreamRuntime.has_active_chat(str(chat.id)) is False
    assert await user_prompts(db_session, chat.id) == ["First prompt"]
    assert await queued_contents(endpoint_cache, chat.id) == []


@asynccontextmanager
async def failing_session() -> AsyncIterator[AsyncSession]:
    raise SQLAlchemyError("database unavailable")
    yield  # unreachable: makes this a generator


async def queue_and_pop(cache: EndpointCache, chat_id: UUID) -> dict[str, Any]:
    queue = QueueService(cache.store)
    await queue.add_message(
        str(chat_id),
        QueuedMessageBase(
            content="Popped", model_id=TEST_MODEL_ID, device_ids=frozenset()
        ),
    )
    popped = await queue.pop_next_message(str(chat_id))
    assert popped is not None
    return popped


async def test_post_turn_requeue_cancelled_by_a_chat_delete_leaves_no_prompt(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="deleted-3")
    acp_factory.queue(
        FakeAcpSession(
            [[StreamEvent(type="assistant_text", text="Done")]], session_id="deleted-3"
        )
    )
    await QueueService(endpoint_cache.store).add_message(
        str(chat.id),
        QueuedMessageBase(
            content="Queued", model_id=TEST_MODEL_ID, device_ids=frozenset()
        ),
    )
    requeue_check = asyncio.Event()
    start_checked = False

    async def chat_is_deleted(*_args: object) -> bool:
        # The first check refuses the queued turn, the second guards the requeue.
        nonlocal start_checked
        if start_checked:
            requeue_check.set()
            await asyncio.Event().wait()
        start_checked = True
        return False

    monkeypatch.setattr(ChatStreamRuntime, "_chat_is_live", chat_is_deleted)
    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    turn = find_background_task(chat.id)
    await asyncio.wait_for(requeue_check.wait(), timeout=5)

    await session_registry.terminate(str(chat.id))

    assert turn.cancelled()
    assert await queued_contents(endpoint_cache, chat.id) == []


async def test_requeue_checks_the_chat_and_writes_under_the_queue_lock(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    popped = await queue_and_pop(endpoint_cache, chat.id)
    chat_is_live = ChatStreamRuntime._chat_is_live
    checked = asyncio.Event()
    release = asyncio.Event()

    async def held_check(*args: Any) -> bool:
        live = await chat_is_live(*args)
        checked.set()
        await release.wait()
        return live

    monkeypatch.setattr(ChatStreamRuntime, "_chat_is_live", held_check)
    requeue = asyncio.create_task(
        ChatStreamRuntime._requeue_message_quietly(str(chat.id), popped, SessionLocal)
    )
    await checked.wait()
    assert await queued_contents(endpoint_cache, chat.id) == []

    # The chat is deleted after the check saw it live.
    clear = asyncio.create_task(QueueService.clear_queues([str(chat.id)]))
    await asyncio.wait({clear}, timeout=RACE_WINDOW_SECONDS)
    release.set()
    await asyncio.gather(requeue, clear)

    assert await queued_contents(endpoint_cache, chat.id) == []


async def test_requeue_keeps_the_prompt_when_the_chat_check_fails(
    endpoint_cache: EndpointCache,
) -> None:
    chat_id = uuid4()
    popped = await queue_and_pop(endpoint_cache, chat_id)

    await ChatStreamRuntime._requeue_message_quietly(
        str(chat_id), popped, failing_session
    )

    assert await queued_contents(endpoint_cache, chat_id) == ["Popped"]


async def test_refused_steering_does_not_restore_the_queue_of_a_deleted_chat(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="deleted-2")
    acp_session = FakeAcpSession(
        [[BLOCK_FOREVER]], session_id="deleted-2", steer_outcome="promptRequired"
    )
    acp_factory.queue(acp_session)
    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="First prompt",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await wait_for_steerable_runtime(chat.id)
    chat.deleted_at = datetime.now(timezone.utc)
    await db_session.commit()
    queue = QueueService(endpoint_cache.store)
    queued = await queue.add_message(
        str(chat.id),
        QueuedMessageBase(
            content="Steer", model_id=TEST_MODEL_ID, device_ids=frozenset()
        ),
    )
    await queue.mark_send_now(str(chat.id), str(queued.id), frozenset())

    assert await ChatStreamRuntime.steer_send_now(str(chat.id)) is False

    assert len(acp_session.steer_calls) == 1
    assert await queued_contents(endpoint_cache, chat.id) == []
    send_now_key = REDIS_KEY_CHAT_QUEUE_SEND_NOW.format(chat_id=chat.id)
    assert await endpoint_cache.store.get(send_now_key) is None


async def test_active_streams_and_status_reflect_running_turn_for_owner_only(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    other_headers, _, _ = await create_authenticated_workspace(
        db_session, create_user, login, email="other@example.com", username="other"
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-10")
    acp_factory.queue(FakeAcpSession([[BLOCK_FOREVER]], session_id="resumed-10"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    message_id = result["message_id"]

    active_streams_response = await client.get(
        "/api/v1/chat/chats/active-streams", headers=headers
    )
    assert active_streams_response.status_code == 200
    [active_stream] = active_streams_response.json()
    assert active_stream["chat_id"] == str(chat.id)
    assert active_stream["message_id"] == message_id

    other_streams_response = await client.get(
        "/api/v1/chat/chats/active-streams", headers=other_headers
    )
    assert other_streams_response.json() == []

    status_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/status", headers=headers
    )
    assert status_response.status_code == 200
    status_body = status_response.json()
    assert status_body["has_active_task"] is True
    assert status_body["message_id"] == message_id

    # DELETE holds its response until the turn unwinds, so nothing leaks.
    await wait_for_message_event(message_id, "stream_started")
    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat.id}/stream", headers=headers
    )
    assert cancel_response.status_code == 204
    status_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/status", headers=headers
    )
    assert status_response.json()["has_active_task"] is False
    active_streams_response = await client.get(
        "/api/v1/chat/chats/active-streams", headers=headers
    )
    assert active_streams_response.json() == []


async def test_stream_with_no_events_raises_and_marks_message_failed(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-13")

    # Empty ACP script (no stream events) must hard-fail, not silent complete.
    acp_factory.queue(FakeAcpSession([[]], session_id="resumed-13"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    message_id = result["message_id"]

    task = find_background_task(chat.id)
    with pytest.raises(Exception, match="Stream completed without any events"):
        await asyncio.wait_for(task, timeout=5.0)

    assistant_item = await get_message_item(client, headers, chat, message_id)
    assert assistant_item["stream_status"] == MessageStreamStatus.FAILED.value


async def test_mid_stream_system_event_updates_chat_session_id(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-14")

    script = [
        StreamEvent(type="system", data={"session_id": "pivoted-session"}),
        StreamEvent(type="assistant_text", text="Pivoted"),
    ]
    # Pivot via mid-stream "system" event; acp_session_id stays resumed id.
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-14"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    await run_background_task(chat.id)

    # The session update is persisted by a fire-and-forget task.
    deadline = time.monotonic() + 5.0
    session_id = None
    while session_id != "pivoted-session" and time.monotonic() < deadline:
        await db_session.refresh(chat)
        session_id = chat.session_id
        await asyncio.sleep(0.01)

    assert session_id == "pivoted-session"


async def test_send_message_with_worktree_runs_agent_in_new_worktree(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    fake_sandbox_provider: FakeProviderFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-15")
    provider = FakeSandboxProvider()
    fake_sandbox_provider.provider = provider
    acp_session = FakeAcpSession(
        [[StreamEvent(type="assistant_text", text="Working in worktree")]],
        session_id="resumed-15",
    )
    acp_factory.queue(acp_session)

    response = await client.post(
        "/api/v1/chat/chat",
        data={
            "prompt": "Do it in a worktree",
            "chat_id": str(chat.id),
            "model_id": TEST_MODEL_ID,
            "permission_mode": "bypassPermissions",
            "worktree": "true",
            "base_branch": "main",
        },
        headers=headers,
    )
    assert response.status_code == 200
    worktree_cwd = response.json()["worktree_cwd"]
    assert worktree_cwd
    assert any(
        sandbox_id == workspace.sandbox_id
        and "worktree add" in command
        and "main" in command
        for sandbox_id, command, _envs in provider.commands
    )

    await run_background_task(chat.id)

    assert acp_session.configs[0].cwd == worktree_cwd
    assistant_item = await get_message_item(
        client, headers, chat, response.json()["message_id"]
    )
    # Emitted up front so the client retargets branch/diff actions mid-turn.
    assert assistant_item["content_render"]["events"][0] == {
        "type": "system",
        "data": {"worktree_cwd": worktree_cwd},
    }
    detail_response = await client.get(f"/api/v1/chat/chats/{chat.id}", headers=headers)
    assert detail_response.json()["worktree_cwd"] == worktree_cwd


async def test_sub_thread_worktree_turn_branches_off_the_inherited_worktree(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    for args in (
        ["-c", "init.defaultBranch=main", "init", "-q"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
        ["config", "commit.gpgsign", "false"],
        ["commit", "-q", "--allow-empty", "-m", "initial"],
    ):
        subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True)
    provider = LocalHostProvider(str(repo))
    monkeypatch.setattr(
        SandboxProvider, "create_provider", lambda *_args, **_kwargs: provider
    )
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    parent = await create_chat_row(db_session, user, workspace, title="Lead")
    parent.worktree_cwd = await GitService(SandboxService(provider)).create_worktree(
        str(workspace.sandbox_id), str(parent.id)
    )
    await db_session.commit()
    subprocess.run(
        ["git", "commit", "-q", "--allow-empty", "-m", "lead work"],
        cwd=repo / parent.worktree_cwd,
        check=True,
    )

    sub_threads = []
    for title in ("Isolated", "Shared"):
        response = await client.post(
            "/api/v1/chat/chats",
            json={
                "title": title,
                "model_id": TEST_MODEL_ID,
                "workspace_id": str(workspace.id),
                "parent_chat_id": str(parent.id),
            },
            headers=headers,
        )
        assert response.json()["worktree_cwd"] == parent.worktree_cwd
        sub_threads.append(response.json()["id"])

    cwds = []
    for sub_thread_id, worktree in zip(sub_threads, ("true", "false"), strict=True):
        acp_session = FakeAcpSession([[StreamEvent(type="assistant_text", text="ok")]])
        acp_factory.queue(acp_session)
        response = await client.post(
            "/api/v1/chat/chat",
            data={
                "prompt": "Work",
                "chat_id": sub_thread_id,
                "model_id": TEST_MODEL_ID,
                "permission_mode": "bypassPermissions",
                "worktree": worktree,
            },
            headers=headers,
        )
        assert response.status_code == 200
        await run_background_task(UUID(sub_thread_id))
        cwds.append(acp_session.configs[0].cwd)

    isolated_cwd, shared_cwd = cwds
    assert isolated_cwd == GitService.chat_worktree_path(sub_threads[0])
    assert git_head(repo / isolated_cwd) == git_head(repo / parent.worktree_cwd)
    assert git_head(repo / isolated_cwd) != git_head(repo)
    assert shared_cwd == parent.worktree_cwd


@pytest.fixture
async def live_server_url(app: FastAPI) -> AsyncIterator[str]:
    # ASGITransport buffers whole body — live SSE needs a real socket server.
    # Plain (anyio-run) fixture: pytest-asyncio would start uvicorn on its own
    # loop, which stops running during the anyio test — requests then hang.
    config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="error")
    server = uvicorn.Server(config)
    serve_task = asyncio.create_task(server.serve())
    deadline = time.monotonic() + 10.0
    while not server.started:
        assert time.monotonic() < deadline, "uvicorn did not start in time"
        await asyncio.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    await serve_task


async def test_stream_sse_replays_backlog_then_delivers_live_events(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    endpoint_cache: EndpointCache,
    live_server_url: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-sse")
    acp_factory.queue(
        FakeAcpSession(
            [[StreamEvent(type="assistant_text", text="hi")]],
            session_id="resumed-sse",
        )
    )
    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    await run_background_task(chat.id)

    # asyncio.timeout turns an SSE regression into a test failure instead of a
    # hung test run.
    async with asyncio.timeout(15):
        sse_client = httpx.AsyncClient(base_url=live_server_url, timeout=10.0)
        async with (
            sse_client,
            sse_client.stream(
                "GET",
                "/api/v1/chat/chats/streams",
                params={"cursors": json.dumps({str(chat.id): 0})},
                headers=headers,
            ) as response,
        ):
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")

            envelopes: list[dict[str, Any]] = []
            lines = response.aiter_lines()
            async for line in lines:
                if line.startswith("data:"):
                    envelopes.append(json.loads(line.removeprefix("data:").strip()))
                    break

            backlog = envelopes[0]
            assert backlog["kind"] == "complete"
            assert backlog["chatId"] == str(chat.id)
            assert backlog["messageId"] == result["message_id"]

            # The generator only subscribes before the backlog replay, so
            # publishing after the first read can't race the subscription.
            live_envelope = StreamEnvelope.serialize(
                chat_id=chat.id,
                message_id=UUID(result["message_id"]),
                stream_id=uuid4(),
                seq=backlog["seq"] + 1,
                kind="complete",
                payload={},
            )
            live_channel = REDIS_KEY_USER_STREAMS_LIVE.format(user_id=user.id)
            assert await endpoint_cache.store.publish(live_channel, live_envelope) == 1

            # Feed stays open; read one live event, don't drain to close.
            async for line in lines:
                if line.startswith("data:"):
                    envelopes.append(json.loads(line.removeprefix("data:").strip()))
                    break

        assert [e["seq"] for e in envelopes] == [backlog["seq"], backlog["seq"] + 1]

        # A closed tab must drop its live subscription, or every reconnect
        # leaks a subscriber that buffers events forever.
        while await endpoint_cache.store.publish(live_channel, live_envelope):
            await asyncio.sleep(0.01)


async def test_sse_endpoints_release_db_connection_while_streaming(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    live_server_url: str,
) -> None:
    # Regression: SSE must release get_db before stream or tabs pin the pool.
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)

    counter = ConnectionCounter()
    sa_event.listen(engine.sync_engine, "checkout", counter.on_checkout)
    sa_event.listen(engine.sync_engine, "checkin", counter.on_checkin)
    try:
        async with asyncio.timeout(15):
            sse_client = httpx.AsyncClient(base_url=live_server_url, timeout=10.0)
            async with (
                sse_client,
                sse_client.stream(
                    "GET", "/api/v1/chat/chats/events", headers=headers
                ) as events_response,
                sse_client.stream(
                    "GET",
                    "/api/v1/chat/chats/streams",
                    params={"cursors": json.dumps({str(chat.id): 0})},
                    headers=headers,
                ) as chat_stream_response,
            ):
                assert events_response.status_code == 200
                assert chat_stream_response.status_code == 200
                # Backlog replay opens a brief session — poll for pool drain.
                while counter.active > 0:
                    await asyncio.sleep(0.01)
    finally:
        # The engine is module-global — unhook so the counter doesn't leak
        # into other tests.
        sa_event.remove(engine.sync_engine, "checkout", counter.on_checkout)
        sa_event.remove(engine.sync_engine, "checkin", counter.on_checkin)


async def test_second_send_while_streaming_is_rejected_with_409(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-409")

    script = [StreamEvent(type="assistant_text", text="Working..."), BLOCK_FOREVER]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-409"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    result = sent.json()
    message_id = result["message_id"]

    second_response = await client.post(
        "/api/v1/chat/chat",
        data={
            "prompt": "Second prompt while streaming",
            "chat_id": str(chat.id),
            "model_id": TEST_MODEL_ID,
            "permission_mode": "bypassPermissions",
        },
        headers=headers,
    )
    assert second_response.status_code == 409

    # Clean up the blocked turn; DELETE holds until the task unwinds.
    await wait_for_message_event(message_id, "stream_started")
    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat.id}/stream", headers=headers
    )
    assert cancel_response.status_code == 204


async def test_mid_turn_snapshot_plus_event_tail_rebuilds_full_output(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A client reconnecting mid-turn renders the persisted snapshot, then
    # replays events past its last_seq — together they must be gap-free.
    monkeypatch.setattr(event_log_module, "SNAPSHOT_CHECKPOINT_INTERVAL_SECONDS", 0.0)
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-rc")
    chunks = [f"chunk-{i} " for i in range(100)]
    script: list[Any] = [
        *(StreamEvent(type="assistant_text", text=chunk) for chunk in chunks),
        StreamEvent(
            type="usage",
            data={"input_tokens": 10, "context_window": TEST_CONTEXT_WINDOW},
        ),
        BLOCK_FOREVER,
    ]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-rc"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    message_id = sent.json()["message_id"]
    # Usage is persisted unbuffered, so every text event before it is too.
    await wait_for_message_event(
        message_id,
        "system",
        where=lambda event: "context_usage" in event["render_payload"],
    )

    snapshot = await get_message_item(client, headers, chat, message_id)
    assert snapshot["stream_status"] == MessageStreamStatus.IN_PROGRESS.value
    assert snapshot["content_text"]
    tail_text = "".join(
        event["render_payload"]["text"]
        for event in await read_message_events(message_id, snapshot["last_seq"])
        if event["event_type"] == "assistant_text"
    )
    assert snapshot["content_text"] + tail_text == "".join(chunks)

    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat.id}/stream", headers=headers
    )
    assert cancel_response.status_code == 204
    final = await get_message_item(client, headers, chat, message_id)
    assert final["content_text"] == "".join(chunks)


async def test_shutdown_cancels_running_turns_and_marks_them_interrupted(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Zero grace period: shutdown cancels at once instead of waiting it out.
    monkeypatch.setattr(
        runtime_module.settings, "BACKGROUND_CHAT_SHUTDOWN_TIMEOUT_SECONDS", 0.0
    )
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="resumed-sd")
    script = [StreamEvent(type="assistant_text", text="Working..."), BLOCK_FOREVER]
    acp_factory.queue(FakeAcpSession([script], session_id="resumed-sd"))

    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    message_id = sent.json()["message_id"]
    await wait_for_message_event(message_id, "stream_started")

    await ChatStreamRuntime.stop_background_chats()

    # Without finalization the turn would stay in_progress until next boot.
    assistant_item = await get_message_item(client, headers, chat, message_id)
    assert assistant_item["stream_status"] == MessageStreamStatus.INTERRUPTED.value
    assert await get_event_types(message_id) == ["cancelled"]
    status_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/status", headers=headers
    )
    assert status_response.json()["has_active_task"] is False


async def test_close_session_deadline_leaves_the_turn_to_finalize(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(session_registry_module, "TASK_CANCEL_TIMEOUT_SECONDS", 0.2)
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="held")
    acp_factory.queue(FakeAcpSession([[BLOCK_FOREVER]], session_id="held"))
    sent = await send_message(
        client,
        headers,
        chat_id=str(chat.id),
        model_id=TEST_MODEL_ID,
        prompt="Hello agent",
        permission_mode="bypassPermissions",
    )
    assert sent.status_code == 200
    message_id = sent.json()["message_id"]
    # Past the turn's setup writes, so the cancel lands on the agent wait.
    await wait_for_steerable_runtime(chat.id)
    turn = find_background_task(chat.id)

    database = engine.url.database
    assert database is not None
    writer = sqlite3.connect(database, isolation_level=None, check_same_thread=False)
    await asyncio.to_thread(writer.execute, "BEGIN IMMEDIATE")
    # Fires only if terminate() waits for the turn instead of its deadline.
    watchdog = asyncio.get_running_loop().call_later(5.0, writer.rollback)
    try:
        with caplog.at_level(logging.WARNING, logger=session_registry_module.__name__):
            await session_registry.terminate(str(chat.id))
        turn_pending_at_return = not turn.done()
    finally:
        watchdog.cancel()
        writer.rollback()
    await asyncio.wait({turn}, timeout=10)
    writer.close()

    assert turn_pending_at_return
    assert f"Turn for chat {chat.id} still running" in caplog.text
    assert turn.done()
    item = await get_message_item(client, headers, chat, message_id)
    assert item["stream_status"] == MessageStreamStatus.INTERRUPTED.value


async def test_reconcile_orphaned_messages_finalizes_without_flagging_chats(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    orphan = Message(
        chat_id=chat.id,
        content_text="partial output",
        content_render={
            "events": [{"type": "assistant_text", "text": "partial output"}]
        },
        last_seq=3,
        active_stream_id=None,
        role=MessageRole.ASSISTANT,
        model_id=TEST_MODEL_ID,
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    db_session.add(orphan)
    await db_session.commit()
    await db_session.refresh(orphan)
    await db_session.refresh(chat)
    updated_at_before = chat.updated_at

    await DeadStreamRecovery.reconcile_orphaned_messages(SessionLocal)

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    item = next(
        i for i in messages_response.json()["items"] if i["id"] == str(orphan.id)
    )
    assert item["stream_status"] == MessageStreamStatus.INTERRUPTED.value
    # A dead turn's wall time is not a real duration.
    assert item["duration_ms"] is None

    # The terminal event survives so reconnecting clients leave streaming mode.
    assert [e["event_type"] for e in await read_message_events(orphan.id)] == [
        "cancelled"
    ]

    # Cleanup is bookkeeping — it must not flag the chat unread or reorder it.
    await db_session.refresh(chat)
    assert chat.updated_at == updated_at_before


async def test_reconcile_folds_events_past_stale_checkpoint(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Checkpoints lag the event log; recovery must keep committed output past
    # the checkpoint across replay pages before the terminal prune drops it.
    monkeypatch.setattr(message_module, "EVENT_REPLAY_PAGE_SIZE", 2)
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    orphan = Message(
        chat_id=chat.id,
        content_text="Hel",
        content_render={"events": [{"type": "assistant_text", "text": "Hel"}]},
        last_seq=3,
        role=MessageRole.ASSISTANT,
        model_id=TEST_MODEL_ID,
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    # The chat-scoped seq counter is already past the committed events.
    chat.last_event_seq = 6
    db_session.add(orphan)
    await db_session.commit()
    stream_id = uuid4()
    for seq, kind, payload in [
        (4, "assistant_text", {"text": "lo"}),
        (5, "stream_started", {"status": "started"}),
        (6, "assistant_text", {"text": " world"}),
    ]:
        db_session.add(
            MessageEvent(
                chat_id=chat.id,
                message_id=orphan.id,
                stream_id=stream_id,
                seq=seq,
                event_type=kind,
                render_payload=payload,
                audit_payload=None,
            )
        )
    await db_session.commit()

    await DeadStreamRecovery.reconcile_orphaned_messages(SessionLocal)

    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    item = next(
        i for i in messages_response.json()["items"] if i["id"] == str(orphan.id)
    )
    assert item["content_text"] == "Hello world"
    assert item["content_render"]["events"] == [
        {"type": "assistant_text", "text": "Hello world"}
    ]
    assert item["last_seq"] == 6
    assert [
        (e["event_type"], e["seq"]) for e in await read_message_events(orphan.id)
    ] == [("cancelled", 7)]


@pytest.mark.parametrize(
    ("kind", "payload", "flushed"),
    [
        ("tool_started", {"tool": {"id": "grep", "status": "started"}}, True),
        ("assistant_thinking", {"thinking": "Hmm"}, False),
    ],
)
async def test_flush_snapshot_writes_tool_events_inside_the_debounce_window(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    endpoint_cache: EndpointCache,
    kind: Literal["tool_started", "assistant_thinking"],
    payload: dict[str, Any],
    flushed: bool,
) -> None:
    _headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    message = Message(
        chat_id=chat.id,
        role=MessageRole.ASSISTANT,
        model_id=TEST_MODEL_ID,
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    db_session.add(message)
    await db_session.commit()
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(REDIS_KEY_USER_STREAMS_LIVE.format(user_id=user.id))
    event_log = StreamEventLog(
        message_service=MessageService(session_factory=SessionLocal),
        chat_id=chat.id,
        assistant_message_id=str(message.id),
        stream_id=uuid4(),
        publish_user_id=str(user.id),
        cache=endpoint_cache.store,
    )

    await event_log.append(kind, payload, apply_snapshot=True)
    await event_log.flush_snapshot()

    persisted = await db_session.scalars(
        select(MessageEvent.event_type).where(MessageEvent.message_id == message.id)
    )
    assert list(persisted) == ([kind] if flushed else [])
    published = await pubsub.get_message(timeout=0.1)
    assert (published is not None) == flushed


async def test_chat_events_after_seq_cover_channel_member_chats(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    _headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    channel = Channel(user_id=user.id, workspace_id=workspace.id, name="Review")
    db_session.add(channel)
    await db_session.flush()
    chat = Chat(
        title="alpha",
        user_id=user.id,
        workspace_id=workspace.id,
        channel_id=channel.id,
    )
    db_session.add(chat)
    await db_session.flush()
    message = Message(
        chat_id=chat.id,
        role=MessageRole.ASSISTANT,
        model_id=TEST_MODEL_ID,
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    db_session.add(message)
    await db_session.flush()
    stream_id = uuid4()
    for seq in (1, 2, 3):
        db_session.add(
            MessageEvent(
                chat_id=chat.id,
                message_id=message.id,
                stream_id=stream_id,
                seq=seq,
                event_type="assistant_text",
                render_payload={"text": str(seq)},
                audit_payload=None,
            )
        )
    await db_session.commit()

    events = await MessageService(
        session_factory=SessionLocal
    ).get_chat_events_after_seq(chat.id, 1)

    assert [event.seq for event in events] == [2, 3]


async def test_history_omits_tool_results_only_when_requested(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    tool = {"id": "t1", "name": "Read", "title": "Read file", "input": {"path": "a"}}
    render = {
        "events": [
            {"type": "tool_started", "tool": {**tool, "status": "started"}},
            {
                "type": "tool_completed",
                "tool": {**tool, "status": "completed", "result": "contents"},
            },
            {"type": "assistant_text", "text": "done"},
        ]
    }
    completed, live = (
        Message(
            chat_id=chat.id,
            content_text="done",
            content_render=render,
            role=MessageRole.ASSISTANT,
            model_id=TEST_MODEL_ID,
            stream_status=status,
        )
        for status in (MessageStreamStatus.COMPLETED, MessageStreamStatus.IN_PROGRESS)
    )
    db_session.add_all([completed, live])
    await db_session.commit()

    async def items(params: dict[str, str]) -> dict[str, dict[str, Any]]:
        response = await client.get(
            f"/api/v1/chat/chats/{chat.id}/messages", params=params, headers=headers
        )
        return {i["id"]: i for i in response.json()["items"]}

    plain = await items({})
    assert plain[str(completed.id)]["content_render"] == render
    assert plain[str(completed.id)]["tool_results_omitted"] is False

    slim = await items({"omit_tool_results": "true"})
    slim_completed = slim[str(completed.id)]
    assert slim_completed["tool_results_omitted"] is True
    assert [e.get("tool") for e in slim_completed["content_render"]["events"]] == [
        {**tool, "status": "started"},
        {"id": "t1", "name": "Read", "status": "completed"},
        None,
    ]
    # Live turns stay whole: their snapshot seeds the stream buffer on reconnect.
    assert slim[str(live.id)]["content_render"] == render
    assert slim[str(live.id)]["tool_results_omitted"] is False

    render_response = await client.get(
        f"/api/v1/chat/messages/{completed.id}/render", headers=headers
    )
    assert render_response.status_code == 200
    assert render_response.json() == render

    other_headers, _, _ = await create_authenticated_workspace(
        db_session, create_user, login, email="other@example.com", username="other"
    )
    denied = await client.get(
        f"/api/v1/chat/messages/{completed.id}/render", headers=other_headers
    )
    assert denied.status_code == 404


def completed_tool_event(tool_id: str, parent_id: str | None = None) -> dict[str, Any]:
    return {
        "type": "tool_completed",
        "tool": {"id": tool_id, "parent_id": parent_id, "result": tool_id * 9},
    }


async def test_render_returns_one_tool_with_its_descendants(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)

    grandchild = completed_tool_event("grandchild", "child")
    child = completed_tool_event("child", "agent")
    agent = completed_tool_event("agent")
    events = [
        {"type": "assistant_text", "text": "working"},
        grandchild,
        child,
        completed_tool_event("other"),
        agent,
    ]
    message = Message(
        chat_id=chat.id,
        content_text="working",
        content_render={"events": events},
        role=MessageRole.ASSISTANT,
        model_id=TEST_MODEL_ID,
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    db_session.add(message)
    await db_session.commit()
    url = f"/api/v1/chat/messages/{message.id}/render"

    for tool_id, expected in (
        ("child", [grandchild, child]),
        ("agent", [grandchild, child, agent]),
        ("missing", []),
    ):
        response = await client.get(url, params={"tool_id": tool_id}, headers=headers)
        assert response.json() == {"events": expected}
    whole = await client.get(url, headers=headers)
    assert whole.json() == {"events": events}

    other_headers, _, _ = await create_authenticated_workspace(
        db_session, create_user, login, email="other@example.com", username="other"
    )
    denied = await client.get(url, params={"tool_id": "child"}, headers=other_headers)
    assert denied.status_code == 404


async def test_history_omits_live_tool_results_only_when_requested(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    tool = {"id": "t1", "name": "Read", "title": "Read file", "status": "completed"}
    completed, live = (
        Message(
            chat_id=chat.id,
            content_text="",
            content_render={
                "events": [
                    {"type": "tool_completed", "tool": {**tool, "result": "contents"}}
                ]
            },
            role=MessageRole.ASSISTANT,
            model_id=TEST_MODEL_ID,
            stream_status=status,
            last_seq=7,
        )
        for status in (MessageStreamStatus.COMPLETED, MessageStreamStatus.IN_PROGRESS)
    )
    db_session.add_all([completed, live])
    await db_session.commit()

    async def omitted(params: dict[str, str]) -> set[str]:
        response = await client.get(
            f"/api/v1/chat/chats/{chat.id}/messages", params=params, headers=headers
        )
        slim = set()
        for item in response.json()["items"]:
            assert item["last_seq"] == 7
            has_result = "result" in item["content_render"]["events"][0]["tool"]
            assert item["tool_results_omitted"] is not has_result
            if not has_result:
                slim.add(item["id"])
        return slim

    assert await omitted({"omit_live_tool_results": "true"}) == {str(live.id)}
    assert await omitted(
        {"omit_tool_results": "true", "omit_live_tool_results": "true"}
    ) == {str(completed.id), str(live.id)}


@pytest.mark.parametrize(
    ("accept_encoding", "content_encoding"), [("gzip", "gzip"), ("identity", None)]
)
async def test_large_render_is_stored_text_compressed_once_off_the_event_loop(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    accept_encoding: str,
    content_encoding: str | None,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    message = Message(
        chat_id=chat.id,
        content_text="done",
        content_render={
            "events": [{"type": "assistant_text", "text": "x" * 1_048_576}]
        },
        role=MessageRole.ASSISTANT,
        model_id=TEST_MODEL_ID,
        stream_status=MessageStreamStatus.COMPLETED,
    )
    db_session.add(message)
    await db_session.commit()
    stored = await db_session.scalar(
        text("SELECT content_render FROM messages WHERE id = :id"),
        {"id": message.id.hex},
    )
    threaded = []
    to_thread = asyncio.to_thread

    async def record_to_thread(func: Any, /, *args: Any, **kwargs: Any) -> Any:
        threaded.append(func)
        return await to_thread(func, *args, **kwargs)

    monkeypatch.setattr(asyncio, "to_thread", record_to_thread)

    response = await client.get(
        f"/api/v1/chat/messages/{message.id}/render",
        headers={**headers, "Accept-Encoding": accept_encoding},
    )

    assert response.status_code == 200
    assert response.headers.get("content-encoding") == content_encoding
    assert ("Accept-Encoding" in response.headers.get("vary", "")) == bool(
        content_encoding
    )
    assert response.content == stored.encode()
    assert (gzip.compress in threaded) == bool(content_encoding)


async def test_history_omits_tool_images_without_a_result(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    tool = {"id": "t1", "name": "read", "title": "View Image", "status": "completed"}
    images = [{"mime_type": "image/png", "data": "iVBORw0KGgo="}]
    render = {
        "events": [{"type": "tool_completed", "tool": {**tool, "images": images}}]
    }
    message = Message(
        chat_id=chat.id,
        content_text="",
        content_render=render,
        role=MessageRole.ASSISTANT,
        model_id=TEST_MODEL_ID,
        stream_status=MessageStreamStatus.COMPLETED,
    )
    db_session.add(message)
    await db_session.commit()

    response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages",
        params={"omit_tool_results": "true"},
        headers=headers,
    )
    item = next(i for i in response.json()["items"] if i["id"] == str(message.id))
    assert item["tool_results_omitted"] is True
    assert item["content_render"]["events"] == [
        {"type": "tool_completed", "tool": tool}
    ]

    render_response = await client.get(
        f"/api/v1/chat/messages/{message.id}/render", headers=headers
    )
    assert render_response.json() == render


async def test_failed_turn_start_discards_both_messages(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)

    async def failing_checkpoint(*args: Any, **kwargs: Any) -> None:
        raise ChatException("checkpoint provisioning failed")

    monkeypatch.setattr(TurnScaffold, "create_checkpoint", failing_checkpoint)

    response = await client.post(
        "/api/v1/chat/chat",
        data={
            "prompt": "Prompt whose turn fails to start",
            "chat_id": str(chat.id),
            "model_id": TEST_MODEL_ID,
            "permission_mode": "bypassPermissions",
        },
        headers=headers,
    )
    assert response.status_code == 400

    # A failed start leaves nothing behind: no orphaned user prompt and no
    # in-progress assistant row for startup reconciliation to mop up.
    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    assert messages_response.json()["items"] == []


async def test_json_is_gzipped_but_sse_stays_unencoded_and_unbuffered(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    live_server_url: str,
) -> None:
    headers, _, _ = await create_authenticated_workspace(db_session, create_user, login)
    gzip_headers = {**headers, "Accept-Encoding": "gzip"}

    async with (
        asyncio.timeout(5),
        httpx.AsyncClient(base_url=live_server_url, timeout=10.0) as http,
    ):
        json_response = await http.get("/api/v1/openapi.json", headers=gzip_headers)
        assert json_response.status_code == 200
        assert json_response.headers["content-encoding"] == "gzip"
        assert "Accept-Encoding" in json_response.headers["vary"]
        assert json_response.json()["paths"]

        # /chats/events sends nothing until its 15 s ping, so headers arriving
        # inside the timeout prove the compressor isn't holding the response.
        async with http.stream(
            "GET", "/api/v1/chat/chats/events", headers=gzip_headers
        ) as response:
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            assert "content-encoding" not in response.headers


class SendOnceClient:
    def __init__(
        self,
        client: AsyncClient,
        headers: dict[str, str],
        db_session: AsyncSession,
        chat: Chat,
        session: FakeAcpSession,
    ) -> None:
        self.client = client
        self.headers = headers
        self.db_session = db_session
        self.chat = chat
        self.session = session
        self.message_id = uuid4()

    async def send(
        self, headers: dict[str, str] | None = None, chat_id: UUID | None = None
    ) -> httpx.Response:
        return await self.client.post(
            "/api/v1/chat/chat",
            data={
                "prompt": "Send once",
                "chat_id": str(chat_id or self.chat.id),
                "model_id": TEST_MODEL_ID,
                "user_message_id": str(self.message_id),
            },
            files=IMAGE,
            headers=headers or self.headers,
        )

    async def finish_turn(self) -> None:
        if ChatStreamRuntime.has_active_chat(str(self.chat.id)):
            await run_background_task(self.chat.id)

    async def prompts(self) -> list[str]:
        return await user_prompts(self.db_session, self.chat.id)

    async def rows(self) -> list[Any]:
        result = await self.db_session.execute(
            select(
                Message.id, Message.chat_id, Message.content_text, Message.deleted_at
            ).order_by(Message.id)
        )
        return list(result.all())

    def saved_files(self) -> list[Path]:
        root = Path(get_settings().STORAGE_PATH) / "temp" / str(self.chat.user_id)
        return [path for path in root.rglob("*") if path.is_file()]


@pytest.fixture
async def once(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    acp_factory: FakeAcpSessionFactory,
) -> SendOnceClient:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace, session_id="once")
    done = [StreamEvent(type="assistant_text", text="Done")]
    session = FakeAcpSession([done] * 2, session_id="once")
    acp_factory.queue(session)
    return SendOnceClient(client, headers, db_session, chat, session)


async def test_repeated_chat_send_returns_the_turn_it_already_started(
    once: SendOnceClient, published: PublishedEvents, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def checkpoint(*_args: Any) -> Checkpoint:
        return Checkpoint(base_head="abc", head_ref="refs/heads/main", pre_run_diff="")

    monkeypatch.setattr(GitService, "create_checkpoint", checkpoint)
    first = await once.send()
    assert first.status_code == 200
    await once.finish_turn()
    repeat = await once.send()
    await once.finish_turn()

    assert await once.prompts() == ["Send once"]
    assert len(once.session.prompt_calls) == 1
    assert len(once.saved_files()) == 1
    assert repeat.status_code == 200, repeat.text
    assert repeat.json() == {**first.json(), "last_seq": 0, "already_started": True}
    assert first.json()["already_started"] is False
    assert first.json()["checkpoint_id"] is not None
    assert [json.loads(raw)["kind"] for raw in published.raw] == ["stream_started"]


async def test_repeat_waits_for_a_start_still_in_progress(
    once: SendOnceClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    starting, release = asyncio.Event(), asyncio.Event()

    async def held_checkpoint(*_args: Any) -> None:
        starting.set()
        await release.wait()

    monkeypatch.setattr(TurnScaffold, "create_checkpoint", held_checkpoint)
    first = asyncio.create_task(once.send())
    await asyncio.wait_for(starting.wait(), timeout=5)
    repeat = asyncio.create_task(once.send())
    await asyncio.sleep(RACE_WINDOW_SECONDS)
    is_waiting = not repeat.done()
    release.set()
    responses = await asyncio.gather(first, repeat)
    await once.finish_turn()

    assert is_waiting
    assert [response.status_code for response in responses] == [200, 200]
    assert [response.json()["already_started"] for response in responses] == [
        False,
        True,
    ]
    assert await once.prompts() == ["Send once"]
    assert len(once.session.prompt_calls) == 1


async def test_one_id_sent_to_two_chats_at_once_starts_in_only_one(
    once: SendOnceClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    other = Chat(
        title="Other",
        user_id=once.chat.user_id,
        workspace_id=once.chat.workspace_id,
        last_model_id=TEST_MODEL_ID,
    )
    once.db_session.add(other)
    await once.db_session.commit()
    chat_id, other_id = once.chat.id, other.id
    starting, release = asyncio.Event(), asyncio.Event()
    create_message = MessageService.create_message

    async def held_insert(self: MessageService, *args: Any, **kwargs: Any) -> Message:
        if args[0] == chat_id and not release.is_set():
            starting.set()
            await release.wait()
        return await create_message(self, *args, **kwargs)

    monkeypatch.setattr(MessageService, "create_message", held_insert)
    first = asyncio.create_task(once.send())
    await asyncio.wait_for(starting.wait(), timeout=5)
    second = asyncio.create_task(once.send(chat_id=other_id))
    await asyncio.wait({second}, timeout=RACE_WINDOW_SECONDS)
    release.set()
    started, refused = await asyncio.gather(first, second)
    await once.finish_turn()

    assert (started.status_code, refused.status_code) == (200, 409)
    assert refused.json()["error_code"] == "MESSAGE_ID_IN_USE"
    assert {(row.id, row.chat_id, row.deleted_at) for row in await once.rows()} == {
        (once.message_id, chat_id, None),
        (assistant_id_for(once.message_id), chat_id, None),
    }


async def test_resend_after_a_failed_start_runs_the_prompt(
    once: SendOnceClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def failing_checkpoint(*_args: Any) -> None:
        raise ChatException("checkpoint provisioning failed")

    with monkeypatch.context() as patch:
        patch.setattr(TurnScaffold, "create_checkpoint", failing_checkpoint)
        failed = await once.send()
        failed_id, once.message_id = once.message_id, uuid4()
        assert (await once.send()).status_code == 400
        other_id, once.message_id = once.message_id, failed_id
    retry = await once.send()
    await once.finish_turn()

    assert (failed.status_code, retry.status_code) == (400, 200), retry.text
    assert retry.json()["already_started"] is False
    assert len(once.session.prompt_calls) == 1
    assert {row.id: row.deleted_at is None for row in await once.rows()} == {
        failed_id: True,
        assistant_id_for(failed_id): True,
        other_id: False,
        assistant_id_for(other_id): False,
    }


@pytest.mark.parametrize(
    "taken_by",
    [
        "other-chat",
        "other-chat-failed-start",
        "legacy-pair",
        "deleted-prompt",
        "deleted-reply",
        "reply-only",
    ],
)
async def test_an_id_with_an_unexplained_row_answers_a_distinct_409(
    taken_by: str, once: SendOnceClient
) -> None:
    db = once.db_session
    chat_id = once.chat.id
    if taken_by.startswith("other-chat"):
        other = Chat(
            title="Other",
            user_id=once.chat.user_id,
            workspace_id=once.chat.workspace_id,
        )
        db.add(other)
        await db.flush()
        chat_id = other.id
    reply_id = (
        uuid4() if taken_by == "legacy-pair" else assistant_id_for(once.message_id)
    )
    for row_id, role, deleted_as in (
        (once.message_id, MessageRole.USER, "deleted-prompt"),
        (reply_id, MessageRole.ASSISTANT, "deleted-reply"),
    )[taken_by == "reply-only" :]:
        db.add(
            Message(
                id=row_id,
                chat_id=chat_id,
                role=role,
                content_text="Before",
                content_render={"events": []},
                stream_status=MessageStreamStatus.COMPLETED,
                deleted_at=datetime.now(timezone.utc)
                if taken_by in (deleted_as, "other-chat-failed-start")
                else None,
            )
        )
    await db.commit()
    before = await once.rows()

    response = await once.send()

    assert response.status_code == 409
    assert response.json()["error_code"] == "MESSAGE_ID_IN_USE"
    assert response.json()["details"] == {}
    assert await once.rows() == before
    assert once.saved_files() == []


@pytest.mark.parametrize("is_started", [True, False])
async def test_a_known_message_id_reveals_nothing_of_another_users_chat(
    is_started: bool,
    once: SendOnceClient,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def failing_checkpoint(*_args: Any) -> None:
        raise ChatException("checkpoint provisioning failed")

    with monkeypatch.context() as patch:
        if not is_started:
            patch.setattr(TurnScaffold, "create_checkpoint", failing_checkpoint)
        first = await once.send()
    assert first.status_code == (200 if is_started else 400)
    await once.finish_turn()
    before = await once.rows()
    assert [row.deleted_at is None for row in before] == [is_started] * 2
    headers, _, _ = await create_authenticated_workspace(
        once.db_session,
        create_user,
        login,
        email="other@example.com",
        username="other",
    )

    probe = await once.send(headers)

    assert probe.status_code == 404
    assert str(assistant_id_for(once.message_id)) not in probe.text
    assert await once.rows() == before
