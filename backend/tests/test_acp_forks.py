import asyncio
import subprocess
from contextlib import AsyncExitStack
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock
from uuid import UUID

import httpx
import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.catalog import MODELS
from app.db.session import SessionLocal
from app.models.db_models.channel import Channel
from app.models.db_models.chat import Chat, Message
from app.models.db_models.enums import MessageRole, MessageStreamStatus
from app.models.db_models.workspace import Workspace
from app.models.types import AgentKind
from app.services.chat_events import ChatEventPublisher
from app.services.agent import AgentService
from app.services.fork import ForkService
from app.services.git import GitService
from app.services.handoff import HandoffService
from app.services.sandbox import SandboxService
from app.services.sandbox_providers.base import SandboxProvider
from app.services.sandbox_providers.host_provider import LocalHostProvider
from app.services.streaming.runtime import ChatStreamRuntime
from tests.conftest import (
    FakeAgentHandle,
    LoginClient,
    UserFactory,
)
from tests.helpers import (
    fork_chat,
    run_chat_turn,
    create_authenticated_workspace,
    create_chat,
    create_chat_row,
    send_message,
    wait_for_message,
)

pytestmark = pytest.mark.anyio

TURN_EPOCH = datetime(2026, 1, 1, tzinfo=timezone.utc)
REMOVED_CLAUDE_MODEL = "claude-fable-5-1"


def init_git_repo(tmp_path: Path) -> Path:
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
    return repo


async def add_turn_message(
    db_session: AsyncSession,
    chat_id: UUID,
    minute: int,
    *,
    model_id: str | None = None,
    agent_kind: str | None = None,
    session_id: str | None = None,
    text: str = "",
) -> Message:
    role = MessageRole.ASSISTANT if model_id else MessageRole.USER
    event_type = "assistant_text" if model_id else "user_text"
    message = Message(
        chat_id=chat_id,
        role=role,
        model_id=model_id,
        agent_kind=agent_kind,
        session_id=session_id,
        content_text=text,
        content_render={"events": [{"type": event_type, "text": text}]},
        stream_status=MessageStreamStatus.COMPLETED,
        created_at=TURN_EPOCH + timedelta(minutes=minute),
    )
    db_session.add(message)
    await db_session.commit()
    return message


async def chat_with_turns(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    assistant_turns: list[tuple[str, str | None, str | None, str]],
) -> tuple[UUID, Message]:
    _headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    minute = 0
    for model_id, agent_kind, session_id, text in assistant_turns:
        await add_turn_message(db_session, chat.id, minute, text="prompt")
        await add_turn_message(
            db_session,
            chat.id,
            minute + 1,
            model_id=model_id,
            agent_kind=agent_kind,
            session_id=session_id,
            text=text,
        )
        minute += 2
    await add_turn_message(db_session, chat.id, minute, text="current prompt")
    current = await add_turn_message(
        db_session, chat.id, minute + 1, model_id="sonnet", agent_kind="claude"
    )
    return chat.id, current


async def settle_worktree_removals() -> None:
    # Removal runs fire-and-forget behind the request that decided it.
    pending = [
        t
        for t in asyncio.all_tasks()
        if t.get_coro().__qualname__.endswith("remove_worktree")
    ]
    if pending:
        await asyncio.wait(pending, timeout=5.0)


