import asyncio
import base64
import json
import os
import signal
import sys
import time
from collections.abc import AsyncIterator, Callable, Coroutine
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from pathlib import Path, PurePosixPath
from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import httpx
import jwt
import pytest
from acp.schema import HttpMcpServer
from fastapi import FastAPI
from mcp.shared.memory import create_connected_server_and_client_session
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import ASGIApp, Message as ASGIMessage, Receive, Scope, Send

import app.main as main_module
from app.api.endpoints import chat as chat_endpoint
from app.constants import ATTACHABLE_FILES
from app.core.config import Settings, get_settings
from app.core.security import authenticate_websocket_user, create_mcp_access_token
from app.models.db_models.automation import Automation
from app.models.db_models.channel import ChannelDelivery, ChannelMessage
from app.models.db_models.chat import Chat, Message, MessageAttachment
from app.models.db_models.enums import MessageRole, MessageStreamStatus
from app.models.db_models.user import User
from app.models.db_models.workspace import Workspace
from app.models.schemas.chat import ChatRequest
from app.models.types import AgentKind, MessageAttachmentDict
from app.prompts.system_prompt import (
    CHANNEL_FILE_ATTACHMENT_INSTRUCTIONS,
    FILE_ATTACHMENT_INSTRUCTIONS,
)
from app.services.channels import engine as channel_engine_module
from app.services.acp.adapters import UNATTENDED_PERMISSION_MODE
from app.services.session_registry import session_registry
from app.services.acp.session import AcpSession, AcpSessionConfig
from app.services.agent import AgentService
from app.services.chat import ChatService
from app.services.sandbox_providers import SandboxProviderType
from app.services.sandbox_providers.docker_provider import (
    DOCKER_STREAM_OUTSIDE_SCRIPT,
    LocalDockerProvider,
)
from app.services.session_registry import SessionRegistry
from app.services.streaming.types import ChannelMemberTurn
from app.services import storage as storage_module
from app.services import video_upload as video_upload_module
from app.services.exceptions import SandboxException, StorageException
from app.services.video_upload import VideoUploadService
from agentrove_mcp.core import _SandboxClient, mcp
from client import VIDEO_EXTENSIONS, AgentroveClient, AgentroveError
from tests.conftest import (
    FakeAgentHandle,
    FakeBrowserWorker,
)
from tests.fake_acp_agent import (
    MARKER_ELICITATION,
    TINY_PNG_BASE64,
)
from tests.helpers import (
    PublishedEvents,
    wait_for_channel_activity,
    create_chat,
    create_chat_row,
    send_message,
    wait_for_message,
    wait_for_message_event,
)

pytestmark = pytest.mark.anyio

STORAGE = Path(get_settings().STORAGE_PATH)
MEBIBYTE = 1024 * 1024
VIDEO = bytes(range(256)) * (6 * MEBIBYTE // 256)
STALLED_READER = """\
import sys, time
print(5, flush=True)
sys.stdin.read(1)
time.sleep(20)
"""


async def test_mcp_server_reaches_the_agent_and_session_is_reused_across_turns(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A fresh token per turn (real mints differ once a second has passed) must
    # not change the session fingerprint, or every turn respawns the agent.
    mints = iter(("token-one", "token-two", "token-three", "token-four"))
    monkeypatch.setattr(
        "app.services.agent.create_mcp_access_token",
        lambda user_id, hashed_password, device_ids, chat_id: next(mints),
    )
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    for prompt in ("first turn", "second turn"):
        response = await send_message(
            client,
            headers,
            chat_id=chat["id"],
            model_id="sonnet",
            prompt=prompt,
        )
        assert response.status_code == 200, response.text
        message = await wait_for_message(
            client,
            headers,
            chat_id=chat["id"],
            message_id=response.json()["message_id"],
        )
        assert message["stream_status"] == "completed"

    first, second = fake_agent.main_turn_prompts()
    assert second["pid"] == first["pid"]

    [chat_session] = [
        e for e in fake_agent.events_of("new_session") if e["pid"] == first["pid"]
    ]
    [mcp_server] = chat_session["mcp_servers"]
    assert mcp_server["name"] == "agentrove"
    assert mcp_server["command"] == sys.executable
    mcp_env = {v["name"]: v["value"] for v in mcp_server["env"]}
    assert mcp_env["AGENTROVE_ACCESS_TOKEN"].startswith("token-")
    assert mcp_env["AGENTROVE_CURRENT_CHAT_ID"] == chat["id"]
    assert "AGENTROVE_EMAIL" not in mcp_env
    assert "AGENTROVE_PASSWORD" not in mcp_env


def docker_mcp_server(
    user_id: str,
    hashed_password: str,
    *,
    workspace_id: str,
    chat_id: str | None,
    session_id: str,
) -> dict[str, Any]:
    [server] = AgentService._build_mcp_server_configs(
        user_id,
        hashed_password,
        frozenset(),
        SandboxProviderType.DOCKER,
        agentrove_mcp=True,
        workspace_id=workspace_id,
        current_chat_id=chat_id,
        session_id=session_id,
    )
    return server


def docker_session_config(
    user_id: str, hashed_password: str, session_id: str
) -> AcpSessionConfig:
    return AcpSessionConfig(
        sandbox_id="sandbox",
        sandbox_provider=SandboxProviderType.DOCKER,
        cwd="",
        user_id=user_id,
        device_ids=frozenset(),
        mcp_servers=[
            docker_mcp_server(
                user_id,
                hashed_password,
                workspace_id="workspace-1",
                chat_id="chat-1",
                session_id=session_id,
            )
        ],
        mcp_session_id=session_id,
    )


async def test_docker_sandbox_gets_http_mcp_without_respawning_per_turn() -> None:
    # Sandbox agents reach the backend's HTTP MCP endpoint with a token no REST
    # route accepts; the per-spawn bearer must not change the fingerprint, while
    # a password change still must.
    user_id = str(uuid4())

    first = docker_session_config(user_id, "hash-one", "session-1")
    second = docker_session_config(user_id, "hash-one", "session-2")
    [server] = first.mcp_servers
    assert server["type"] == "http"
    assert server["url"] == f"{get_settings().SANDBOX_API_URL}/api/v1/mcp"
    assert set(server["headers"]) == {"Authorization", "X-Agentrove-Credential-Epoch"}
    claims = jwt.decode(
        server["headers"]["Authorization"].removeprefix("Bearer "),
        options={"verify_signature": False},
    )
    assert claims["aud"] == ["agentrove:sandbox-mcp"]
    assert "mcp" not in claims
    assert (claims["sub"], claims["wid"], claims["cid"], claims["sid"]) == (
        user_id,
        "workspace-1",
        "chat-1",
        "session-1",
    )
    assert claims["did"] == [] and claims["pwd"] and claims["exp"]
    [http_server] = AcpSession._build_mcp_servers(first.mcp_servers)
    assert isinstance(http_server, HttpMcpServer)
    assert http_server.model_dump(by_alias=True)["type"] == "http"
    assert {h.name: h.value for h in http_server.headers} == server["headers"]

    assert second.mcp_servers != first.mcp_servers
    fingerprint = SessionRegistry._compute_fingerprint(first)
    assert SessionRegistry._compute_fingerprint(second) == fingerprint
    assert (
        SessionRegistry._compute_fingerprint(
            docker_session_config(user_id, "hash-two", "session-1")
        )
        != fingerprint
    )


def test_desktop_sandbox_api_url_targets_host_on_base_url_port(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("SANDBOX_API_URL", raising=False)
    monkeypatch.delenv("PORT", raising=False)

    desktop = Settings(DESKTOP_MODE=True, BASE_URL="http://127.0.0.1:51234")
    web = Settings(DESKTOP_MODE=False, BASE_URL="http://127.0.0.1:51234")
    monkeypatch.setenv("SANDBOX_API_URL", "http://custom:9000")
    explicit = Settings(DESKTOP_MODE=True, BASE_URL="http://127.0.0.1:51234")

    assert desktop.SANDBOX_API_URL == "http://host.docker.internal:51234"
    assert web.SANDBOX_API_URL == "http://api:8080"
    assert explicit.SANDBOX_API_URL == "http://custom:9000"


async def mcp_list_tools(
    client: httpx.AsyncClient, authorization: dict[str, str]
) -> httpx.Response:
    return await mcp_post(client, authorization, "tools/list", {})


async def mcp_call_tool(
    client: httpx.AsyncClient,
    authorization: dict[str, str],
    name: str,
    /,
    **arguments: Any,
) -> dict[str, Any]:
    response = await mcp_post(
        client, authorization, "tools/call", {"name": name, "arguments": arguments}
    )
    assert response.status_code == 200, response.text
    return dict(response.json()["result"])


async def mcp_post(
    client: httpx.AsyncClient,
    authorization: dict[str, str],
    method: str,
    params: dict[str, Any],
) -> httpx.Response:
    return await client.post(
        "/api/v1/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
        headers={
            "Host": "api:8080",
            "Accept": "application/json, text/event-stream",
            **authorization,
        },
    )


class SpawnLiveness:
    def __init__(self) -> None:
        self.create = AcpSession.create
        self.live_while_spawning: dict[str, bool] = {}

    async def __call__(self, config: AcpSessionConfig) -> AcpSession:
        if config.mcp_servers:
            self.live_while_spawning[config.mcp_session_id] = (
                session_registry.is_mcp_session_live(config.mcp_session_id)
            )
        return await self.create(config)


async def test_sandbox_token_only_opens_the_mcp_endpoint_while_its_session_lives(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    fake_agent: FakeAgentHandle,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    user = await db_session.get_one(User, workspace.user_id)
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    spawn = SpawnLiveness()
    monkeypatch.setattr(AcpSession, "create", spawn)
    response = await send_message(
        client, headers, chat_id=chat["id"], model_id="sonnet", prompt="spawn"
    )
    assert response.status_code == 200, response.text
    await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )
    live_session_id = session_registry._sessions[chat["id"]].mcp_session_id
    # Agents connect to their MCP servers while the session is being created.
    assert spawn.live_while_spawning == {live_session_id: True}
    other_workspace = Workspace(
        name="Other",
        user_id=user.id,
        sandbox_id="sandbox-other",
        sandbox_provider="docker",
        workspace_path=workspace.workspace_path,
        source_type="empty",
    )
    db_session.add(other_workspace)
    await db_session.commit()
    other_chat = await create_chat_row(db_session, user, other_workspace)

    def sandbox_authorization(
        chat_id: str | None = chat["id"], session_id: str = live_session_id
    ) -> dict[str, str]:
        server = docker_mcp_server(
            str(user.id),
            user.hashed_password,
            workspace_id=str(workspace.id),
            chat_id=chat_id,
            session_id=session_id,
        )
        return {"Authorization": server["headers"]["Authorization"]}

    authorization = sandbox_authorization()
    token = authorization["Authorization"].removeprefix("Bearer ")
    for path in ("/api/v1/workspaces", "/api/v1/settings/", "/api/v1/auth/me"):
        assert (await client.get(path, headers=authorization)).status_code == 401
    assert await authenticate_websocket_user(token) is None

    async with main_module.mcp_endpoint.run():
        # The bound workspace is still a host workspace: no sandbox boundary.
        assert (await mcp_list_tools(client, authorization)).status_code == 401
        workspace.sandbox_provider = "docker"
        await db_session.commit()

        accepted = await mcp_list_tools(client, authorization)
        assert accepted.status_code == 200, accepted.text
        tools = {tool["name"] for tool in accepted.json()["result"]["tools"]}
        assert {"get_current_chat", "list_workspaces", "attach_file"} <= tools
        assert (
            await mcp_list_tools(client, sandbox_authorization(chat_id=None))
        ).status_code == 200

        host_token = create_mcp_access_token(
            str(user.id), user.hashed_password, frozenset(), None
        )
        for rejected in (
            {},
            headers,
            {"Authorization": f"Bearer {host_token}"},
            sandbox_authorization(chat_id=str(other_chat.id)),
            sandbox_authorization(session_id="never-spawned"),
        ):
            assert (await mcp_list_tools(client, rejected)).status_code == 401

        # Soft deletes reject on their own: the session id stays registered.
        chatless = sandbox_authorization(chat_id=None)
        chat_row = await db_session.get_one(Chat, UUID(chat["id"]))
        chat_row.deleted_at = datetime.now(timezone.utc)
        await db_session.commit()
        assert (await mcp_list_tools(client, authorization)).status_code == 401
        assert (await mcp_list_tools(client, chatless)).status_code == 200
        workspace.deleted_at = datetime.now(timezone.utc)
        await db_session.commit()
        assert (await mcp_list_tools(client, chatless)).status_code == 401
        chat_row.deleted_at = workspace.deleted_at = None
        await db_session.commit()
        assert session_registry.is_mcp_session_live(live_session_id)
        assert (await mcp_list_tools(client, authorization)).status_code == 200

        await session_registry.close_idle_sessions(ttl_seconds=0)
        assert (await mcp_list_tools(client, authorization)).status_code == 401


async def test_channel_member_gets_its_chat_and_memory_only_with_agentrove_tools(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 0.1)
    spawned: list[AcpSessionConfig] = []
    create = AcpSession.create

    async def record_spawn(config: AcpSessionConfig) -> AcpSession:
        spawned.append(config)
        return await create(config)

    monkeypatch.setattr(AcpSession, "create", record_spawn)

    async def send_via_app(
        agent: _SandboxClient, method: str, path: str, **kwargs: Any
    ) -> httpx.Response:
        headers = {"Authorization": f"Bearer {agent._access_token}"}
        return await client.request(method, f"/api/v1{path}", headers=headers, **kwargs)

    monkeypatch.setattr(_SandboxClient, "_send", send_via_app)
    headers, workspace = auth_workspace
    pinned = await client.post(
        "/api/v1/memories",
        json={
            "title": "Pinned fact",
            "content": "pinned-memory-needle",
            "pinned": True,
            "workspace_id": str(workspace.id),
        },
        headers=headers,
    )
    assert pinned.status_code == 201, pinned.text
    channel = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [
                {
                    "model_id": "sonnet",
                    "permission_mode": mode,
                    "display_name": name,
                }
                for name, mode in (("alice", "bypassPermissions"), ("bob", "default"))
            ],
        },
        headers=headers,
    )
    assert channel.status_code == 201, channel.text
    channel_id = channel.json()["id"]
    member_chats = {m["display_name"]: m["chat_id"] for m in channel.json()["members"]}
    posted = await client.post(
        f"/api/v1/channels/{channel_id}/messages",
        data={"content": "hello"},
        headers=headers,
    )
    assert posted.status_code == 201, posted.text
    deadline = time.monotonic() + 10
    while len(fake_agent.main_turn_prompts()) < 2:
        assert time.monotonic() < deadline
        await asyncio.sleep(0.05)

    prompts = {
        "alice" if "You are alice" in p["text"] else "bob": p
        for p in fake_agent.main_turn_prompts()
    }
    sessions = {e["pid"]: e for e in fake_agent.events_of("new_session")}
    [alice_server] = sessions[prompts["alice"]["pid"]]["mcp_servers"]
    alice_env = {v["name"]: v["value"] for v in alice_server["env"]}
    assert alice_env["AGENTROVE_CURRENT_CHAT_ID"] == member_chats["alice"]
    assert sessions[prompts["bob"]["pid"]]["mcp_servers"] == []
    assert "pinned-memory-needle" in prompts["alice"]["text"]
    assert "<memory" not in prompts["bob"]["text"]
    [alice_config] = [c for c in spawned if c.mcp_servers]
    [bob_config] = [c for c in spawned if not c.mcp_servers]
    assert "<memory_instructions>" in (alice_config.system_prompt or "")
    assert "attached to your reply in the channel" in (alice_config.system_prompt or "")
    assert "memory" not in (bob_config.system_prompt or "")
    assert "attach_file" not in (bob_config.system_prompt or "")

    user = await db_session.get_one(User, workspace.user_id)
    workspace.sandbox_provider = "docker"
    await db_session.commit()
    server = docker_mcp_server(
        str(user.id),
        user.hashed_password,
        workspace_id=str(workspace.id),
        chat_id=member_chats["alice"],
        session_id=session_registry._sessions[member_chats["alice"]].mcp_session_id,
    )
    authorization = {"Authorization": server["headers"]["Authorization"]}
    async with main_module.mcp_endpoint.run():
        current = await mcp_call_tool(client, authorization, "get_current_chat")
        assert current["structuredContent"] == {"chat_id": member_chats["alice"]}
        remembered = await mcp_call_tool(
            client, authorization, "remember", title="Fact", content="member-needle"
        )
        assert not remembered.get("isError"), remembered
        found = await mcp_call_tool(
            client, authorization, "search_memory", query="member-needle"
        )
        assert [m["title"] for m in found["structuredContent"]["result"]] == ["Fact"]
        for name, arguments, reason in (
            ("notify_user", {"title": "Hi", "body": "Body"}, "-> 404"),
            ("stop_channel", {"channel_id": channel_id}, "Cannot stop a channel"),
            ("stop_chat", {"chat_id": member_chats["alice"]}, "Cannot stop the"),
            ("attach_file", {"path": "shot.png"}, "/attachments/sandbox -> 400"),
        ):
            refused = await mcp_call_tool(client, authorization, name, **arguments)
            assert refused["isError"], (name, refused)
            assert reason in refused["content"][0]["text"], (name, refused)
    workspace.sandbox_provider = "host"
    await db_session.commit()

    memories = await client.get(
        "/api/v1/memories",
        params={"workspace_id": str(workspace.id), "query": "member-needle"},
        headers=headers,
    )
    [memory] = memories.json()
    assert memory["workspace_id"] == str(workspace.id)
    assert memory["source_chat_id"] is None
    assert memory["source_model_id"] == "sonnet"
    assert (await client.get("/api/v1/inbox", headers=headers)).json()["items"] == []
    await client.post(f"/api/v1/channels/{channel_id}/stop", headers=headers)
    await client.delete(f"/api/v1/channels/{channel_id}", headers=headers)


async def test_respond_to_request_answers_only_the_callers_sub_threads(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def send_via_app(
        agent: _SandboxClient, method: str, path: str, **kwargs: Any
    ) -> httpx.Response:
        headers = {"Authorization": f"Bearer {agent._access_token}"}
        return await client.request(method, f"/api/v1{path}", headers=headers, **kwargs)

    monkeypatch.setattr(_SandboxClient, "_send", send_via_app)
    _headers, workspace = auth_workspace
    user = await db_session.get_one(User, workspace.user_id)
    workspace.sandbox_provider = "docker"
    await db_session.commit()
    parent = await create_chat_row(db_session, user, workspace)
    sibling = await create_chat_row(db_session, user, workspace)
    sub_thread = Chat(
        title="Sub-thread",
        user_id=user.id,
        workspace_id=workspace.id,
        parent_chat_id=parent.id,
    )
    db_session.add(sub_thread)
    await db_session.commit()
    monkeypatch.setitem(session_registry._mcp_sessions, "respond-scope", None)
    server = docker_mcp_server(
        str(user.id),
        user.hashed_password,
        workspace_id=str(workspace.id),
        chat_id=str(parent.id),
        session_id="respond-scope",
    )
    authorization = {"Authorization": server["headers"]["Authorization"]}
    async with main_module.mcp_endpoint.run():
        refused = await mcp_call_tool(
            client,
            authorization,
            "respond_to_request",
            chat_id=str(sibling.id),
            request_id="request-1",
            option_id="allow",
        )
        assert refused["isError"], refused
        assert (
            f"Chat {sibling.id} is not a sub-thread of this chat"
            in refused["content"][0]["text"]
        )
        allowed = await mcp_call_tool(
            client,
            authorization,
            "respond_to_request",
            chat_id=str(sub_thread.id),
            request_id="request-1",
            option_id="allow",
        )
        assert allowed["structuredContent"] == {
            "answered": False,
            "detail": "Permission request not found or expired",
        }
    workspace.sandbox_provider = "host"
    await db_session.commit()


async def test_mcp_reaches_member_chats_only_of_channels_linked_to_the_caller(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 0.1)
    headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    user = await db_session.get_one(User, workspace.user_id)
    caller = await create_chat_row(db_session, user, workspace)
    other = await create_chat_row(db_session, user, workspace)
    channels = {}
    for name, parent_chat_id in (
        ("linked", str(caller.id)),
        ("linked elsewhere", str(other.id)),
        ("unlinked", None),
    ):
        created = await client.post(
            "/api/v1/channels",
            json={
                "name": name,
                "workspace_id": str(workspace.id),
                "members": [{"model_id": "sonnet", "display_name": "alice"}],
                "parent_chat_id": parent_chat_id,
            },
            headers=headers,
        )
        assert created.status_code == 201, created.text
        channels[name] = created.json()
    linked_id = channels["linked"]["id"]
    for chat_id in (str(other.id), None):
        token = create_mcp_access_token(
            str(user.id), user.hashed_password, frozenset(), chat_id
        )
        refused_post = await client.post(
            f"/api/v1/channels/{linked_id}/messages",
            data={
                "content": "Wake a parent that is not mine",
                "report_to_parent": "true",
            },
            headers={"Authorization": f"Bearer {token}"},
        )
        assert refused_post.status_code == 403, refused_post.text
    posted = await client.post(
        f"/api/v1/channels/{linked_id}/messages",
        data={"content": f"{MARKER_ELICITATION} choose"},
        headers=headers,
    )
    assert posted.status_code == 201, posted.text
    activity = await wait_for_channel_activity(
        client, headers, linked_id, lambda activity: activity["elicitations"]
    )
    request_id = activity["elicitations"][0]["request"]["request_id"]
    member_chat_id = channels["linked"]["members"][0]["chat_id"]
    host_statuses = []
    for chat_id in (str(caller.id), str(other.id), None):
        token = create_mcp_access_token(
            str(user.id), user.hashed_password, frozenset(), chat_id
        )
        host = {"Authorization": f"Bearer {token}"}
        responses = [
            await client.get(f"/api/v1/chat/chats/{member_chat_id}{path}", headers=host)
            for path in ("/messages", "/status", "", "/context-usage")
        ]
        responses.append(
            await client.post(
                f"/api/v1/chat/chats/{member_chat_id}/elicitation/unknown/respond",
                json={"request_id": "unknown", "action": "decline", "content": None},
                headers=host,
            )
        )
        host_statuses.append(
            [
                (response.status_code, response.json().get("detail"))
                for response in responses
            ]
        )

    workspace.sandbox_provider = "docker"
    await db_session.commit()
    monkeypatch.setitem(session_registry._mcp_sessions, "member-scope", None)
    server = docker_mcp_server(
        str(user.id),
        user.hashed_password,
        workspace_id=str(workspace.id),
        chat_id=str(caller.id),
        session_id="member-scope",
    )
    authorization = {"Authorization": server["headers"]["Authorization"]}
    results = {}
    async with main_module.mcp_endpoint.run():
        for name, channel in channels.items():
            chat_id = channel["members"][0]["chat_id"]
            results[name] = [
                await mcp_call_tool(
                    client, authorization, "get_messages", chat_id=chat_id
                ),
                await mcp_call_tool(
                    client, authorization, "get_pending_requests", chat_id=chat_id
                ),
                await mcp_call_tool(
                    client,
                    authorization,
                    "respond_to_request",
                    chat_id=chat_id,
                    request_id=request_id,
                    action="accept",
                    content={"question_0": "Red"},
                ),
            ]
    workspace.sandbox_provider = "host"
    await db_session.commit()

    linked_host, other_host, chatless_host = host_statuses
    assert [status for status, _ in linked_host[:4]] == [200] * 4
    assert linked_host[4] == (404, "Elicitation request not found or expired")
    refused = [
        (403, "Chat not found or you don't have permission to access messages"),
        (404, "Chat not found or access denied"),
        (404, "Chat not found or you don't have permission to access it"),
        (404, "Chat not found or you don't have permission to access it"),
        (404, "Chat not found or access denied"),
    ]
    assert other_host == refused
    assert chatless_host == refused
    messages, pending, answered = results["linked"]
    assert messages["structuredContent"]["messages"], messages
    assert [
        question["request_id"] for question in pending["structuredContent"]["questions"]
    ] == [request_id]
    assert answered["structuredContent"] == {"answered": True}
    for name in ("linked elsewhere", "unlinked"):
        assert [bool(result.get("isError")) for result in results[name]] == [True] * 3
    await wait_for_channel_activity(
        client, headers, linked_id, lambda activity: not activity["member_ids"]
    )
    for channel in channels.values():
        await client.delete(f"/api/v1/channels/{channel['id']}", headers=headers)


def route_sandbox_client_to_app(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient
) -> None:
    async def send_via_app(
        agent: _SandboxClient, method: str, path: str, **kwargs: Any
    ) -> httpx.Response:
        headers = {"Authorization": f"Bearer {agent._access_token}"}
        return await client.request(method, f"/api/v1{path}", headers=headers, **kwargs)

    monkeypatch.setattr(_SandboxClient, "_send", send_via_app)


async def create_other_workspace(
    db_session: AsyncSession, workspace: Workspace
) -> Workspace:
    other = Workspace(
        name="Other Workspace",
        user_id=workspace.user_id,
        sandbox_id="sandbox-other",
        sandbox_provider="host",
        workspace_path=f"{workspace.workspace_path}-other",
        source_type="empty",
    )
    db_session.add(other)
    await db_session.commit()
    return other


async def add_target_chat(db_session: AsyncSession, workspace: Workspace) -> Chat:
    chat = Chat(
        title="Release thread",
        user_id=workspace.user_id,
        workspace_id=workspace.id,
        last_model_id="sonnet",
    )
    db_session.add(chat)
    await db_session.commit()
    return chat


async def docker_chat_authorization(
    db_session: AsyncSession,
    workspace: Workspace,
    monkeypatch: pytest.MonkeyPatch,
    chat_id: str | None = None,
) -> dict[str, str]:
    user = await db_session.get_one(User, workspace.user_id)
    workspace.sandbox_provider = "docker"
    await db_session.commit()
    if chat_id is None:
        chat_id = str((await create_chat_row(db_session, user, workspace)).id)
    monkeypatch.setitem(session_registry._mcp_sessions, "automation-scope", None)
    server = docker_mcp_server(
        str(user.id),
        user.hashed_password,
        workspace_id=str(workspace.id),
        chat_id=chat_id,
        session_id="automation-scope",
    )
    return {"Authorization": server["headers"]["Authorization"]}


async def test_create_automation_tool_sends_resolved_channel_members(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        created = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Digest",
            prompt="Review yesterday's changes",
            cron_expression="0 9 * * *",
            channel_members=[{"model_id": "sonnet", "display_name": "reviewer"}],
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert not created.get("isError"), created
    [automation] = (await db_session.scalars(select(Automation))).all()
    assert automation.channel_members == [
        {
            "model_id": "sonnet",
            "display_name": "reviewer",
            "permission_mode": "bypassPermissions",
            "persona": None,
            "thinking_mode": None,
        }
    ]


async def test_mcp_tools_send_the_unattended_mode_the_models_route_serves(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _headers, workspace = auth_workspace
    monkeypatch.setitem(UNATTENDED_PERMISSION_MODE, AgentKind.CLAUDE, "acceptEdits")
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        created = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Digest",
            prompt="Review yesterday's changes",
            cron_expression="0 9 * * *",
            model_id="sonnet",
            channel_members=[{"model_id": "sonnet", "display_name": "reviewer"}],
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert not created.get("isError"), created
    [automation] = (await db_session.scalars(select(Automation))).all()
    assert automation.permission_mode == "acceptEdits"
    assert [m["permission_mode"] for m in automation.channel_members or []] == [
        "acceptEdits"
    ]


async def test_create_automation_tool_with_run_at_and_chat_id(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    target = await add_target_chat(db_session, workspace)
    async with main_module.mcp_endpoint.run():
        created = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Reminder",
            prompt="Check the release",
            run_at="2099-01-02T03:04:00+00:00",
            chat_id=str(target.id),
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert not created.get("isError"), created
    summary = created["structuredContent"]["automation"]
    assert summary["cron_expression"] is None
    assert (summary["chat_id"], summary["target_title"]) == (
        str(target.id),
        "Release thread",
    )
    assert (summary["workspace_id"], summary["model_id"]) == (
        str(workspace.id),
        "sonnet",
    )
    assert datetime.fromisoformat(summary["next_run_at"]) == datetime(
        2099, 1, 2, 3, 4, tzinfo=timezone.utc
    )


async def test_update_automation_tool_reports_an_unknown_automation(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    target = await add_target_chat(db_session, workspace)
    async with main_module.mcp_endpoint.run():
        missing = await mcp_call_tool(
            client,
            authorization,
            "update_automation",
            automation_id=str(uuid4()),
            chat_id=str(target.id),
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert missing["isError"], missing
    assert "Automation not found" in missing["content"][0]["text"]


async def test_automation_tools_stay_in_the_agent_workspace(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _headers, workspace = auth_workspace
    other = await create_other_workspace(db_session, workspace)
    other_chat = await add_target_chat(db_session, other)
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    target = {"model_id": "sonnet", "chat_id": str(other_chat.id)}
    async with main_module.mcp_endpoint.run():
        outside = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Outside",
            prompt="Run there",
            cron_expression="0 9 * * *",
            workspace_id=str(other.id),
            **target,
        )
        across = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Across",
            prompt="Run there",
            cron_expression="0 9 * * *",
            workspace_id=str(workspace.id),
            **target,
        )
        created = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Home",
            prompt="Run here",
            cron_expression="0 9 * * *",
        )
        moved = await mcp_call_tool(
            client,
            authorization,
            "update_automation",
            automation_id=created["structuredContent"]["automation"]["id"],
            workspace_id=str(other.id),
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    limited = "limited to its own workspace"
    assert outside["isError"] and limited in outside["content"][0]["text"]
    assert across["isError"], across
    assert "Target chat not found" in across["content"][0]["text"]
    assert moved["isError"] and limited in moved["content"][0]["text"]
    [automation] = (await db_session.scalars(select(Automation))).all()
    assert automation.workspace_id == workspace.id


async def route_sandbox_client_to_app_as_host(
    monkeypatch: pytest.MonkeyPatch,
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    rivals: list[dict[str, str]],
    *,
    chat_id: str | None = None,
) -> None:
    headers, workspace = auth_workspace
    user = await db_session.get_one(User, workspace.user_id)
    host_token = create_mcp_access_token(
        str(user.id), user.hashed_password, frozenset(), chat_id
    )

    async def send_via_app(
        agent: _SandboxClient, method: str, path: str, **kwargs: Any
    ) -> httpx.Response:
        if (method, path) == ("PATCH", "/settings/") and rivals:
            current = await client.get("/api/v1/settings/", headers=headers)
            raced = await client.patch(
                "/api/v1/settings/",
                json={"personas": [*(current.json()["personas"] or []), rivals.pop(0)]},
                headers=headers,
            )
            assert raced.status_code == 200, raced.text
        return await client.request(
            method,
            f"/api/v1{path}",
            headers={"Authorization": f"Bearer {host_token}"},
            **kwargs,
        )

    monkeypatch.setattr(_SandboxClient, "_send", send_via_app)


async def browser_mcp_authorization(
    monkeypatch: pytest.MonkeyPatch,
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
) -> dict[str, str]:
    # The MCP handshake needs a Docker sandbox token, but the browser acts on a
    # host workspace: REST calls carry a host token bound to that workspace's chat.
    _headers, host_workspace = auth_workspace
    user = await db_session.get_one(User, host_workspace.user_id)
    host_chat = await create_chat_row(db_session, user, host_workspace)
    docker_workspace = Workspace(
        name="Docker Workspace",
        user_id=user.id,
        sandbox_id="sandbox-docker",
        sandbox_provider="docker",
        workspace_path=f"{host_workspace.workspace_path}-docker",
        source_type="empty",
    )
    db_session.add(docker_workspace)
    await db_session.commit()
    await route_sandbox_client_to_app_as_host(
        monkeypatch, client, db_session, auth_workspace, [], chat_id=str(host_chat.id)
    )
    return await docker_chat_authorization(db_session, docker_workspace, monkeypatch)


@pytest.mark.usefixtures("pin_ambient_settings")
async def test_browser_tools_reach_the_host_workspace_worker(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
    fake_browser: FakeBrowserWorker,
) -> None:
    authorization = await browser_mcp_authorization(
        monkeypatch, client, db_session, auth_workspace
    )
    calls: list[tuple[str, dict[str, Any]]] = [
        ("browser_navigate", {"url": "localhost:3000"}),
        ("browser_snapshot", {}),
        ("browser_type", {"ref": "e1", "text": "hi", "submit": True}),
        ("browser_press_key", {"key": "Enter"}),
        ("browser_scroll", {"dy": 300}),
        ("browser_back", {}),
        ("browser_select", {"ref": "e2", "values": ["b"]}),
        ("browser_tabs", {"action": "new"}),
        ("browser_dialog", {"accept": True}),
        ("browser_wait_for", {"text": "Done", "seconds": 1}),
        ("browser_console", {"clear": True}),
        ("browser_screenshot", {}),
        ("browser_click", {"ref": "e9"}),
        ("browser_stop", {}),
    ]
    async with main_module.mcp_endpoint.run():
        results = [
            await mcp_call_tool(client, authorization, name, **arguments)
            for name, arguments in calls
        ]

    *succeeded, shot, clicked, stopped = results
    assert [r.get("isError") for r in succeeded + [shot]] == [False] * 12, results
    assert succeeded[1]["structuredContent"]["snapshot"] == "- button [ref=e1]"
    assert succeeded[-1]["structuredContent"]["entries"][0]["text"] == "hi"
    [text, image] = shot["content"]
    assert text["text"] == "http://localhost:3000 · Fake · 1280×800"
    assert (image["type"], image["mimeType"]) == ("image", "image/jpeg")
    assert base64.b64decode(image["data"]) == b"\xff\xd8fake-jpeg"
    assert clicked["isError"], clicked
    assert "Take a new browser_snapshot" in clicked["content"][0]["text"]
    assert stopped["structuredContent"] == {"status": "stopped"}
    [start] = fake_browser.ops("start")
    assert Path(start["profile_dir"]).name == auth_workspace[1].sandbox_id
    assert start["chromium_sandbox"] is True
    assert start["sound"] is False
    worker_ops = [
        entry["op"]
        for entry in fake_browser.entries()
        if entry.get("op") not in (None, "start", "snapshot", "screencast")
    ]
    assert worker_ops == [
        "navigate",
        "wait_load",
        "act",
        "act",
        "act",
        "back",
        "act",
        "tab",
        "dialog",
        "wait_for",
        "console",
        "screenshot",
        "act",
        "release",
        "close",
    ]
    assert fake_browser.ops("navigate")[0]["url"] == "http://localhost:3000"
    assert fake_browser.ops("act")[-1]["ref"] == "e9"


async def settings_personas(
    client: httpx.AsyncClient, headers: dict[str, str]
) -> list[dict[str, str]]:
    response = await client.get("/api/v1/settings/", headers=headers)
    assert response.status_code == 200, response.text
    return list(response.json()["personas"] or [])


async def test_persona_tools_create_read_update_and_delete_through_settings(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    await route_sandbox_client_to_app_as_host(
        monkeypatch, client, db_session, auth_workspace, []
    )
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        created = await mcp_call_tool(
            client, authorization, "create_persona", name="Reviewer", content="Bugs"
        )
        after_create = await settings_personas(client, headers)
        listed = await mcp_call_tool(client, authorization, "list_personas")
        fetched = await mcp_call_tool(
            client, authorization, "get_persona", name="Reviewer"
        )
        updated = await mcp_call_tool(
            client, authorization, "update_persona", name="Reviewer", content="Risks"
        )
        after_update = await settings_personas(client, headers)
        deleted = await mcp_call_tool(
            client, authorization, "delete_persona", name="Reviewer"
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert created["structuredContent"] == {"persona": {"name": "Reviewer"}}
    assert after_create == [{"name": "Reviewer", "content": "Bugs"}]
    assert listed["structuredContent"] == {"personas": after_create}
    assert fetched["structuredContent"] == {"persona": after_create[0]}
    assert updated["structuredContent"] == {"persona": {"name": "Reviewer"}}
    assert after_update == [{"name": "Reviewer", "content": "Risks"}]
    assert deleted["structuredContent"] == {"deleted": True}
    assert await settings_personas(client, headers) == []


async def test_persona_write_retries_once_after_a_concurrent_settings_write(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    rivals = [{"name": "Rival", "content": "Theirs"}]
    await route_sandbox_client_to_app_as_host(
        monkeypatch, client, db_session, auth_workspace, rivals
    )
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        created = await mcp_call_tool(
            client, authorization, "create_persona", name="Reviewer", content="Mine"
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert rivals == []
    assert created["structuredContent"] == {"persona": {"name": "Reviewer"}}
    assert await settings_personas(client, headers) == [
        {"name": "Rival", "content": "Theirs"},
        {"name": "Reviewer", "content": "Mine"},
    ]


async def test_persona_write_gives_up_when_both_attempts_conflict(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    rivals = [{"name": f"Rival {i}", "content": "Theirs"} for i in range(2)]
    await route_sandbox_client_to_app_as_host(
        monkeypatch, client, db_session, auth_workspace, rivals
    )
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        refused = await mcp_call_tool(
            client, authorization, "create_persona", name="Reviewer", content="Mine"
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert rivals == []
    assert refused["isError"], refused
    assert (
        "Personas were changed concurrently; try again."
        in refused["content"][0]["text"]
    )
    assert [p["name"] for p in await settings_personas(client, headers)] == [
        "Rival 0",
        "Rival 1",
    ]


async def test_memory_tools_read_and_forget_memories_by_id(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    other = await create_other_workspace(db_session, workspace)
    memory_ids = []
    for title, workspace_id in (
        ("Local", str(workspace.id)),
        ("Global", None),
        ("Other", str(other.id)),
    ):
        created = await client.post(
            "/api/v1/memories",
            json={"title": title, "content": "fact", "workspace_id": workspace_id},
            headers=headers,
        )
        assert created.status_code == 201, created.text
        memory_ids.append(created.json()["id"])
    other_id = memory_ids.pop()
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        read = await mcp_call_tool(
            client, authorization, "read_memories", memory_ids=memory_ids
        )
        searched = await mcp_call_tool(
            client, authorization, "search_memory", query="", all_workspaces=True
        )
        forgotten = await mcp_call_tool(
            client, authorization, "forget", memory_id=memory_ids[0]
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert other_id not in [m["id"] for m in searched["structuredContent"]["result"]]
    assert sorted(
        (m["id"], m["scope"], m["title"]) for m in read["structuredContent"]["result"]
    ) == sorted(
        [(memory_ids[0], "workspace", "Local"), (memory_ids[1], "global", "Global")]
    )
    assert forgotten["structuredContent"] == {"deleted": True}
    remaining = await client.get(
        "/api/v1/memories", params={"ids": memory_ids}, headers=headers
    )
    assert [m["id"] for m in remaining.json()] == [memory_ids[1]]


async def test_search_memory_lists_every_workspace_with_its_id_for_a_host_agent(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    other = await create_other_workspace(db_session, workspace)
    expected = {}
    for title, workspace_id in (
        ("Local", str(workspace.id)),
        ("Global", None),
        ("Other", str(other.id)),
    ):
        created = await client.post(
            "/api/v1/memories",
            json={"title": title, "content": "fact", "workspace_id": workspace_id},
            headers=headers,
        )
        assert created.status_code == 201, created.text
        expected[title] = workspace_id
    await route_sandbox_client_to_app_as_host(
        monkeypatch, client, db_session, auth_workspace, []
    )
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        everywhere = await mcp_call_tool(
            client, authorization, "search_memory", query="", all_workspaces=True
        )
        current = await mcp_call_tool(client, authorization, "search_memory", query="")
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert {
        m["title"]: m["workspace_id"] for m in everywhere["structuredContent"]["result"]
    } == expected
    current_memories = current["structuredContent"]["result"]
    assert sorted(m["title"] for m in current_memories) == ["Global", "Local"]
    assert all("workspace_id" not in m for m in current_memories)


async def test_lookup_tools_list_workspaces_models_and_chats_and_search_chats(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    caller = await db_session.scalar(
        select(Chat).where(Chat.user_id == workspace.user_id)
    )
    assert caller is not None
    db_session.add(
        Message(
            chat_id=caller.id,
            role=MessageRole.USER,
            content_text="find the lookup-needle here",
            stream_status=MessageStreamStatus.COMPLETED,
        )
    )
    archived = Chat(
        title="Archived",
        user_id=workspace.user_id,
        workspace_id=workspace.id,
        archived_at=datetime.now(timezone.utc),
    )
    db_session.add(archived)
    await db_session.commit()
    async with main_module.mcp_endpoint.run():
        workspaces = await mcp_call_tool(client, authorization, "list_workspaces")
        models = await mcp_call_tool(
            client, authorization, "list_models", agent_kind="claude"
        )
        chats = await mcp_call_tool(client, authorization, "list_chats")
        archived_chats = await mcp_call_tool(
            client, authorization, "list_chats", archived=True
        )
        found = await mcp_call_tool(
            client, authorization, "search_chats", query="lookup-needle"
        )
        rendered = await mcp_call_tool(
            client, authorization, "render_ui", title="Chart", html="<p>hi</p>"
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert workspaces["structuredContent"] == {
        "workspaces": [{"id": str(workspace.id), "name": workspace.name}]
    }
    served = await client.get(
        "/api/v1/models/", params={"agent_kind": "claude"}, headers=headers
    )
    assert [m["model_id"] for m in models["structuredContent"]["models"]] == [
        m["model_id"] for m in served.json()
    ]
    assert {m["agent_kind"] for m in models["structuredContent"]["models"]} == {
        "claude"
    }
    assert chats["structuredContent"]["total"] == 1
    [chat] = chats["structuredContent"]["chats"]
    assert (chat["id"], chat["title"], chat["parent_chat_id"]) == (
        str(caller.id),
        caller.title,
        None,
    )
    assert [c["id"] for c in archived_chats["structuredContent"]["chats"]] == [
        str(archived.id)
    ]
    [result] = found["structuredContent"]["results"]
    assert result["chat_id"] == str(caller.id)
    assert result["workspace_name"] == workspace.name
    assert result["matches"][0]["snippet"] == "find the lookup-needle here"
    assert found["structuredContent"]["truncated"] is False
    assert rendered["structuredContent"] == {"rendered": True, "title": "Chart"}


async def test_channel_tools_list_post_read_and_stop_a_linked_channel(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 3600)
    headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        current = await mcp_call_tool(client, authorization, "get_current_chat")
        created = await mcp_call_tool(
            client,
            authorization,
            "create_channel",
            name="Review",
            members=[{"model_id": "sonnet", "display_name": "alice"}],
            parent_chat_id=current["structuredContent"]["chat_id"],
        )
        channel = created["structuredContent"]["channel"]
        listed = await mcp_call_tool(
            client, authorization, "list_channels", workspace_id=str(workspace.id)
        )
        posted = await mcp_call_tool(
            client,
            authorization,
            "post_channel_message",
            channel_id=channel["id"],
            content="Review the diff",
        )
        read = await mcp_call_tool(
            client, authorization, "get_channel_messages", channel_id=channel["id"]
        )
        stopped = await mcp_call_tool(
            client, authorization, "stop_channel", channel_id=channel["id"]
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert listed["structuredContent"] == {"channels": [channel]}
    message_id = posted["structuredContent"]["message_id"]
    assert posted["structuredContent"] == {
        "message_id": message_id,
        "channel_id": channel["id"],
        "seq": 1,
        "status": "completed",
    }
    [message] = read["structuredContent"]["messages"]
    assert (message["id"], message["author"], message["content"]) == (
        message_id,
        "user",
        "Review the diff",
    )
    [member] = read["structuredContent"]["members"]
    assert (member["display_name"], member["chat_id"]) == (
        "alice",
        channel["members"][0]["chat_id"],
    )
    assert stopped["structuredContent"] == {"stopped": True}
    delivered = await db_session.scalars(
        select(ChannelDelivery.message_id).where(
            ChannelDelivery.member_id == UUID(channel["members"][0]["id"])
        )
    )
    assert [str(m) for m in delivered] == [message_id]
    await client.delete(f"/api/v1/channels/{channel['id']}", headers=headers)


async def test_automation_tools_list_run_and_delete_a_channel_automation(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 3600)
    headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        created = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Digest",
            prompt="Review yesterday's changes",
            cron_expression="0 9 * * *",
            channel_members=[{"model_id": "sonnet", "display_name": "alice"}],
        )
        automation = created["structuredContent"]["automation"]
        listed = await mcp_call_tool(client, authorization, "list_automations")
        run = await mcp_call_tool(
            client, authorization, "run_automation", automation_id=automation["id"]
        )
        deleted = await mcp_call_tool(
            client, authorization, "delete_automation", automation_id=automation["id"]
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert listed["structuredContent"] == {"automations": [automation]}
    channel_id = run["structuredContent"]["channel_id"]
    assert run["structuredContent"] == {"channel_id": channel_id, "status": "started"}
    messages = await client.get(
        f"/api/v1/channels/{channel_id}/messages", headers=headers
    )
    assert [m["content"] for m in messages.json()] == ["Review yesterday's changes"]
    assert deleted["structuredContent"] == {"deleted": True}
    assert (await db_session.scalars(select(Automation))).all() == []
    await client.delete(f"/api/v1/channels/{channel_id}", headers=headers)


async def add_running_reply(db_session: AsyncSession, chat_id: UUID) -> Message:
    turn = Message(
        chat_id=chat_id,
        role=MessageRole.ASSISTANT,
        content_text="",
        model_id="sonnet",
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    db_session.add(turn)
    await db_session.commit()
    return turn


class SandboxFile:
    def __init__(self, content: bytes) -> None:
        self.content = content
        self.reads: list[str] = []

    async def read(self, _sandbox_id: str, path: str, max_bytes: int) -> bytes:
        self.reads.append(path)
        return self.content[:max_bytes]


class DockerWrites:
    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}

    async def write_file(
        self, sandbox_id: str, path: str, content: str | bytes
    ) -> None:
        self.files[path] = content.encode() if isinstance(content, str) else content

    async def copy_file(self, _sandbox_id: str, source: Path, path: str) -> None:
        self.files[path] = source.read_bytes()


@pytest.fixture
def docker_writes(monkeypatch: pytest.MonkeyPatch) -> DockerWrites:
    writes = DockerWrites()
    monkeypatch.setattr(LocalDockerProvider, "write_file", writes.write_file)
    monkeypatch.setattr(LocalDockerProvider, "copy_file", writes.copy_file)
    return writes


async def attach_as_docker_agent(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    workspace: Workspace,
    monkeypatch: pytest.MonkeyPatch,
    chat_id: UUID,
    path: str,
    sandbox_file: SandboxFile,
) -> dict[str, Any]:
    monkeypatch.setattr(LocalDockerProvider, "read_file_bytes", sandbox_file.read)
    return await attach_by_sandbox_path(
        client, db_session, workspace, monkeypatch, chat_id, path
    )


async def attach_by_sandbox_path(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    workspace: Workspace,
    monkeypatch: pytest.MonkeyPatch,
    chat_id: UUID,
    path: str,
) -> dict[str, Any]:
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(
        db_session, workspace, monkeypatch, str(chat_id)
    )
    async with main_module.mcp_endpoint.run():
        return await mcp_call_tool(client, authorization, "attach_file", path=path)


async def attach_as_host_agent(
    app: ASGIApp,
    db_session: AsyncSession,
    workspace: Workspace,
    monkeypatch: pytest.MonkeyPatch,
    chat_id: UUID,
    path: Path,
) -> dict[str, Any]:
    # Like stdio, an in-memory session has no HTTP request, so the tool takes the
    # environment's AgentroveClient rather than the Docker endpoint's subclass.
    user = await db_session.get_one(User, workspace.user_id)
    token = create_mcp_access_token(
        str(user.id), user.hashed_password, frozenset(), str(chat_id)
    )
    agent = AgentroveClient("http://testserver/api/v1", token)
    agent._http = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=agent._base_url
    )
    monkeypatch.setattr("agentrove_mcp.core._env_client", lambda: agent)
    monkeypatch.setenv("AGENTROVE_CURRENT_CHAT_ID", str(chat_id))
    async with create_connected_server_and_client_session(mcp._mcp_server) as session:
        result = await session.call_tool("attach_file", {"path": str(path)})
    return result.model_dump()


async def test_docker_agent_mp3_joins_the_running_reply_live(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
    published: PublishedEvents,
) -> None:
    headers, workspace = auth_workspace
    chat = await add_target_chat(db_session, workspace)
    turn = await add_running_reply(db_session, chat.id)

    attached = await attach_as_docker_agent(
        client,
        db_session,
        workspace,
        monkeypatch,
        chat.id,
        "voice.mp3",
        SandboxFile(b"ID3 spoken"),
    )

    attachment = attached["structuredContent"]
    assert attachment["file_type"] == "audio"
    assert [json.loads(raw) for raw in published.raw] == [
        {
            "kind": "message_attachment_added",
            "chat_id": str(chat.id),
            "message_id": str(turn.id),
            "attachment": attachment,
        }
    ]
    messages = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )
    [reply] = messages.json()["items"]
    assert reply["attachments"] == [attachment]


async def test_channel_member_mp3_joins_the_channel_reply_without_a_chat_event(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
    published: PublishedEvents,
    docker_writes: DockerWrites,
) -> None:
    headers, workspace = auth_workspace
    channel = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [{"model_id": "sonnet"}],
        },
        headers=headers,
    )
    assert channel.status_code == 201, channel.text
    [member] = channel.json()["members"]
    member_chat_id = UUID(member["chat_id"])
    await add_running_reply(db_session, member_chat_id)
    published.raw.clear()

    attached = await attach_as_docker_agent(
        client,
        db_session,
        workspace,
        monkeypatch,
        member_chat_id,
        "voice.mp3",
        SandboxFile(b"ID3 spoken"),
    )

    assert attached["structuredContent"]["file_type"] == "audio"
    messages = await client.get(
        f"/api/v1/channels/{channel.json()['id']}/messages", headers=headers
    )
    [reply] = messages.json()
    assert [(a["filename"], a["file_type"]) for a in reply["attachments"]] == [
        ("voice.mp3", "audio")
    ]
    assert published.raw == []


async def test_host_agent_attaches_an_mp3_from_disk(
    app: FastAPI,
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    headers, workspace = auth_workspace
    chat = await add_target_chat(db_session, workspace)
    turn = await add_running_reply(db_session, chat.id)
    voice = tmp_path / "voice.mp3"
    voice.write_bytes(b"ID3 spoken")

    attached = await attach_as_host_agent(
        app, db_session, workspace, monkeypatch, chat.id, voice
    )

    attachment = attached["structuredContent"]
    assert attachment["message_id"] == str(turn.id)
    assert (attachment["filename"], attachment["file_type"]) == ("voice.mp3", "audio")
    preview = await client.get(attachment["file_url"], headers=headers)
    assert preview.content == b"ID3 spoken"


@pytest.mark.parametrize("provider", ["host", "docker"])
@pytest.mark.parametrize(
    ("filename", "size", "status_code"),
    [
        ("voice.mp2", 1, 400),
        ("notes.txt", 1, 400),
        ("voice.mp3", get_settings().MAX_UPLOAD_SIZE + 1, 413),
    ],
)
async def test_refused_attachment_tells_the_agent_what_is_supported(
    app: FastAPI,
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    provider: str,
    filename: str,
    size: int,
    status_code: int,
) -> None:
    _headers, workspace = auth_workspace
    chat = await add_target_chat(db_session, workspace)
    await add_running_reply(db_session, chat.id)
    sandbox_file = SandboxFile(b"0" * size)

    if provider == "docker":
        refused = await attach_as_docker_agent(
            client,
            db_session,
            workspace,
            monkeypatch,
            chat.id,
            filename,
            sandbox_file,
        )
    else:
        path = tmp_path / filename
        path.write_bytes(sandbox_file.content)
        refused = await attach_as_host_agent(
            app, db_session, workspace, monkeypatch, chat.id, path
        )

    assert refused["isError"], refused
    [error] = refused["content"]
    assert f"-> {status_code}" in error["text"]
    assert ATTACHABLE_FILES in error["text"]
    if status_code == 400:
        assert sandbox_file.reads == []


@dataclass
class RunningReply:
    client: httpx.AsyncClient
    headers: dict[str, str]
    workspace: Workspace
    turn: Message
    messages_url: str
    in_channel: bool

    @property
    def video_url(self) -> str:
        return f"/api/v1/chat/chats/{self.turn.chat_id}/attachments/video"

    async def videos(self) -> list[dict[str, Any]]:
        response = await self.client.get(self.messages_url, headers=self.headers)
        assert response.status_code == 200, response.text
        body = response.json()
        replies = body if self.in_channel else body["items"]
        return [video for reply in replies for video in reply["video_attachments"]]

    def stored_files(self) -> list[Path]:
        folder = STORAGE / "temp" / str(self.workspace.user_id)
        return [path for path in folder.rglob("*") if path.is_file()]

    async def assert_nothing_attached(self, db_session: AsyncSession) -> None:
        assert (await db_session.scalars(select(MessageAttachment))).all() == []
        assert self.stored_files() == []


@pytest.fixture
def disk(monkeypatch: pytest.MonkeyPatch) -> Mock:
    disk = Mock(free=2**50)
    monkeypatch.setattr(video_upload_module.shutil, "disk_usage", lambda _path: disk)
    return disk


@pytest.fixture(params=["chat", "channel_member"])
async def running_reply(
    request: pytest.FixtureRequest,
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    published: PublishedEvents,
    disk: Mock,
) -> RunningReply:
    headers, workspace = auth_workspace
    in_channel = request.param == "channel_member"
    if in_channel:
        channel = await client.post(
            "/api/v1/channels",
            json={
                "name": "Review",
                "workspace_id": str(workspace.id),
                "members": [{"model_id": "sonnet"}],
            },
            headers=headers,
        )
        assert channel.status_code == 201, channel.text
        [member] = channel.json()["members"]
        chat_id = UUID(member["chat_id"])
        messages_url = f"/api/v1/channels/{channel.json()['id']}/messages"
    else:
        chat_id = (await add_target_chat(db_session, workspace)).id
        messages_url = f"/api/v1/chat/chats/{chat_id}/messages"
    turn = await add_running_reply(db_session, chat_id)
    published.raw.clear()
    return RunningReply(client, headers, workspace, turn, messages_url, in_channel)


class FakeDockerExec:
    """Runs the provider's own in-container script on this machine."""

    def __init__(self, script: str | None = None) -> None:
        self.script = script
        self.processes: list[asyncio.subprocess.Process] = []
        self.content_requests: list[Mock] = []

    async def spawn(
        self,
        _sandbox_id: str,
        command: list[str],
        *,
        cwd: str | None,
        sandbox_env: dict[str, str],
        runtime_env: dict[str, str],
        user_id: str,
        limit: int,
        as_agent: bool,
    ) -> asyncio.subprocess.Process:
        assert cwd is None and not as_agent
        assert (sandbox_env, runtime_env, user_id) == ({}, {}, "")
        assert command[:3] == ["/usr/bin/python3", "-I", "-c"]
        script, *args = command[3:]
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            "-c",
            self.script or script,
            *args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=limit,
            start_new_session=True,
        )
        assert process.stdin is not None
        write = Mock(wraps=process.stdin.write)
        process.stdin.write = write
        self.content_requests.append(write)
        self.processes.append(process)
        return process

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(LocalDockerProvider, "_get_container", AsyncMock())
        monkeypatch.setattr(LocalDockerProvider, "spawn_process", self.spawn)


class BodyRecorder:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self.pieces: list[int] = []

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await self.app(scope, partial(self.receive, receive), send)

    async def receive(self, receive: Receive) -> ASGIMessage:
        message = await receive()
        self.pieces.append(len(message.get("body", b"")))
        return message


async def body_of(pieces: list[bytes]) -> AsyncIterator[bytes]:
    for piece in pieces:
        yield piece


async def unreadable_body() -> AsyncIterator[bytes]:
    raise AssertionError("the body was read")
    yield b""


async def body_interrupted_by(
    change: Callable[[], Coroutine[Any, Any, None]],
) -> AsyncIterator[bytes]:
    yield VIDEO[: len(VIDEO) // 2]
    await change()
    yield VIDEO[len(VIDEO) // 2 :]


def fail_after_output_backs_up(*_args: Any) -> bool:
    # Runs in a thread, so the loop meanwhile fills the process's stdout buffer.
    time.sleep(0.5)
    raise StorageException("Not enough free disk space", status_code=507)


async def start_next_turn(db_session: AsyncSession, turn: Message) -> None:
    turn.stream_status = MessageStreamStatus.COMPLETED
    await db_session.commit()
    await add_running_reply(db_session, turn.chat_id)


async def soft_delete(db_session: AsyncSession, turn: Message) -> None:
    turn.deleted_at = datetime.now(timezone.utc)
    await db_session.commit()


async def test_docker_agent_video_joins_the_running_reply(
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
    published: PublishedEvents,
    tmp_path: Path,
    docker_writes: DockerWrites,
) -> None:
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(VIDEO)
    FakeDockerExec().install(monkeypatch)

    attached = await attach_by_sandbox_path(
        running_reply.client,
        db_session,
        running_reply.workspace,
        monkeypatch,
        running_reply.turn.chat_id,
        str(clip),
    )

    assert not attached.get("isError"), attached
    attachment = attached["structuredContent"]
    assert (attachment["filename"], attachment["file_type"]) == ("clip.mp4", "video")
    assert attachment["message_id"] == str(running_reply.turn.id)
    [video] = await running_reply.videos()
    preview = await running_reply.client.get(
        video["file_url"], headers=running_reply.headers
    )
    assert preview.content == VIDEO
    [stored] = running_reply.stored_files()
    assert stored.parent.name == "videos"
    assert [json.loads(raw) for raw in published.raw] == (
        []
        if running_reply.in_channel
        else [
            {
                "kind": "message_attachment_added",
                "chat_id": str(running_reply.turn.chat_id),
                "message_id": str(running_reply.turn.id),
                "attachment": attachment,
            }
        ]
    )


class HandedAttachments:
    def __init__(self) -> None:
        self.by_chat: dict[UUID, list[MessageAttachmentDict]] = {}

    async def __call__(
        self,
        request: ChatRequest,
        _user: User,
        *,
        device_ids: frozenset[UUID],
        member_turn: ChannelMemberTurn,
    ) -> None:
        self.by_chat[request.chat_id] = member_turn.attachments


@pytest.mark.usefixtures("disk")
@pytest.mark.parametrize("provider", ["host", "docker"])
@pytest.mark.parametrize("filename", ["report.pdf", "chart.png", "clip.mp4"])
async def test_next_member_can_open_a_members_attachment_at_its_prompt_path(
    app: FastAPI,
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
    docker_writes: DockerWrites,
    tmp_path: Path,
    provider: str,
    filename: str,
) -> None:
    headers, workspace = auth_workspace
    channel = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [{"model_id": "sonnet"}, {"model_id": "grok:grok-4.7"}],
        },
        headers=headers,
    )
    assert channel.status_code == 201, channel.text
    author, reader = channel.json()["members"]
    author_chat_id = UUID(author["chat_id"])
    await add_running_reply(db_session, author_chat_id)
    source = tmp_path / filename
    source.write_bytes(b"member file")

    if provider == "docker":
        FakeDockerExec().install(monkeypatch)
        attached = await attach_as_docker_agent(
            client,
            db_session,
            workspace,
            monkeypatch,
            author_chat_id,
            str(source),
            SandboxFile(b"member file"),
        )
    else:
        attached = await attach_as_host_agent(
            app, db_session, workspace, monkeypatch, author_chat_id, source
        )
    assert not attached.get("isError"), attached

    await db_session.execute(update(ChannelMessage).values(status="completed"))
    await db_session.commit()
    handed = HandedAttachments()
    monkeypatch.setattr(
        channel_engine_module.channel_engine.chats, "initiate_chat_completion", handed
    )
    state = channel_engine_module.channel_engine.states[UUID(channel.json()["id"])]
    await channel_engine_module.channel_engine.wake(state)
    await asyncio.gather(*(turn.task for turn in state.turns.values() if turn.task))

    [attachment] = handed.by_chat[UUID(reader["chat_id"])]
    sandbox = ChatService.sandbox_for_workspace(workspace).provider
    relative_path = (
        f".agentrove-attachments/{PurePosixPath(attachment['file_path']).name}"
    )
    prompt_path = f"{sandbox.workspace_root}/{relative_path}"
    note = AcpSession._build_attachment_note(
        [dict(attachment)], AgentKind.GROK, sandbox.workspace_root
    )
    assert f"- {filename} is available at {prompt_path}\n" in note
    if provider == "docker":
        assert docker_writes.files[relative_path] == b"member file"
    else:
        assert Path(prompt_path).read_bytes() == b"member file"
    await client.delete(f"/api/v1/channels/{channel.json()['id']}", headers=headers)


@pytest.mark.parametrize("running_reply", ["channel_member"], indirect=True)
async def test_failed_sandbox_write_leaves_no_stored_file(
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    write_file = AsyncMock(side_effect=[None, SandboxException("No space left")])
    monkeypatch.setattr(LocalDockerProvider, "write_file", write_file)

    refused = await attach_as_docker_agent(
        running_reply.client,
        db_session,
        running_reply.workspace,
        monkeypatch,
        running_reply.turn.chat_id,
        "report.pdf",
        SandboxFile(b"member file"),
    )

    assert refused["isError"], refused
    assert "No space left" in refused["content"][0]["text"]
    assert write_file.await_count == 2
    await running_reply.assert_nothing_attached(db_session)


@pytest.mark.usefixtures("disk")
@pytest.mark.parametrize("filename", ["report.pdf", "clip.mp4"])
async def test_plain_chat_attachment_writes_nothing_into_the_workspace(
    app: FastAPI,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    filename: str,
) -> None:
    _headers, workspace = auth_workspace
    chat = await add_target_chat(db_session, workspace)
    await add_running_reply(db_session, chat.id)
    source = tmp_path / filename
    source.write_bytes(b"chat file")
    before = set(Path(workspace.workspace_path).rglob("*"))

    attached = await attach_as_host_agent(
        app, db_session, workspace, monkeypatch, chat.id, source
    )

    assert not attached["isError"], attached
    assert set(Path(workspace.workspace_path).rglob("*")) == before


async def test_host_agent_streams_a_video_from_disk(
    app: FastAPI,
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    clip = tmp_path / "CLIP.MP4"
    clip.write_bytes(VIDEO)
    recorder = BodyRecorder(app)

    attached = await attach_as_host_agent(
        recorder,
        db_session,
        running_reply.workspace,
        monkeypatch,
        running_reply.turn.chat_id,
        clip,
    )

    assert not attached["isError"], attached
    [video] = await running_reply.videos()
    preview = await running_reply.client.get(
        video["file_url"], headers=running_reply.headers
    )
    assert preview.content == VIDEO
    assert sum(recorder.pieces) == len(VIDEO)
    assert max(recorder.pieces) <= MEBIBYTE


@pytest.mark.parametrize("provider", ["host", "docker"])
async def test_oversize_video_is_refused_before_its_content_is_read(
    app: FastAPI,
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    provider: str,
) -> None:
    monkeypatch.setattr(get_settings(), "MAX_VIDEO_SIZE", 4)
    clip = tmp_path / "clip.webm"
    clip.write_bytes(b"12345")
    docker = FakeDockerExec()
    docker.install(monkeypatch)
    recorder = BodyRecorder(app)

    if provider == "docker":
        refused = await attach_by_sandbox_path(
            running_reply.client,
            db_session,
            running_reply.workspace,
            monkeypatch,
            running_reply.turn.chat_id,
            str(clip),
        )
        [content_request] = docker.content_requests
        content_request.assert_not_called()
    else:
        refused = await attach_as_host_agent(
            recorder,
            db_session,
            running_reply.workspace,
            monkeypatch,
            running_reply.turn.chat_id,
            clip,
        )
        assert sum(recorder.pieces) == 0

    assert refused["isError"], refused
    [error] = refused["content"]
    assert "-> 413" in error["text"]
    assert ATTACHABLE_FILES in error["text"]
    await running_reply.assert_nothing_attached(db_session)


async def test_unsupported_video_type_is_refused_before_any_docker_exec(
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    docker = FakeDockerExec()
    docker.install(monkeypatch)
    read_exec = AsyncMock(return_value=(0, b"RIFF", ""))
    monkeypatch.setattr(LocalDockerProvider, "_run_read_exec", read_exec)

    refused = await attach_by_sandbox_path(
        running_reply.client,
        db_session,
        running_reply.workspace,
        monkeypatch,
        running_reply.turn.chat_id,
        "clip.avi",
    )

    assert refused["isError"], refused
    [error] = refused["content"]
    assert "-> 400" in error["text"]
    assert ATTACHABLE_FILES in error["text"]
    assert docker.processes == []
    read_exec.assert_not_called()


@pytest.mark.parametrize(
    ("name", "script", "status_code", "message"),
    [
        ("missing.mp4", None, 404, "File not found"),
        ("pipe.mp4", None, 422, "Not a regular file"),
        ("clip.mp4", "raise SystemExit(4)", 403, "Permission denied"),
        ("clip.mp4", "raise SystemExit(127)", 409, "Recreate the workspace"),
    ],
    ids=["missing", "fifo", "denied", "no-python"],
)
async def test_unreadable_sandbox_video_is_refused(
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    name: str,
    script: str | None,
    status_code: int,
    message: str,
) -> None:
    monkeypatch.setattr(chat_endpoint, "SANDBOX_VIDEO_TIMEOUT_SECONDS", 10.0)
    os.mkfifo(tmp_path / "pipe.mp4")
    FakeDockerExec(script).install(monkeypatch)

    refused = await attach_by_sandbox_path(
        running_reply.client,
        db_session,
        running_reply.workspace,
        monkeypatch,
        running_reply.turn.chat_id,
        str(tmp_path / name),
    )

    assert refused["isError"], refused
    [error] = refused["content"]
    assert f"-> {status_code}" in error["text"]
    assert message in error["text"]
    await running_reply.assert_nothing_attached(db_session)


@pytest.mark.parametrize("change", [start_next_turn, soft_delete])
async def test_video_is_dropped_when_its_reply_ends_during_the_transfer(
    db_session: AsyncSession,
    running_reply: RunningReply,
    change: Callable[[AsyncSession, Message], Coroutine[Any, Any, None]],
) -> None:
    response = await running_reply.client.post(
        running_reply.video_url,
        params={"filename": "clip.mp4", "size": len(VIDEO)},
        content=body_interrupted_by(partial(change, db_session, running_reply.turn)),
        headers=running_reply.headers,
    )

    assert response.status_code == 409, response.text
    await running_reply.assert_nothing_attached(db_session)


@pytest.mark.parametrize(
    ("filename", "size", "free", "status_code"),
    [
        ("clip.mp4", 5, 2**50, 409),
        ("clip.avi", 5, 2**50, 400),
        ("clip.mp4", 0, 2**50, 400),
        ("clip.mp4", 2**40, 2**50, 413),
        ("clip.mp4", 5, 0, 507),
    ],
    ids=["no-turn", "type", "empty", "too-large", "disk-full"],
)
async def test_host_video_route_refuses_before_reading_the_body(
    db_session: AsyncSession,
    running_reply: RunningReply,
    disk: Mock,
    filename: str,
    size: int,
    free: int,
    status_code: int,
) -> None:
    disk.free = free
    if status_code == 409:
        running_reply.turn.stream_status = MessageStreamStatus.COMPLETED
        await db_session.commit()

    response = await running_reply.client.post(
        running_reply.video_url,
        params={"filename": filename, "size": size},
        content=unreadable_body(),
        headers=running_reply.headers,
    )

    assert response.status_code == status_code, response.text
    if status_code in (400, 413):
        assert ATTACHABLE_FILES in response.json()["detail"]
    await running_reply.assert_nothing_attached(db_session)


@pytest.mark.parametrize(
    "pieces", [[b"1234"], [b"12345", b"6"]], ids=["shorter", "longer"]
)
async def test_host_video_route_needs_exactly_the_declared_size(
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
    pieces: list[bytes],
) -> None:
    monkeypatch.setattr(storage_module, "VIDEO_CHUNK_SIZE", 5)
    response = await running_reply.client.post(
        running_reply.video_url,
        params={"filename": "clip.mp4", "size": 5},
        content=body_of(pieces),
        headers=running_reply.headers,
    )

    assert response.status_code == 400, response.text
    await running_reply.assert_nothing_attached(db_session)


async def test_stalled_sandbox_video_times_out_and_its_process_ends(
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(chat_endpoint, "SANDBOX_VIDEO_TIMEOUT_SECONDS", 1.0)
    docker = FakeDockerExec(STALLED_READER)
    docker.install(monkeypatch)

    refused = await attach_by_sandbox_path(
        running_reply.client,
        db_session,
        running_reply.workspace,
        monkeypatch,
        running_reply.turn.chat_id,
        "clip.mp4",
    )

    assert refused["isError"], refused
    assert "-> 504" in refused["content"][0]["text"]
    [process] = docker.processes
    assert process.returncode is not None
    await running_reply.assert_nothing_attached(db_session)


async def test_sandbox_reader_ends_itself_at_the_deadline(tmp_path: Path) -> None:
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"12345")
    process = await FakeDockerExec().spawn(
        "sandbox",
        ["/usr/bin/python3", "-I", "-c", DOCKER_STREAM_OUTSIDE_SCRIPT, str(clip), "1"],
        cwd=None,
        sandbox_env={},
        runtime_env={},
        user_id="",
        limit=MEBIBYTE,
        as_agent=False,
    )
    try:
        async with asyncio.timeout(10):
            assert await process.wait() == -signal.SIGALRM
    finally:
        if process.returncode is None:
            process.kill()
            await process.communicate()


async def test_disk_filling_up_mid_transfer_ends_the_sandbox_process(
    db_session: AsyncSession,
    running_reply: RunningReply,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(VIDEO)
    monkeypatch.setattr(chat_endpoint, "SANDBOX_VIDEO_TIMEOUT_SECONDS", 5.0)
    monkeypatch.setattr(storage_module, "VIDEO_CHUNK_SIZE", 1)
    monkeypatch.setattr(VideoUploadService, "write_chunk", fail_after_output_backs_up)
    docker = FakeDockerExec()
    docker.install(monkeypatch)

    refused = await attach_by_sandbox_path(
        running_reply.client,
        db_session,
        running_reply.workspace,
        monkeypatch,
        running_reply.turn.chat_id,
        str(clip),
    )

    assert refused["isError"], refused
    assert "-> 507" in refused["content"][0]["text"]
    [process] = docker.processes
    assert process.returncode is not None
    await running_reply.assert_nothing_attached(db_session)


@pytest.mark.parametrize(("path", "seconds"), [("a/CLIP.mp4", 150), ("voice.mp3", 60)])
async def test_docker_client_waits_longer_for_a_video(path: str, seconds: int) -> None:
    agent = _SandboxClient("http://testserver/api/v1", "token")
    handler = Mock(return_value=httpx.Response(201, json={}))
    agent._http = httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url=agent._base_url
    )

    await agent.attach_file("chat", path)

    [[request]] = [call.args for call in handler.call_args_list]
    assert request.extensions["timeout"]["read"] == seconds


async def test_client_and_backend_agree_on_video_extensions() -> None:
    assert VIDEO_EXTENSIONS == video_upload_module.VIDEO_EXTENSIONS


async def test_agents_are_told_the_attachable_files_the_backend_names() -> None:
    [tool] = [t for t in await mcp.list_tools() if t.name == "attach_file"]

    assert ATTACHABLE_FILES in " ".join((tool.description or "").split())
    assert ATTACHABLE_FILES in FILE_ATTACHMENT_INSTRUCTIONS
    assert ATTACHABLE_FILES in CHANNEL_FILE_ATTACHMENT_INSTRUCTIONS


async def test_chat_tools_notify_attach_and_stop_another_chats_turn(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    other = await create_chat(client, headers, workspace, model_id="sonnet")
    sent = await send_message(
        client,
        headers,
        chat_id=other["id"],
        model_id="sonnet",
        prompt=f"{MARKER_ELICITATION} choose",
    )
    other_message_id = sent.json()["message_id"]
    await wait_for_message_event(
        message_id=other_message_id, event_type="elicitation_request"
    )
    reads: list[tuple[str, str]] = []

    async def read_sandbox_file(
        provider: LocalDockerProvider, sandbox_id: str, path: str, max_bytes: int
    ) -> bytes:
        reads.append((sandbox_id, path))
        return base64.b64decode(TINY_PNG_BASE64)

    monkeypatch.setattr(LocalDockerProvider, "read_file_bytes", read_sandbox_file)
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    caller = await db_session.scalar(
        select(Chat).where(
            Chat.user_id == workspace.user_id, Chat.id != UUID(other["id"])
        )
    )
    assert caller is not None
    turn = await add_running_reply(db_session, caller.id)
    async with main_module.mcp_endpoint.run():
        notified = await mcp_call_tool(
            client, authorization, "notify_user", title="Blocked", body="Need a key"
        )
        attached = await mcp_call_tool(
            client, authorization, "attach_file", path="out/shot.png"
        )
        stopped = await mcp_call_tool(
            client, authorization, "stop_chat", chat_id=other["id"]
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert notified["structuredContent"]["chat_id"] == str(caller.id)
    inbox = await client.get("/api/v1/inbox", headers=headers)
    assert [(i["id"], i["title"], i["body"]) for i in inbox.json()["items"]] == [
        (notified["structuredContent"]["id"], "Blocked", "Need a key")
    ]
    assert reads == [(workspace.sandbox_id, "/home/user/workspace/out/shot.png")]
    assert attached["structuredContent"]["message_id"] == str(turn.id)
    assert attached["structuredContent"]["filename"] == "shot.png"
    assert attached["structuredContent"]["file_type"] == "image"
    assert stopped["structuredContent"] == {"stopped": True}
    message = await wait_for_message(
        client, headers, chat_id=other["id"], message_id=other_message_id
    )
    assert message["stream_status"] == "interrupted"


@pytest.mark.parametrize("tier", ["ultra", "none", "minimal"])
async def test_mcp_tools_accept_every_backend_thinking_mode_tier(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    tier: str,
) -> None:
    headers, workspace = auth_workspace
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    async with main_module.mcp_endpoint.run():
        channel = await mcp_call_tool(
            client,
            authorization,
            "create_channel",
            name="Tiers",
            members=[{"model_id": "sonnet", "thinking_mode": tier}],
        )
        created = await mcp_call_tool(
            client,
            authorization,
            "create_automation",
            name="Digest",
            prompt="Review",
            cron_expression="0 9 * * *",
            thinking_mode=tier,
        )
        assert not created.get("isError"), created
        updated = await mcp_call_tool(
            client,
            authorization,
            "update_automation",
            automation_id=created["structuredContent"]["automation"]["id"],
            thinking_mode=tier,
        )
        sent = await mcp_call_tool(
            client, authorization, "send_message", prompt="hi", thinking_mode=tier
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    for result in (channel, updated, sent):
        assert not result.get("isError"), result
    [member] = channel["structuredContent"]["channel"]["members"]
    assert member["thinking_mode"] == tier
    assert created["structuredContent"]["automation"]["thinking_mode"] == tier
    assert updated["structuredContent"]["automation"]["thinking_mode"] == tier
    message = await wait_for_message(
        client,
        headers,
        chat_id=sent["structuredContent"]["chat_id"],
        message_id=sent["structuredContent"]["message_id"],
    )
    assert message["content_text"].startswith(f"Effort `{tier}` isn't supported")


@pytest.mark.parametrize(
    "model_id,thinking_mode,follow_up_model_id,expected",
    [
        (
            "claude-haiku-5-5",
            "xhigh",
            "sonnet",
            ("sonnet", None, "bypassPermissions"),
        ),
        (
            "opencode:opencode/gpt-5-nano",
            "default",
            None,
            ("opencode:opencode/gpt-5-nano", "default", "build"),
        ),
        ("gpt-5.4", "low", None, ("gpt-5.4", "low", "full-access")),
    ],
)
async def test_mcp_follow_up_inherits_only_a_tier_the_model_accepts(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    model_id: str,
    thinking_mode: str,
    follow_up_model_id: str | None,
    expected: tuple[str, str | None, str],
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id=model_id)
    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        prompt="hi",
        thinking_mode=thinking_mode,
    )
    await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )
    route_sandbox_client_to_app(monkeypatch, client)
    authorization = await docker_chat_authorization(db_session, workspace, monkeypatch)
    follow_up = {"model_id": follow_up_model_id} if follow_up_model_id else {}
    async with main_module.mcp_endpoint.run():
        sent = await mcp_call_tool(
            client,
            authorization,
            "send_message",
            prompt="again",
            chat_id=chat["id"],
            **follow_up,
        )
    workspace.sandbox_provider = "host"
    await db_session.commit()

    assert not sent.get("isError"), sent
    await wait_for_message(
        client,
        headers,
        chat_id=chat["id"],
        message_id=sent["structuredContent"]["message_id"],
    )
    detail = await client.get(f"/api/v1/chat/chats/{chat['id']}", headers=headers)
    body = detail.json()
    assert (
        body["last_model_id"],
        body["last_thinking_mode"],
        body["last_permission_mode"],
    ) == expected


async def test_mcp_models_follow_disabled_providers_within_one_session(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    user = await db_session.get_one(User, workspace.user_id)
    token = create_mcp_access_token(
        str(user.id), user.hashed_password, frozenset(), None
    )

    async def send_via_app(
        agent: _SandboxClient, method: str, path: str, **kwargs: Any
    ) -> httpx.Response:
        return await client.request(
            method,
            f"/api/v1{path}",
            headers={"Authorization": f"Bearer {agent._access_token}"},
            **kwargs,
        )

    monkeypatch.setattr(_SandboxClient, "_send", send_via_app)
    agent = _SandboxClient("http://unused", token)

    async def disable(providers: list[str]) -> None:
        response = await client.patch(
            "/api/v1/settings/",
            json={"disabled_providers": providers},
            headers=headers,
        )
        assert response.status_code == 200, response.text

    assert (await agent.resolve_model("sonnet"))["model_id"] == "sonnet"
    await disable(["claude"])

    assert all(m["agent_kind"] != "claude" for m in await agent.list_models(None))
    assert (await agent.resolve_model(None))["agent_kind"] != "claude"
    assert (await agent.resolve_model("sonnet"))["model_id"] == "sonnet"

    await disable([kind.value for kind in AgentKind])
    assert await agent.list_models(None) == []
    with pytest.raises(AgentroveError, match="No enabled models"):
        await agent.resolve_model(None)


async def test_list_models_agent_kind_schema_matches_agent_kind() -> None:
    tool = next(t for t in await mcp.list_tools() if t.name == "list_models")
    variants = tool.inputSchema["properties"]["agent_kind"]["anyOf"]
    (enum,) = [v["enum"] for v in variants if "enum" in v]
    assert set(enum) == {kind.value for kind in AgentKind}