async def test_fork_chat_refuses_what_it_cannot_fork(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    create_user: UserFactory,
    login: LoginClient,
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    unsettled = await fork_chat(client, headers, chat["id"])
    assert unsettled.status_code == 409, unsettled.text

    await run_chat_turn(client, headers, chat["id"], "first")
    other_headers, _, _ = await create_authenticated_workspace(
        db_session, create_user, login, email="other@example.com", username="other"
    )
    assert (await fork_chat(client, other_headers, chat["id"])).status_code == 404

    sub_thread = await client.post(
        "/api/v1/chat/chats",
        json={
            "title": "Sub",
            "model_id": "sonnet",
            "workspace_id": str(workspace.id),
            "parent_chat_id": chat["id"],
        },
        headers=headers,
    )
    nested = await fork_chat(
        client, headers, sub_thread.json()["id"], as_sub_thread=True
    )
    assert nested.status_code == 400, nested.text

    unsupported = await create_chat(
        client, headers, workspace, model_id="copilot:claude-haiku-4.5"
    )
    refused = await fork_chat(client, headers, unsupported["id"])
    assert refused.status_code == 400, refused.text
    assert "can't fork" in refused.json()["detail"]

    forked = await fork_chat(client, headers, chat["id"])
    assert forked.status_code in (201, 404), forked.text
    fork = forked.json()
    assert fork["forked_from_chat_id"] == chat["id"]
    assert fork["forked_from_title"] != chat["title"]
    assert fork["title"] == f"Fork: {fork['forked_from_title']}"
    assert (fork["last_model_id"], fork["parent_chat_id"]) == ("sonnet", None)
    assert not {"fork_source_session_id", "forked_session_id"} & fork.keys()

    channel = Channel(user_id=chat["user_id"], workspace_id=workspace.id, name="team")
    db_session.add(channel)
    await db_session.flush()
    await db_session.execute(
        update(Chat).where(Chat.id == UUID(chat["id"])).values(channel_id=channel.id)
    )
    await db_session.commit()
    assert (await fork_chat(client, headers, chat["id"])).status_code == 404


async def test_fork_first_turn_continues_a_copy_of_the_source_session(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    source = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, source["id"], "source turn")
    source_session_id = fake_agent.main_turn_prompts()[-1]["session_id"]

    fork = (await fork_chat(client, headers, source["id"])).json()
    [forked] = fake_agent.events_of("fork_session")
    assert forked["session_id"] == source_session_id

    deleted = await client.delete(f"/api/v1/chat/chats/{source['id']}", headers=headers)
    assert deleted.status_code == 204, deleted.text

    message = await run_chat_turn(client, headers, fork["id"], "fork turn")
    assert message["stream_status"] == "completed"
    fork_session_id = fake_agent.main_turn_prompts()[-1]["session_id"]
    assert fork_session_id.startswith("fake-acp-fork-")
    assert [e["session_id"] for e in fake_agent.events_of("load_session")] == [
        fork_session_id
    ]
    assert len(fake_agent.events_of("fork_session")) == 1
    detail = await client.get(f"/api/v1/chat/chats/{fork['id']}", headers=headers)
    assert detail.json()["title"] == fork["title"]


async def test_side_question_fork_gets_a_generated_title_and_plain_fork_does_not(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    source = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, source["id"], "source turn")
    side = (
        await fork_chat(
            client, headers, source["id"], as_sub_thread=True, title="thanks"
        )
    ).json()
    plain = (await fork_chat(client, headers, source["id"])).json()

    titles = []
    for fork in (side, plain):
        await run_chat_turn(client, headers, fork["id"], "fork turn")
        detail = await client.get(f"/api/v1/chat/chats/{fork['id']}", headers=headers)
        titles.append(detail.json()["title"])

    assert titles == ["Hello from the fake agent.", plain["title"]]


async def test_fork_session_failure_fails_the_turn_and_retry_converges(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    source = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, source["id"], "source turn")

    monkeypatch.setenv("FAKE_ACP_SCENARIO", "fork_session_error")
    forked = await fork_chat(client, headers, source["id"])
    assert forked.status_code in (201, 404), forked.text
    fork = forked.json()

    failed = await run_chat_turn(client, headers, fork["id"], "fork turn")
    assert failed["stream_status"] == "failed"
    assert "Couldn't copy the source chat's session" in failed["content_text"]
    assert len(fake_agent.main_turn_prompts()) == 1

    monkeypatch.setenv("FAKE_ACP_SCENARIO", "normal")
    retried = await run_chat_turn(client, headers, fork["id"], "fork turn again")
    assert retried["stream_status"] == "completed"
    fork_session_id = fake_agent.main_turn_prompts()[-1]["session_id"]
    assert fork_session_id.startswith("fake-acp-fork-")

    await run_chat_turn(client, headers, fork["id"], "fork turn three")
    assert fake_agent.main_turn_prompts()[-1]["session_id"] == fork_session_id
    assert len(fake_agent.events_of("fork_session")) == 3


async def test_fork_first_turn_ahead_of_the_creation_copy_forks_once(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    source = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, source["id"], "source turn")
    publish = ChatEventPublisher.publish
    message_ids: list[str] = []

    async def send_first_turn_on_announce(
        user_id: UUID, payload: dict[str, Any]
    ) -> None:
        await publish(user_id, payload)
        if payload["kind"] != "chat_created":
            return
        fork_id = payload["chat"]["id"]
        response = await send_message(
            client, headers, chat_id=fork_id, model_id="sonnet", prompt="fork turn"
        )
        message_ids.append(response.json()["message_id"])
        async with asyncio.timeout(5):
            while UUID(fork_id) not in ForkService._inflight:
                await asyncio.sleep(0.01)

    monkeypatch.setattr(
        ChatEventPublisher, "publish", staticmethod(send_first_turn_on_announce)
    )
    fork = (await fork_chat(client, headers, source["id"])).json()
    [message_id] = message_ids
    message = await wait_for_message(
        client, headers, chat_id=fork["id"], message_id=message_id
    )

    assert message["stream_status"] == "completed"
    assert len(fake_agent.events_of("fork_session")) == 1
    stored = await db_session.scalar(
        select(Chat.forked_session_id).where(Chat.id == UUID(fork["id"]))
    )
    assert fake_agent.main_turn_prompts()[-1]["session_id"] == stored


async def test_fork_first_turn_on_another_agent_kind_fails_without_a_prompt(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    source = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, source["id"], "source turn")
    fork = (await fork_chat(client, headers, source["id"])).json()

    failed = await run_chat_turn(
        client, headers, fork["id"], "fork turn", model_id="copilot:claude-haiku-4.5"
    )

    assert failed["stream_status"] == "failed"
    assert "Send its first message with a Claude model" in failed["content_text"]
    assert len(fake_agent.main_turn_prompts()) == 1


async def test_fork_of_a_removed_agent_kind_fails_without_a_prompt(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    source = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, source["id"], "source turn")
    fork = (await fork_chat(client, headers, source["id"])).json()
    await db_session.execute(
        update(Chat).where(Chat.id == UUID(fork["id"])).values(fork_agent_kind="cursor")
    )
    await db_session.commit()

    failed = await run_chat_turn(client, headers, fork["id"], "fork turn")

    assert failed["stream_status"] == "failed"
    assert "Cursor is no longer available" in failed["content_text"]
    assert len(fake_agent.main_turn_prompts()) == 1


async def test_handoff_anchor_survives_removing_its_model(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat_id, current = await chat_with_turns(
        db_session,
        create_user,
        login,
        [
            (REMOVED_CLAUDE_MODEL, "claude", "claude-session", "claude reply"),
            ("gpt-5.4", "codex", "codex-session", "codex reply"),
        ],
    )
    monkeypatch.delitem(MODELS, REMOVED_CLAUDE_MODEL)

    anchor = await HandoffService.latest_settled_turn(
        db_session, chat_id, AgentKind.CLAUDE
    )
    handoff = await HandoffService(SessionLocal).build(
        chat_id=chat_id, model_id="sonnet", assistant_message_id=current.id
    )

    assert anchor is not None
    assert anchor.model_id == REMOVED_CLAUDE_MODEL
    assert handoff.resume_session_id == "claude-session"


async def test_handoff_classifies_removed_model_turns_by_persisted_kind(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat_id, current = await chat_with_turns(
        db_session,
        create_user,
        login,
        [
            ("sonnet", "claude", "claude-session", "anchor reply"),
            (REMOVED_CLAUDE_MODEL, "claude", None, "removed claude reply"),
            ("gpt-5.4", "codex", "codex-session", "codex reply"),
        ],
    )
    monkeypatch.delitem(MODELS, REMOVED_CLAUDE_MODEL)

    handoff = await HandoffService(SessionLocal).build(
        chat_id=chat_id, model_id="sonnet", assistant_message_id=current.id
    )

    assert handoff.resume_session_id == "claude-session"
    assert handoff.transcript is not None
    assert "codex reply" in handoff.transcript
    assert "removed claude reply" not in handoff.transcript


async def test_handoff_resolves_messages_without_agent_kind_through_the_catalog(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    chat_id, current = await chat_with_turns(
        db_session,
        create_user,
        login,
        [
            ("sonnet", None, "claude-session", "anchor reply"),
            ("sonnet", None, None, "unsettled claude reply"),
            ("gpt-5.4", None, "codex-session", "codex reply"),
        ],
    )

    handoff = await HandoffService(SessionLocal).build(
        chat_id=chat_id, model_id="sonnet", assistant_message_id=current.id
    )

    assert handoff.resume_session_id == "claude-session"
    assert handoff.transcript is not None
    assert "codex reply" in handoff.transcript
    assert "unsettled claude reply" not in handoff.transcript


async def test_fork_never_outlives_the_worktree_of_a_source_deleted_meanwhile(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    repo = init_git_repo(tmp_path)
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    workspace.workspace_path = str(repo)
    source = await create_chat_row(db_session, user, workspace, title="Source")
    source.last_model_id = "sonnet"
    source.worktree_cwd = await GitService(
        SandboxService(LocalHostProvider(str(repo)))
    ).create_worktree(str(workspace.sandbox_id), str(source.id))
    db_session.add(
        Message(
            chat_id=source.id,
            role=MessageRole.ASSISTANT,
            content_text="done",
            model_id="sonnet",
            session_id="source-session",
            stream_status=MessageStreamStatus.COMPLETED,
        )
    )
    await db_session.commit()
    latest_settled_turn = HandoffService.latest_settled_turn
    deletions: list[asyncio.Task[httpx.Response]] = []

    async def delete_source_before_the_insert(*args: Any) -> Message | None:
        anchor = await latest_settled_turn(*args)
        deletions.append(
            asyncio.create_task(
                client.delete(f"/api/v1/chat/chats/{source.id}", headers=headers)
            )
        )
        # Long enough for an unserialised delete to finish; a serialised one
        # is still waiting for the fork's transaction.
        await asyncio.wait(deletions, timeout=0.5)
        return anchor

    monkeypatch.setattr(
        HandoffService, "latest_settled_turn", delete_source_before_the_insert
    )
    forked = await fork_chat(client, headers, str(source.id))
    assert (await deletions[0]).status_code == 204
    await settle_worktree_removals()

    assert forked.status_code in (201, 404), forked.text
    if forked.status_code == 201:
        assert forked.json()["worktree_cwd"] == source.worktree_cwd
        assert (repo / source.worktree_cwd).is_dir()


@pytest.mark.parametrize("source_deleted", [True, False])
async def test_fork_leaving_an_inherited_worktree_removes_it_once_unreferenced(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    source_deleted: bool,
) -> None:
    repo = init_git_repo(tmp_path)
    provider = LocalHostProvider(str(repo))
    monkeypatch.setattr(
        SandboxProvider, "create_provider", lambda *_args, **_kwargs: provider
    )
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    source = await create_chat_row(db_session, user, workspace, title="Source")
    fork = await create_chat_row(db_session, user, workspace, title="Fork")
    inherited_cwd = await GitService(SandboxService(provider)).create_worktree(
        str(workspace.sandbox_id), str(source.id)
    )
    source.worktree_cwd = fork.worktree_cwd = inherited_cwd
    fork.forked_from_chat_id = source.id
    await db_session.commit()
    if source_deleted:
        response = await client.delete(
            f"/api/v1/chat/chats/{source.id}", headers=headers
        )
        assert response.status_code == 204, response.text
    fork = (
        await db_session.execute(
            select(Chat).options(selectinload(Chat.workspace)).where(Chat.id == fork.id)
        )
    ).scalar_one()

    own_cwd = await AgentService().resolve_cwd(fork, worktree=True)
    await settle_worktree_removals()

    assert own_cwd == GitService.chat_worktree_path(str(fork.id))
    assert (repo / own_cwd).is_dir()
    assert (repo / inherited_cwd).exists() is not source_deleted
    branches = subprocess.run(
        ["git", "branch", "--list", "worktree-*"],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split()
    assert (f"worktree-{str(source.id)[:8]}" in branches) is not source_deleted


@pytest.mark.parametrize("first_deleted", ["owner", "borrower"])
async def test_shared_worktree_is_removed_with_its_last_chat(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    first_deleted: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    owner = await create_chat_row(db_session, user, workspace, title="Owner")
    borrower = await create_chat_row(db_session, user, workspace, title="Fork")
    worktree_cwd = GitService.chat_worktree_path(str(owner.id))
    owner.worktree_cwd = borrower.worktree_cwd = worktree_cwd
    borrower.forked_from_chat_id = owner.id
    await db_session.commit()
    removed = AsyncMock()
    monkeypatch.setattr(GitService, "remove_worktree", removed)
    first, last = (owner, borrower) if first_deleted == "owner" else (borrower, owner)

    for chat, expected_calls in ((first, 0), (last, 1)):
        response = await client.delete(f"/api/v1/chat/chats/{chat.id}", headers=headers)
        assert response.status_code == 204, response.text
        await asyncio.sleep(0)
        assert removed.await_count == expected_calls
    removed.assert_awaited_once_with(workspace.sandbox_id, worktree_cwd)


async def test_promote_keeps_the_side_question_worktree_until_its_last_chat(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    other_headers, _, _ = await create_authenticated_workspace(
        db_session, create_user, login, email="other@example.com", username="other"
    )
    parent = await create_chat_row(db_session, user, workspace, title="Parent")
    side = await create_chat_row(db_session, user, workspace, title="Side")
    worktree_cwd = GitService.chat_worktree_path(str(parent.id))
    parent.worktree_cwd = side.worktree_cwd = worktree_cwd
    side.parent_chat_id = side.forked_from_chat_id = parent.id
    side.forked_from_title = parent.title
    turn = Message(
        chat_id=side.id,
        role=MessageRole.ASSISTANT,
        content_text="",
        model_id="sonnet",
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    db_session.add(turn)
    await db_session.commit()
    removed = AsyncMock()
    monkeypatch.setattr(GitService, "remove_worktree", removed)

    async def promote(chat: Chat, as_headers: dict[str, str]) -> httpx.Response:
        return await client.post(
            f"/api/v1/chat/chats/{chat.id}/promote", headers=as_headers
        )

    assert (await promote(side, other_headers)).status_code == 404
    assert (await promote(parent, headers)).status_code == 400
    assert (await promote(side, headers)).status_code == 409
    turn.stream_status = MessageStreamStatus.COMPLETED
    await db_session.commit()
    promoted = await promote(side, headers)

    assert promoted.status_code == 200, promoted.text
    body = promoted.json()
    assert body["parent_chat_id"] is None
    assert (
        body["workspace_id"],
        body["worktree_cwd"],
        body["forked_from_chat_id"],
        body["forked_from_title"],
    ) == (str(workspace.id), worktree_cwd, str(parent.id), "Parent")
    for chat, expected_calls in ((parent, 0), (side, 1)):
        response = await client.delete(f"/api/v1/chat/chats/{chat.id}", headers=headers)
        assert response.status_code == 204, response.text
        await asyncio.sleep(0)
        assert removed.await_count == expected_calls
    removed.assert_awaited_once_with(workspace.sandbox_id, worktree_cwd)


async def test_promote_is_refused_while_a_turn_is_starting(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    parent = await create_chat_row(db_session, user, workspace, title="Parent")
    side = await create_chat_row(db_session, user, workspace, title="Side")
    side.parent_chat_id = side.forked_from_chat_id = parent.id
    await db_session.commit()
    url = f"/api/v1/chat/chats/{side.id}/promote"

    async with ChatStreamRuntime.chat_start_slot(str(side.id)) as reserved:
        refused = await client.post(url, headers=headers)
    promoted = await client.post(url, headers=headers)

    assert reserved
    assert refused.status_code == 409, refused.text
    assert promoted.status_code == 200, promoted.text


async def test_discard_deletes_an_empty_sub_thread_fork(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    parent = await create_chat_row(db_session, user, workspace, title="Parent")
    side = await create_chat_row(db_session, user, workspace, title="Side")
    side.parent_chat_id = side.forked_from_chat_id = parent.id
    await db_session.commit()

    discarded = await client.post(
        f"/api/v1/chat/chats/{side.id}/discard-unused", headers=headers
    )
    detail = await client.get(f"/api/v1/chat/chats/{side.id}", headers=headers)

    assert discarded.status_code == 204, discarded.text
    assert detail.status_code == 404


@pytest.mark.parametrize(
    "case", ["message", "turn_starting", "plain_sub_thread", "plain_fork"]
)
async def test_discard_refuses_a_chat_that_is_not_an_unused_sub_thread_fork(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    case: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    parent = await create_chat_row(db_session, user, workspace, title="Parent")
    side = await create_chat_row(db_session, user, workspace, title="Side")
    if case != "plain_fork":
        side.parent_chat_id = parent.id
    if case != "plain_sub_thread":
        side.forked_from_chat_id = parent.id
    if case == "message":
        db_session.add(
            Message(
                chat_id=side.id,
                role=MessageRole.USER,
                content_text="question",
                stream_status=MessageStreamStatus.COMPLETED,
            )
        )
    await db_session.commit()
    url = f"/api/v1/chat/chats/{side.id}/discard-unused"

    async with AsyncExitStack() as turn:
        if case == "turn_starting":
            await turn.enter_async_context(
                ChatStreamRuntime.chat_start_slot(str(side.id))
            )
        refused = await client.post(url, headers=headers)
    detail = await client.get(f"/api/v1/chat/chats/{side.id}", headers=headers)

    assert refused.status_code == 409, refused.text
    assert detail.status_code == 200


async def test_turn_start_during_a_discard_is_refused_as_not_found(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    side = await create_chat_row(db_session, user, workspace, title="Side")

    with ChatStreamRuntime.discard_record(str(side.id)) as recorded:
        started = await send_message(
            client, headers, chat_id=str(side.id), model_id="sonnet", prompt="hi"
        )

    assert recorded
    assert started.status_code == 404, started.text


async def test_refused_discard_leaves_turn_start_state_untouched(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    parent = await create_chat_row(db_session, user, workspace, title="Parent")
    side = await create_chat_row(db_session, user, workspace, title="Side")
    side.parent_chat_id = side.forked_from_chat_id = parent.id
    db_session.add(
        Message(
            chat_id=side.id,
            role=MessageRole.USER,
            content_text="question",
            stream_status=MessageStreamStatus.COMPLETED,
        )
    )
    await db_session.commit()
    touched: list[str] = []

    class RecordingDict(dict[str, asyncio.Event]):
        def __setitem__(self, key: str, value: asyncio.Event) -> None:
            touched.append(key)
            super().__setitem__(key, value)

    class RecordingSet(set[str]):
        def add(self, item: str) -> None:
            touched.append(item)
            super().add(item)

    monkeypatch.setattr(ChatStreamRuntime, "_starting_chat_ids", RecordingDict())
    monkeypatch.setattr(ChatStreamRuntime, "_discarding_chat_ids", RecordingSet())

    refused = await client.post(
        f"/api/v1/chat/chats/{side.id}/discard-unused", headers=headers
    )

    assert refused.status_code == 409, refused.text
    assert touched == []
