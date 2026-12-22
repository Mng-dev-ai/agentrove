import asyncio
import base64
import json
import os
import time
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock
from uuid import UUID

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.constants import (
    REDIS_KEY_CHAT_QUEUE,
    REDIS_KEY_USER_CHATS_LIVE,
    REDIS_KEY_USER_STREAMS_LIVE,
)
from app.models.db_models.chat import Chat, Message
from app.models.db_models.workspace import Workspace
from app.models.schemas.queue import QueuedMessageBase
from app.models.types import AgentKind
from app.prompts.system_prompt import DEFAULT_PERSONA_NAME
from app.services.acp.session import AcpSession, AcpSessionConfig
from app.services.exceptions import AgentException
from app.services.sandbox_providers import SandboxProviderType
from app.services.sandbox_providers.host_provider import LocalHostProvider
from app.services.session_registry import session_registry
from app.services.queue import QueueService
from app.services.slash_commands import slash_command_store
from app.services.streaming.images import MAX_TOOL_IMAGE_BYTES
from tests.conftest import (
    FakeAgentHandle,
    LoginClient,
    UserFactory,
)
from tests.fake_acp_agent import (
    ELICITATION_REQUESTED_SCHEMA,
    MARKER_AGENT_EXIT_MID_PROMPT,
    MARKER_ASK_USER_QUESTION,
    MARKER_CANCEL,
    MARKER_CONCURRENT_ELICITATIONS,
    MARKER_CRASH_MID_PROMPT,
    MARKER_ELICITATION,
    MARKER_ENTER_PLAN_MODE,
    MARKER_EXIT_PLAN_MODE,
    MARKER_IMAGE_CONTENT,
    MARKER_PERMISSION,
    MARKER_RAW_INPUT_INVALID,
    MARKER_RAW_INPUT_STRING,
    MARKER_TOOL_CODEX_ERROR,
    MARKER_TOOL_DIFF,
    MARKER_TOOL_ANTIGRAVITY_MCP,
    MARKER_TOOL_EMPTY_RESULT,
    MARKER_TOOL_IMAGE_BLOCK,
    MARKER_TOOL_LEFT_OPEN,
    MARKER_TOOL_LOCATIONS,
    MARKER_TOOL_START_DIFF,
    MARKER_TOOL_STRING_ERROR,
    MARKER_TOOL_TEXT_ERROR,
    MARKER_TOOL_TEXT_RESULT,
    MARKER_TOOL_UNKNOWN_DICT_ERROR,
    MARKER_UNTRACKED_TOOL_UPDATES,
    TINY_PNG_BASE64,
)
from tests.helpers import (
    PNG_BYTES,
    EndpointCache,
    advertised_names,
    fork_chat,
    run_chat_turn,
    wait_for_latest_assistant,
    create_authenticated_workspace,
    create_chat,
    send_message,
    wait_for_message,
    read_message_events,
    wait_for_message_event,
    wait_for_published_envelope,
)

pytestmark = pytest.mark.anyio

DEFAULT_TURN_TEXT = "Hello from the fake agent."
DIFF_RESULT = {"diffs": [{"path": "app.py", "oldText": "old", "newText": "new"}]}
PDF_BYTES = b"%PDF-1.4\n%fake\n"
# Fire-and-forget tasks a chat or workspace delete leaves behind.
DELETE_CLEANUP_TASKS = {"SessionRegistry.terminate", "teardown_workspace_sandbox"}


async def enhance_prompt(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    *,
    prompt: str,
    model_id: str,
) -> httpx.Response:
    return await client.post(
        "/api/v1/chat/enhance-prompt",
        data={"prompt": prompt, "model_id": model_id},
        headers=headers,
    )


def tool_events(
    message: dict[str, Any], *, kinds: tuple[str, ...] | None = None
) -> list[dict[str, Any]]:
    kinds = kinds or ("tool_started", "tool_completed", "tool_failed")
    return [e for e in message["content_render"]["events"] if e["type"] in kinds]


def last_tool(message: dict[str, Any], tool_id: str) -> dict[str, Any]:
    matches = [e["tool"] for e in tool_events(message) if e["tool"]["id"] == tool_id]
    assert matches, f"no tool events for id={tool_id} in {message['content_render']}"
    return matches[-1]


@pytest.mark.parametrize(
    "model_id,agent_model_id",
    [
        ("sonnet", "sonnet"),
        ("gpt-5.4", "gpt-5.4"),
        # Antigravity encodes the (default) effort tier in the model id.
        ("antigravity:gemini-4-carbon", "gemini-4-carbon-high"),
        ("copilot:gpt-6-luna", "gpt-6-luna"),
        ("grok:grok-4.5", "grok-4.5"),
        ("opencode:opencode/gpt-5-nano", "opencode/gpt-5-nano"),
    ],
)
async def test_enhance_prompt_round_trips_through_real_acp_session(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    fake_agent: FakeAgentHandle,
    model_id: str,
    agent_model_id: str,
) -> None:
    headers, _user, _workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email=f"{model_id.replace(':', '-')}@example.com",
    )

    response = await enhance_prompt(client, headers, prompt="say hi", model_id=model_id)

    assert response.status_code == 200, response.text
    assert response.json() == {"enhanced_prompt": DEFAULT_TURN_TEXT}

    new_sessions = fake_agent.events_of("new_session")
    assert new_sessions
    assert new_sessions[-1]["mcp_servers"] == []
    assert [
        e["value"]
        for e in fake_agent.events_of("set_config_option")
        if e["config_id"] == "model"
    ] == [agent_model_id]


@pytest.mark.parametrize(
    "model_id,thinking_mode,expected_status,expected_effort,expected_model",
    [
        ("copilot:gpt-6-luna", "xhigh", "completed", "xhigh", None),
        ("copilot:claude-haiku-4.5", "high", "completed", None, None),
        # An explicit tier the model lacks fails the turn instead of clamping.
        ("copilot:kimi-k3", "medium", "failed", None, None),
        ("gpt-6-luna", "low", "completed", "low", "gpt-6-luna"),
    ],
)
async def test_session_setup_gates_reasoning_effort_by_model(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    model_id: str,
    thinking_mode: str,
    expected_status: str,
    expected_effort: str | None,
    expected_model: str | None,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id=model_id)

    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        prompt="reason carefully",
        permission_mode="agent" if ":" in model_id else "auto",
        thinking_mode=thinking_mode,
    )
    assert response.status_code == 200, response.text
    message = await wait_for_message(
        client,
        headers,
        chat_id=chat["id"],
        message_id=response.json()["message_id"],
    )
    assert message["stream_status"] == expected_status

    effort_calls = [
        event
        for event in fake_agent.events_of("set_config_option")
        if event["config_id"] == "reasoning_effort"
    ]
    if expected_effort is None:
        assert effort_calls == []
    else:
        assert effort_calls[-1]["value"] == expected_effort

    if expected_model is not None:
        model_calls = [
            event
            for event in fake_agent.events_of("set_config_option")
            if event["config_id"] == "model"
        ]
        assert model_calls[0]["value"] == expected_model


async def test_turn_with_unsupported_tier_keeps_the_chats_last_thinking_mode(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    for thinking_mode, expected_status in (("low", "completed"), ("xhigh", "failed")):
        response = await send_message(
            client,
            headers,
            chat_id=chat["id"],
            model_id="sonnet",
            prompt="reason carefully",
            thinking_mode=thinking_mode,
        )
        assert response.status_code == 200, response.text
        message = await wait_for_message(
            client,
            headers,
            chat_id=chat["id"],
            message_id=response.json()["message_id"],
        )
        assert message["stream_status"] == expected_status

    detail = await client.get(f"/api/v1/chat/chats/{chat['id']}", headers=headers)
    assert detail.json()["last_thinking_mode"] == "low"


async def test_enhance_prompt_surfaces_session_creation_failure(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, _user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "crash_new_session")

    response = await enhance_prompt(client, headers, prompt="hi", model_id="sonnet")

    assert response.status_code == 400, response.text
    assert "Failed to create ACP session" in response.json()["detail"]


async def test_enhance_prompt_surfaces_mid_prompt_crash(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    fake_agent: FakeAgentHandle,
) -> None:
    headers, _user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login, email="mid-prompt-crash@example.com"
    )

    response = await enhance_prompt(
        client, headers, prompt=f"{MARKER_CRASH_MID_PROMPT} do work", model_id="sonnet"
    )

    assert response.status_code == 400, response.text
    assert "ACP call failed" in response.json()["detail"]


@pytest.mark.parametrize("scenario", ["effort_error", "model_error"])
async def test_enhance_prompt_survives_config_option_failures(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    scenario: str,
) -> None:
    # Claude sets its model and reasoning effort via set_config_option right
    # after the handshake; one-shot tasks must swallow a failure there and
    # still run the turn.
    headers, _user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login, email="config-error@example.com"
    )
    monkeypatch.setenv("FAKE_ACP_SCENARIO", scenario)

    response = await enhance_prompt(
        client, headers, prompt="hi", model_id="claude-opus-5"
    )

    assert response.status_code == 200, response.text
    assert response.json() == {"enhanced_prompt": DEFAULT_TURN_TEXT}


@pytest.mark.parametrize(
    "markers,expected",
    [
        pytest.param(
            (MARKER_TOOL_DIFF, MARKER_RAW_INPUT_STRING, MARKER_TOOL_CODEX_ERROR),
            {
                ("tool-primary", "result"): DIFF_RESULT,
                ("tool-primary", "input"): {"path": "encoded.py"},
                ("tool-secondary", "error"): "boom codex",
            },
            id="diff-result-json-string-input-codex-error",
        ),
        pytest.param(
            (
                MARKER_TOOL_TEXT_RESULT,
                MARKER_RAW_INPUT_INVALID,
                MARKER_TOOL_STRING_ERROR,
            ),
            {
                ("tool-primary", "result"): "plain text result",
                ("tool-primary", "input"): {"raw": "not-json{{"},
                ("tool-secondary", "error"): "boom plain string",
            },
            id="text-result-invalid-input-string-error",
        ),
        pytest.param(
            (MARKER_TOOL_START_DIFF, MARKER_TOOL_TEXT_ERROR),
            {
                ("tool-primary", "result"): DIFF_RESULT,
                ("tool-secondary", "error"): "command failed: no output",
            },
            id="start-diff-survives-content-text-error",
        ),
        pytest.param(
            (MARKER_TOOL_EMPTY_RESULT, MARKER_TOOL_UNKNOWN_DICT_ERROR),
            {
                ("tool-primary", "result"): None,
                ("tool-secondary", "error"): str({"unexpected_key": "value"}),
            },
            id="empty-result-unknown-dict-error",
        ),
        pytest.param(
            (MARKER_TOOL_LOCATIONS,),
            {("tool-primary", "path"): "/workspace/app.py"},
            id="location-path",
        ),
    ],
)
async def test_chat_tool_call_extraction_variants(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    markers: tuple[str, ...],
    expected: dict[tuple[str, str], Any],
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=" ".join(markers) + " go",
    )
    assert send_response.status_code == 200, send_response.text
    message_id = send_response.json()["message_id"]

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"
    assert {
        (tool_id, field): last_tool(message, tool_id)[field]
        for tool_id, field in expected
    } == expected
    assert any(e["type"] == "plan" for e in message["content_render"]["events"])


async def test_antigravity_mcp_tool_call_is_unwrapped(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    model_id = "antigravity:gemini-4-carbon"
    chat = await create_chat(client, headers, workspace, model_id=model_id)

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        prompt=f"{MARKER_TOOL_ANTIGRAVITY_MCP} go",
    )
    message = await wait_for_message(
        client,
        headers,
        chat_id=chat["id"],
        message_id=send_response.json()["message_id"],
    )

    mcp_tool = last_tool(message, "tool-mcp")
    assert (mcp_tool["name"], mcp_tool["input"]) == (
        "mcp__agentrove__list_chats",
        {"limit": 5},
    )


@pytest.mark.parametrize(
    "model_id,permission_mode", [("gpt-5.4", "auto"), ("sonnet", "default")]
)
async def test_image_reads_store_the_file_bytes_for_allowlisted_agents(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    model_id: str,
    permission_mode: str,
) -> None:
    headers, workspace = auth_workspace
    provider_cleanup = AsyncMock()
    monkeypatch.setattr(LocalHostProvider, "cleanup", provider_cleanup)
    png = base64.b64decode(TINY_PNG_BASE64)
    (tmp_path / "cat.png").write_bytes(png)
    (tmp_path / "huge.png").write_bytes(png.ljust(MAX_TOOL_IMAGE_BYTES + 1, b"\0"))
    (tmp_path / "notes.png").write_text("not an image")
    os.mkfifo(tmp_path / "fifo.png")
    (Path(workspace.workspace_path) / "shot.png").write_bytes(png)
    chat = await create_chat(client, headers, workspace, model_id=model_id)

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        permission_mode=permission_mode,
        prompt=" ".join(
            [
                f"view_image={tmp_path / 'cat.png'}",
                f"view_image={tmp_path / 'huge.png'}",
                f"view_image={tmp_path / 'notes.png'}",
                f"view_image={tmp_path / 'missing.png'}",
                f"view_image={tmp_path / 'fifo.png'}",
                f"view_image={tmp_path / 'nul\0.png'}",
                "open_image=shot.png",
            ]
        ),
    )
    message = await wait_for_message(
        client,
        headers,
        chat_id=chat["id"],
        message_id=send_response.json()["message_id"],
    )

    image = {"mime_type": "image/png", "data": TINY_PNG_BASE64}
    expected = (
        [[image], None, None, None, None, None, [image]]
        if model_id == "gpt-5.4"
        else [None] * 7
    )
    events = [
        [e for e in tool_events(message) if e["tool"]["id"] == f"tool-image-{index}"]
        for index in range(7)
    ]
    assert [[e["type"] for e in tool] for tool in events] == [
        ["tool_started", "tool_completed"]
    ] * 7
    assert [started["tool"].get("images") for started, _ in events] == expected
    assert [completed["tool"].get("images") for _, completed in events] == [None] * 7
    assert message["stream_status"] == "completed"
    assert provider_cleanup.await_count == 0


async def test_failed_turn_keeps_an_image_read_that_arrived_completed(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    tmp_path: Path,
) -> None:
    headers, workspace = auth_workspace
    (tmp_path / "cat.png").write_bytes(base64.b64decode(TINY_PNG_BASE64))
    chat = await create_chat(client, headers, workspace, model_id="gpt-5.4")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="gpt-5.4",
        permission_mode="auto",
        prompt=f"view_image={tmp_path / 'cat.png'} {MARKER_CRASH_MID_PROMPT}",
    )
    message = await wait_for_message(
        client,
        headers,
        chat_id=chat["id"],
        message_id=send_response.json()["message_id"],
    )

    image_events = [
        e for e in tool_events(message) if e["tool"]["id"] == "tool-image-0"
    ]
    assert [e["type"] for e in image_events] == ["tool_started", "tool_completed"]
    assert image_events[0]["tool"]["images"]
    assert "error" not in image_events[1]["tool"]
    crash = last_tool(message, "tool-crash")
    assert crash["status"] == "failed"
    assert crash["error"] == "Tool ended before a terminal ACP update arrived"


async def test_opencode_image_content_block_lands_in_images(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    model_id = "opencode:opencode/gpt-5-nano"
    chat = await create_chat(client, headers, workspace, model_id=model_id)

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        prompt=f"{MARKER_TOOL_IMAGE_BLOCK} go",
    )
    message = await wait_for_message(
        client,
        headers,
        chat_id=chat["id"],
        message_id=send_response.json()["message_id"],
    )

    tool = last_tool(message, "tool-image-block")
    assert tool["images"] == [{"mime_type": "image/png", "data": TINY_PNG_BASE64}]
    assert tool["result"] == {
        "output": "Image read successfully",
        "metadata": {"truncated": False},
    }


async def test_chat_untracked_tool_updates_render_only_with_identity(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_UNTRACKED_TOOL_UPDATES} go",
    )
    message = await wait_for_message(
        client,
        headers,
        chat_id=chat["id"],
        message_id=send_response.json()["message_id"],
    )
    assert message["stream_status"] == "completed"

    # No title/input/name/result (tool-orphan, tool-bare) or a heartbeat id: no card.
    assert {e["tool"]["id"] for e in tool_events(message)} == {
        "tool-primary",
        "tool-secondary",
        "tool-named",
        "tool-titled",
        "tool-new",
    }
    named = last_tool(message, "tool-named")
    assert (named["name"], named["status"]) == ("Bash", "completed")
    titled = last_tool(message, "tool-titled")
    assert (titled["title"], titled["status"]) == ("Config", "completed")
    assert last_tool(message, "tool-new")["result"] == "synthesized result"


async def test_chat_records_last_turn_settings(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    # The chat must record each turn's model/thinking/persona so out-of-band
    # follow-ups (MCP) and the UI can inherit them instead of their defaults.
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    response = await client.post(
        "/api/v1/chat/chat",
        data={
            "prompt": "hello",
            "chat_id": chat["id"],
            "model_id": "sonnet",
            "permission_mode": "default",
            "thinking_mode": "low",
            "selected_persona_name": "Bugbot",
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    message_id = response.json()["message_id"]
    await wait_for_message(client, headers, chat_id=chat["id"], message_id=message_id)

    detail = await client.get(f"/api/v1/chat/chats/{chat['id']}", headers=headers)
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["last_model_id"] == "sonnet"
    assert body["last_thinking_mode"] == "low"
    assert body["last_persona_name"] == "Bugbot"


async def test_chat_tool_left_active_is_auto_completed_on_finish(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    # Tool never terminals — finish(prompt_completed=True) auto-closes it.
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_TOOL_LEFT_OPEN} go",
    )
    message_id = send_response.json()["message_id"]

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"
    tool = last_tool(message, "tool-secondary")
    assert tool["status"] == "completed"
    assert "result" not in tool
    assert "error" not in tool


async def test_chat_agent_exit_mid_turn_fails_message_and_next_turn_recovers(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    crashed = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_AGENT_EXIT_MID_PROMPT} do work",
    )
    crashed_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=crashed.json()["message_id"]
    )
    assert crashed_message["stream_status"] == "failed"
    assert last_tool(crashed_message, "tool-crash")["status"] == "failed"

    retry = await send_message(
        client, headers, chat_id=chat["id"], model_id="sonnet", prompt="try again"
    )
    retry_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=retry.json()["message_id"]
    )
    assert retry_message["stream_status"] == "completed"
    crashed_prompt, retry_prompt = fake_agent.main_turn_prompts()
    assert retry_prompt["pid"] != crashed_prompt["pid"]


async def test_chat_non_text_content_chunks_produce_no_events(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    # Non-text content blocks map to None — no extra text/thinking events.
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_IMAGE_CONTENT} go",
    )
    message_id = send_response.json()["message_id"]

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"
    events = message["content_render"]["events"]
    assert [e for e in events if e["type"] == "assistant_text"] == [
        {"type": "assistant_text", "text": "Hello from the fake agent."}
    ]
    assert len([e for e in events if e["type"] == "assistant_thinking"]) == 1


async def test_chat_enter_plan_mode_tool_triggers_mid_stream_mode_switch(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    # Completed EnterPlanMode → map_session_mode + set_mode mid-turn.
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_ENTER_PLAN_MODE} go",
    )
    message_id = send_response.json()["message_id"]

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"
    # Title generation runs a concurrent session that also sends set_session_mode.
    set_modes = fake_agent.events_of("set_session_mode")
    assert "plan" in [e["mode_id"] for e in set_modes]


async def approve_exit_plan(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    *,
    chat_id: str,
    option_id: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    send_response = await send_message(
        client,
        headers,
        chat_id=chat_id,
        model_id="sonnet",
        prompt=f"{MARKER_EXIT_PLAN_MODE} plan it",
        permission_mode="plan",
    )
    message_id = send_response.json()["message_id"]
    permission_event = await wait_for_message_event(
        message_id=message_id, event_type="permission_request"
    )
    payload = permission_event["render_payload"]
    respond = await client.post(
        f"/api/v1/chat/chats/{chat_id}/permissions/{payload['request_id']}/respond",
        data={"option_id": option_id},
        headers=headers,
    )
    assert respond.status_code == 200, respond.text
    message = await wait_for_message(
        client, headers, chat_id=chat_id, message_id=message_id
    )
    assert message["stream_status"] == "completed"
    return payload, message


@pytest.mark.parametrize(
    "option_id,expect_permission_mode",
    [("exit-plan-bypass", "bypassPermissions"), ("exit-plan-auto", None)],
)
async def test_chat_exit_plan_approval_carries_the_chosen_mode(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    option_id: str,
    expect_permission_mode: str | None,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    payload, message = await approve_exit_plan(
        client, headers, chat_id=chat["id"], option_id=option_id
    )

    assert {
        opt["option_id"]: opt["permission_mode"] for opt in payload["data"]["options"]
    } == {
        "exit-plan-clear-bypass": "bypassPermissions",
        "exit-plan-auto": None,
        "exit-plan-bypass": "bypassPermissions",
        "exit-plan-accept-edits": "acceptEdits",
        "exit-plan-default": "default",
        "reject": None,
    }
    tool = last_tool(message, "tool-exit-plan")
    assert tool["status"] == "completed"
    assert tool.get("permission_mode") == expect_permission_mode


async def test_agent_reported_mode_makes_the_next_turn_reapply_the_chat_mode(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    await approve_exit_plan(
        client, headers, chat_id=chat["id"], option_id="exit-plan-auto"
    )

    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt="hello",
        permission_mode="plan",
    )
    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )

    assert message["stream_status"] == "completed"
    chat_pid = fake_agent.main_turn_prompts()[0]["pid"]
    assert [
        e["mode_id"]
        for e in fake_agent.events_of("set_session_mode")
        if e["pid"] == chat_pid
    ] == ["plan", "plan"]


@pytest.mark.parametrize(
    "model_id,agent_permission_mode,expect_raises,expect_mapped_modes",
    [
        ("gpt-5.4", "bypassPermissions", True, None),
        (
            "copilot:gpt-6-luna",
            "bypassPermissions",
            False,
            ["https://agentclientprotocol.com/protocol/session-modes#agent"],
        ),
        ("grok:grok-4.5", "bypassPermissions", False, ["default"]),
        ("opencode:opencode/gpt-5-nano", "bypassPermissions", False, ["plan"]),
    ],
)
async def test_chat_permission_mode_unsupported_by_adapter(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    model_id: str,
    agent_permission_mode: str,
    expect_raises: bool,
    expect_mapped_modes: list[str] | None,
) -> None:
    # Cross-agent bypassPermissions: Codex raises; others fall back safely.
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id=model_id)

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        prompt="hello",
        permission_mode=agent_permission_mode,
    )
    assert send_response.status_code == 200, send_response.text
    message_id = send_response.json()["message_id"]

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    if expect_raises:
        assert message["stream_status"] == "failed"
        return
    assert message["stream_status"] == "completed"
    set_modes = fake_agent.events_of("set_session_mode")
    assert set_modes
    assert expect_mapped_modes is not None
    # Leading mode-sets are the chat session; title-gen opens another later.
    leading = [m["mode_id"] for m in set_modes[: len(expect_mapped_modes)]]
    assert leading == expect_mapped_modes


async def test_chat_default_permission_mode_is_sent_to_agent(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt="hello",
        permission_mode="default",
    )
    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )

    assert message["stream_status"] == "completed"
    assert fake_agent.events_of("set_session_mode")[0]["mode_id"] == "default"


async def test_grok_always_approve_chat_starts_with_strict_mode_ids(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "grok_mode_ids")
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="grok:grok-4.5")

    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="grok:grok-4.5",
        prompt="hello",
        permission_mode="always-approve",
    )
    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )

    assert message["stream_status"] == "completed"
    assert fake_agent.events_of("set_session_mode")[0]["mode_id"] == "default"


async def test_grok_tier_change_sets_effort_on_the_loaded_session(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    # Grok keeps a loaded session's saved effort and ignores a launch flag.
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="grok:grok-4.7")

    for tier in ("low", "high"):
        response = await send_message(
            client,
            headers,
            chat_id=chat["id"],
            model_id="grok:grok-4.7",
            prompt=f"turn at {tier}",
            permission_mode="always-approve",
            thinking_mode=tier,
        )
        message = await wait_for_message(
            client,
            headers,
            chat_id=chat["id"],
            message_id=response.json()["message_id"],
        )
        assert message["stream_status"] == "completed"

    second_pid = fake_agent.main_turn_prompts()[1]["pid"]
    second_process = [e for e in fake_agent.events() if e["pid"] == second_pid]
    assert "--reasoning-effort" not in second_process[0]["argv"]
    assert [e["event"] for e in second_process].count("load_session") == 1
    efforts = [
        e["value"]
        for e in second_process
        if e["event"] == "set_config_option" and e["config_id"] == "reasoning_effort"
    ]
    assert efforts == ["high"]


async def test_grok_auto_mode_requests_auto_review(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="grok:grok-4.5")

    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="grok:grok-4.5",
        prompt="hello",
        permission_mode="auto",
    )
    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )

    assert message["stream_status"] == "completed"
    new_session = fake_agent.events_of("new_session")[0]
    assert new_session["meta"]["autoMode"] is True
    argv = fake_agent.events_of("initialize")[0]["argv"]
    assert "--always-approve" not in argv


@pytest.mark.parametrize(
    "model_id,first_mode,second_mode,argv",
    [
        # Grok and Antigravity bake approval into their launch flags, so a
        # mode change respawns.
        (
            "grok:grok-4.5",
            "auto",
            "always-approve",
            (["agent", "stdio"], ["agent", "--always-approve", "stdio"]),
        ),
        (
            "antigravity:gemini-4-neon",
            "accept-edits",
            "bypassPermissions",
            (
                ["acp", "--process-per-session"],
                ["acp", "--process-per-session", "--dangerously-skip-permissions"],
            ),
        ),
        ("sonnet", "default", "acceptEdits", None),
    ],
)
async def test_permission_mode_change_respawns_only_launch_baked_agents(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    model_id: str,
    first_mode: str,
    second_mode: str,
    argv: tuple[list[str], list[str]] | None,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id=model_id)

    for mode in (first_mode, second_mode):
        response = await send_message(
            client,
            headers,
            chat_id=chat["id"],
            model_id=model_id,
            prompt=f"turn in {mode}",
            permission_mode=mode,
        )
        message = await wait_for_message(
            client,
            headers,
            chat_id=chat["id"],
            message_id=response.json()["message_id"],
        )
        assert message["stream_status"] == "completed"

    first, second = fake_agent.main_turn_prompts()
    assert second["session_id"] == first["session_id"]
    if argv is None:
        assert second["pid"] == first["pid"]
        assert fake_agent.events_of("set_session_mode")[-1]["mode_id"] == second_mode
        return
    assert second["pid"] != first["pid"]
    argv_by_pid = {e["pid"]: e["argv"] for e in fake_agent.events_of("initialize")}
    assert (argv_by_pid[first["pid"]], argv_by_pid[second["pid"]]) == argv


@pytest.mark.parametrize(
    "model_id,permission_mode,files,native_blocks,noted,not_noted",
    [
        pytest.param(
            "gpt-5.4",
            "auto",
            [
                ("photo.png", PNG_BYTES, "image/png"),
                ("doc.pdf", PDF_BYTES, "application/pdf"),
            ],
            {"image"},
            ["doc.pdf"],
            ["photo.png"],
            id="codex-embeds-image-notes-pdf",
        ),
        pytest.param(
            "sonnet",
            "default",
            [
                ("photo.png", PNG_BYTES, "image/png"),
                ("doc.pdf", PDF_BYTES, "application/pdf"),
            ],
            {"image"},
            ["doc.pdf"],
            ["photo.png"],
            id="claude-embeds-image-notes-pdf",
        ),
    ],
)
async def test_chat_attachments_embed_native_types_and_note_the_rest(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    model_id: str,
    permission_mode: str,
    files: list[tuple[str, bytes, str]],
    native_blocks: set[str],
    noted: list[str],
    not_noted: list[str],
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id=model_id)

    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        prompt="look at these files",
        permission_mode=permission_mode,
        attached_files=[("attached_files", file) for file in files],
    )
    assert response.status_code == 200, response.text
    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )
    assert message["stream_status"] == "completed"

    prompt = fake_agent.main_turn_prompts()[-1]
    assert set(prompt["block_types"]) - {"text"} == native_blocks
    for name in noted:
        assert f"{name} is available at" in prompt["text"]
    for name in not_noted:
        assert f"{name} is available at" not in prompt["text"]


async def test_host_attachment_note_points_at_the_workspace_on_disk(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="gpt-5.4")

    response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="gpt-5.4",
        prompt="read the memo",
        permission_mode="auto",
        attached_files=[("attached_files", ("memo.pdf", PDF_BYTES, "application/pdf"))],
    )
    assert response.status_code == 200, response.text
    await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=response.json()["message_id"]
    )

    prompt = fake_agent.main_turn_prompts()[-1]
    noted_path = Path(prompt["text"].split("memo.pdf is available at ")[1].split()[0])
    assert noted_path.parent == (
        Path(workspace.workspace_path).resolve() / ".agentrove-attachments"
    )
    assert noted_path.read_bytes() == PDF_BYTES


async def test_queued_attachment_notes_follow_the_stored_path(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    endpoint_cache: EndpointCache,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    queue = QueueService(endpoint_cache.store)
    for folder, filename in (("pdfs", "old.pdf"), ("attachments/pdfs", "new.pdf")):
        await queue.add_message(
            chat["id"],
            QueuedMessageBase(
                content=f"read {filename}", device_ids=frozenset(), model_id="sonnet"
            ),
            [
                {
                    "file_url": "/api/v1/attachments/temp/preview",
                    "file_path": f"temp/{workspace.user_id}/{folder}/{filename}",
                    "file_type": "pdf",
                    "filename": filename,
                }
            ],
        )

    await run_chat_turn(client, headers, chat["id"], "first")
    async with asyncio.timeout(10):
        while len(fake_agent.main_turn_prompts()) < 3:
            await asyncio.sleep(0.05)
    await wait_for_latest_assistant(client, headers, chat["id"])

    _, old_prompt, new_prompt = fake_agent.main_turn_prompts()
    root = Path(workspace.workspace_path).resolve()
    assert f"old.pdf is available at {root}/old.pdf\n" in old_prompt["text"]
    assert (
        f"new.pdf is available at {root}/.agentrove-attachments/new.pdf\n"
        in new_prompt["text"]
    )


@pytest.mark.parametrize(
    "option_id,expect_permission_mode,expect_status",
    [
        ("acceptEdits", "acceptEdits", "tool_completed"),
        ("reject-once", None, "tool_completed"),
        ("plan", "plan", "tool_failed"),
        ("", None, "tool_failed"),
    ],
)
async def test_chat_permission_response_flow(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    endpoint_cache: EndpointCache,
    option_id: str,
    expect_permission_mode: str | None,
    expect_status: str,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_PERMISSION} edit it",
    )
    message_id = send_response.json()["message_id"]

    permission_event = await wait_for_message_event(
        message_id=message_id, event_type="permission_request"
    )
    payload = permission_event["render_payload"]
    request_id = payload["request_id"]
    option_ids = {opt["option_id"] for opt in payload["data"]["options"]}
    assert option_ids == {"acceptEdits", "reject-once", "plan"}

    status_path = f"/api/v1/chat/chats/{chat['id']}/status"
    pending_status = await client.get(status_path, headers=headers)
    assert pending_status.status_code == 200, pending_status.text
    assert pending_status.json()["pending_permissions"] == [
        {
            "request_id": request_id,
            "tool_name": payload["tool_name"],
            "tool_input": payload["tool_input"],
            "options": payload["data"]["options"],
            "seq": permission_event["seq"],
        }
    ]

    channel = REDIS_KEY_USER_STREAMS_LIVE.format(user_id=workspace.user_id)
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(channel)
    respond = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/permissions/{request_id}/respond",
        data={"option_id": option_id},
        headers=headers,
    )
    assert respond.status_code == 200, respond.text
    assert respond.json() == {"success": True}
    dismissed = await wait_for_published_envelope(pubsub, "permission_dismissed")
    await pubsub.unsubscribe(channel)
    assert dismissed["payload"] == {"request_id": request_id}
    assert dismissed["seq"] > permission_event["seq"]

    # Responding twice must fail cleanly (no pending future left to resolve).
    respond_again = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/permissions/{request_id}/respond",
        data={"option_id": option_id},
        headers=headers,
    )
    assert respond_again.status_code == 404

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"
    resolved_status = await client.get(status_path, headers=headers)
    assert resolved_status.json()["pending_permissions"] == []

    tool = last_tool(message, "tool-permission")
    assert tool["status"] == expect_status.removeprefix("tool_")
    assert tool.get("permission_mode") == expect_permission_mode


@pytest.mark.parametrize(
    "action,content,expected_response",
    [
        (
            "accept",
            {"question_0": "Red"},
            {"action": "accept", "content": {"question_0": "Red"}},
        ),
        ("decline", None, {"action": "decline"}),
        ("cancel", None, {"action": "cancel"}),
    ],
)
async def test_chat_elicitation_response_flow(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    endpoint_cache: EndpointCache,
    action: str,
    content: dict[str, str] | None,
    expected_response: dict[str, Any],
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_ELICITATION} choose",
    )
    message_id = send_response.json()["message_id"]

    event = await wait_for_message_event(
        message_id=message_id, event_type="elicitation_request"
    )
    request_id = event["render_payload"]["request_id"]
    channel = REDIS_KEY_USER_STREAMS_LIVE.format(user_id=workspace.user_id)
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(channel)
    response = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/elicitation/{request_id}/respond",
        json={"request_id": request_id, "action": action, "content": content},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"success": True}
    dismissed = await wait_for_published_envelope(pubsub, "elicitation_dismissed")
    await pubsub.unsubscribe(channel)
    assert dismissed["payload"] == {"request_id": request_id}
    assert dismissed["seq"] > event["seq"]

    response_again = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/elicitation/{request_id}/respond",
        json={"request_id": request_id, "action": action, "content": content},
        headers=headers,
    )
    assert response_again.status_code == 404

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"
    assert expected_response in [
        event["response"] for event in fake_agent.events_of("elicitation_response")
    ]


async def test_chat_elicitation_request_is_published_and_hydrated_until_answered(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    endpoint_cache: EndpointCache,
) -> None:
    headers, workspace = auth_workspace
    channel = REDIS_KEY_USER_STREAMS_LIVE.format(user_id=workspace.user_id)
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(channel)
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_ELICITATION} choose",
    )
    message_id = send_response.json()["message_id"]

    event = await wait_for_message_event(
        message_id=message_id, event_type="elicitation_request"
    )
    initialize = fake_agent.events_of("initialize")[-1]
    assert initialize["client_capabilities"]["elicitation"] == {"form": {}}
    payload = event["render_payload"]
    request_id = payload["request_id"]
    assert payload["data"] == {
        "message": "Choose a color",
        "tool_call_id": "tool-elicitation",
        "requested_schema": ELICITATION_REQUESTED_SCHEMA,
    }

    live_payload = None
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        published = await pubsub.get_message(timeout=0.25)
        if published is None:
            continue
        envelope = json.loads(published["data"])
        if envelope["kind"] == "elicitation_request":
            live_payload = envelope["payload"]
            break
    await pubsub.unsubscribe(channel)
    assert live_payload == payload

    # A turn blocked on the user outlives the idle reaper.
    await session_registry.close_idle_sessions(ttl_seconds=0)
    status_path = f"/api/v1/chat/chats/{chat['id']}/status"
    pending_status = await client.get(status_path, headers=headers)
    assert pending_status.status_code == 200, pending_status.text
    assert pending_status.json()["pending_elicitations"] == [
        {"request_id": request_id, **payload["data"]}
    ]

    response = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/elicitation/{request_id}/respond",
        json={"request_id": request_id, "action": "decline", "content": None},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    resolved_status = await client.get(status_path, headers=headers)
    assert resolved_status.json()["pending_elicitations"] == []
    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"


async def test_chat_cancel_pending_elicitation_returns_cancel_and_dismisses(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    endpoint_cache: EndpointCache,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_ELICITATION} choose",
    )
    message_id = send_response.json()["message_id"]
    event = await wait_for_message_event(
        message_id=message_id, event_type="elicitation_request"
    )
    request_id = event["render_payload"]["request_id"]

    channel = REDIS_KEY_USER_STREAMS_LIVE.format(user_id=workspace.user_id)
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(channel)

    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat['id']}/stream", headers=headers
    )
    assert cancel_response.status_code == 204

    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        responses = fake_agent.events_of("elicitation_response")
        if responses:
            break
        await asyncio.sleep(0.05)
    else:
        raise AssertionError("fake agent never received elicitation cancel response")
    assert responses[-1]["response"] == {"action": "cancel"}

    dismissed_payload = None
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        message = await pubsub.get_message(timeout=0.25)
        if message is None:
            continue
        envelope = json.loads(message["data"])
        if envelope["kind"] == "elicitation_dismissed":
            dismissed_payload = envelope["payload"]
            break
    assert dismissed_payload == {"request_id": request_id}
    await pubsub.unsubscribe(channel)
    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "interrupted"


async def test_concurrent_elicitations_share_tool_id_but_resolve_independently(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_CONCURRENT_ELICITATIONS} choose",
    )
    message_id = send_response.json()["message_id"]

    deadline = time.monotonic() + 10.0
    elicitation_events: list[dict[str, Any]] = []
    while time.monotonic() < deadline:
        elicitation_events = [
            event
            for event in await read_message_events(message_id)
            if event["event_type"] == "elicitation_request"
        ]
        if len(elicitation_events) == 2:
            break
        await asyncio.sleep(0.05)
    else:
        raise AssertionError("two concurrent elicitation requests never arrived")

    payloads = [event["render_payload"] for event in elicitation_events]
    first_id = payloads[0]["request_id"]
    second_id = payloads[1]["request_id"]
    assert first_id != second_id
    assert [payload["data"]["message"] for payload in payloads] == [
        "First question",
        "Second question",
    ]
    assert {payload["data"]["tool_call_id"] for payload in payloads} == {
        "tool-concurrent-elicitations"
    }

    status_response = await client.get(
        f"/api/v1/chat/chats/{chat['id']}/status", headers=headers
    )
    assert status_response.status_code == 200, status_response.text
    assert status_response.json()["pending_elicitations"] == [
        {"request_id": payload["request_id"], **payload["data"]} for payload in payloads
    ]

    second_response = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/elicitation/{second_id}/respond",
        json={
            "request_id": second_id,
            "action": "accept",
            "content": {"question_0": "Blue"},
        },
        headers=headers,
    )
    assert second_response.status_code == 200, second_response.text

    middle_status = await client.get(
        f"/api/v1/chat/chats/{chat['id']}/status", headers=headers
    )
    assert middle_status.status_code == 200, middle_status.text
    assert middle_status.json()["pending_elicitations"] == [
        {"request_id": first_id, **payloads[0]["data"]}
    ]

    first_response = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/elicitation/{first_id}/respond",
        json={
            "request_id": first_id,
            "action": "accept",
            "content": {"question_0": "Red"},
        },
        headers=headers,
    )
    assert first_response.status_code == 200, first_response.text
    await wait_for_message(client, headers, chat_id=chat["id"], message_id=message_id)

    assert [
        {"action": "accept", "content": {"question_0": "Red"}},
        {"action": "accept", "content": {"question_0": "Blue"}},
    ] in [
        event["responses"]
        for event in fake_agent.events_of("concurrent_elicitation_responses")
    ]


@pytest.mark.parametrize(
    "option_id,expect_response",
    [
        ("Red", {"outcome": "accepted", "answers": {"Pick a color": "Red"}}),
        ("", {"outcome": "skip_interview"}),
    ],
)
async def test_chat_ask_user_question_flow(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    option_id: str,
    expect_response: dict[str, Any],
) -> None:
    # Grok ask_user_question ext → permission_request; answer is the response.
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="grok:grok-4.5")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="grok:grok-4.5",
        prompt=f"{MARKER_ASK_USER_QUESTION} choose",
    )
    message_id = send_response.json()["message_id"]

    question_event = await wait_for_message_event(
        message_id=message_id, event_type="permission_request"
    )
    payload = question_event["render_payload"]
    assert payload["tool_name"] == "AskUserQuestion"
    assert payload["tool_input"] == {"question": "Pick a color"}
    # Request ids are suffixed per question so they can't collide with the
    # tool_call_id-keyed permission requests.
    assert payload["request_id"] == "tool-ask-user:q0"
    assert [opt["option_id"] for opt in payload["data"]["options"]] == ["Red", "Blue"]

    respond = await client.post(
        f"/api/v1/chat/chats/{chat['id']}/permissions/{payload['request_id']}/respond",
        data={"option_id": option_id},
        headers=headers,
    )
    assert respond.status_code == 200, respond.text

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "completed"

    # Tool raw_output is the client's ext response; skip fake-agent log (title-gen noise).
    tool = last_tool(message, "tool-ask-user")
    assert tool["status"] == "completed"
    assert tool["result"] == expect_response


async def test_chat_cancel_marks_message_interrupted(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    send_response = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="sonnet",
        prompt=f"{MARKER_CANCEL} run long task",
    )
    message_id = send_response.json()["message_id"]

    # Cancel only once the agent is blocked mid-turn, not before the turn starts.
    await wait_for_message_event(message_id=message_id, event_type="tool_started")

    cancel_response = await client.delete(
        f"/api/v1/chat/chats/{chat['id']}/stream", headers=headers
    )
    assert cancel_response.status_code == 204

    message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=message_id
    )
    assert message["stream_status"] == "interrupted"


async def test_chat_resume_after_session_eviction_mutes_replayed_history(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    first = await send_message(
        client, headers, chat_id=chat["id"], model_id="sonnet", prompt="first turn"
    )
    first_message_id = first.json()["message_id"]
    first_result = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=first_message_id
    )
    assert first_result["stream_status"] == "completed"

    chat_detail = await client.get(f"/api/v1/chat/chats/{chat['id']}", headers=headers)
    assert chat_detail.status_code == 200
    assert chat_detail.json()["session_agent_kind"] == "claude"
    # session_id isn't exposed on the Chat API schema; read it off the prompt.
    session_id = fake_agent.main_turn_prompts()[-1]["session_id"]

    await session_registry.close_idle_sessions(ttl_seconds=0)
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "load_session_replay")

    second = await send_message(
        client, headers, chat_id=chat["id"], model_id="sonnet", prompt="second turn"
    )
    second_message_id = second.json()["message_id"]
    second_result = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=second_message_id
    )
    assert second_result["stream_status"] == "completed"

    load_sessions = fake_agent.events_of("load_session")
    assert load_sessions
    assert load_sessions[-1]["session_id"] == session_id

    all_text = "".join(
        e.get("text", "")
        for e in second_result["content_render"]["events"]
        if e["type"] == "assistant_text"
    )
    assert "REPLAYED_HISTORY_SHOULD_BE_MUTED" not in all_text
    assert DEFAULT_TURN_TEXT in all_text


async def test_chat_provider_switch_hands_off_context(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    async def run_turn(
        model_id: str, permission_mode: str, prompt: str
    ) -> dict[str, Any]:
        response = await send_message(
            client,
            headers,
            chat_id=chat["id"],
            model_id=model_id,
            prompt=prompt,
            permission_mode=permission_mode,
        )
        message = await wait_for_message(
            client,
            headers,
            chat_id=chat["id"],
            message_id=response.json()["message_id"],
        )
        assert message["stream_status"] == "completed"
        return fake_agent.main_turn_prompts()[-1]

    claude = await run_turn("sonnet", "default", "claude one")
    codex = await run_turn("gpt-5.4", "auto", "codex two")
    assert codex["session_id"] != claude["session_id"]
    assert "<previous_conversation>" in codex["text"]
    assert "claude one" in codex["text"]

    # Back on Claude: resume its own session and replay only Codex's turn.
    claude_again = await run_turn("sonnet", "default", "claude three")
    assert claude_again["session_id"] == claude["session_id"]
    assert (
        fake_agent.events_of("load_session")[-1]["session_id"] == claude["session_id"]
    )
    assert "codex two" in claude_again["text"]
    assert "claude one" not in claude_again["text"]

    same_kind = await run_turn("sonnet", "default", "claude four")
    assert "<previous_conversation>" not in same_kind["text"]

    # A tool-only cancel isn't proof of delivery, so Codex's next turn still
    # carries the Claude turns since its last settled reply.
    cancelled = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="gpt-5.4",
        prompt=f"{MARKER_CANCEL} codex cancelled",
        permission_mode="auto",
    )
    assert cancelled.status_code == 200, cancelled.text
    cancelled_id = cancelled.json()["message_id"]
    await wait_for_message_event(message_id=cancelled_id, event_type="tool_started")
    await client.delete(f"/api/v1/chat/chats/{chat['id']}/stream", headers=headers)
    interrupted = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=cancelled_id
    )
    assert interrupted["stream_status"] == "interrupted"
    after_cancel = await run_turn("gpt-5.4", "auto", "codex after cancel")
    assert after_cancel["session_id"] == codex["session_id"]
    assert "claude four" in after_cancel["text"]

    # Codex lost its session: fall back to a fresh one with the whole history.
    await run_turn("sonnet", "default", "claude five")
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "load_session_missing")
    fallback = await run_turn("gpt-5.4", "auto", "codex five")
    assert fallback["session_id"] not in (codex["session_id"], claude["session_id"])
    assert "claude one" in fallback["text"]
    assert "claude four" in fallback["text"]

    # The slash guard must also see a transcript the stale-session fallback adds.
    await session_registry.terminate(chat["id"])
    stale_slash = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="gpt-5.4",
        prompt="/review",
        permission_mode="auto",
    )
    stale_slash_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=stale_slash.json()["message_id"]
    )
    assert stale_slash_message["stream_status"] == "failed"
    assert "Send a regular message first" in stale_slash_message["content_text"]

    # A slash command can't carry the transcript, so it must not become the anchor.
    slash = await send_message(
        client, headers, chat_id=chat["id"], model_id="sonnet", prompt="/review"
    )
    slash_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=slash.json()["message_id"]
    )
    assert slash_message["stream_status"] == "failed"
    assert "Send a regular message first" in slash_message["content_text"]


@pytest.mark.parametrize("scenario", ["model_error", "config_error"])
async def test_chat_model_and_permission_mode_errors_fail(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    scenario: str,
) -> None:
    monkeypatch.setenv("FAKE_ACP_SCENARIO", scenario)
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="gpt-5.4")

    first = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="gpt-5.4",
        prompt="first turn",
        permission_mode="auto",
    )
    assert first.status_code == 200, first.text
    first_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=first.json()["message_id"]
    )
    assert first_message["stream_status"] == "failed"
    if scenario == "model_error":
        assert "rejected model `gpt-5.4`" in first_message["content_text"]
    else:
        assert fake_agent.events_of("set_session_mode")[-1]["mode_id"] == "agent"
    assert fake_agent.main_turn_prompts() == []


async def test_codex_resume_turns_off_restored_fast_mode(
    tmp_path: Path, fake_agent: FakeAgentHandle, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "load_session_fast_mode_on")
    config = AcpSessionConfig(
        sandbox_id="",
        sandbox_provider=SandboxProviderType.HOST,
        cwd="",
        user_id="user",
        device_ids=frozenset(),
        mcp_session_id="session",
        agent_kind=AgentKind.CODEX,
        permission_mode="",
        resume_session_id="codex-thread",
        workspace_path=str(tmp_path),
    )

    session = await AcpSession.create(config)
    await session.close()

    assert {"config_id": "fast-mode", "value": "off"} in [
        {"config_id": e["config_id"], "value": e["value"]}
        for e in fake_agent.events_of("set_config_option")
    ]


async def test_chat_recovers_on_next_turn_after_rejected_model(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "model_error")
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="gpt-5.4")

    failed = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="gpt-5.4",
        prompt="first turn",
        permission_mode="auto",
    )
    failed_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=failed.json()["message_id"]
    )
    assert failed_message["stream_status"] == "failed"

    monkeypatch.delenv("FAKE_ACP_SCENARIO")
    recovered = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="gpt-5.6-luna",
        prompt="second turn",
        permission_mode="auto",
    )
    recovered_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=recovered.json()["message_id"]
    )
    assert recovered_message["stream_status"] == "completed"
    set_models = [
        event["value"]
        for event in fake_agent.events_of("set_config_option")
        if event["config_id"] == "model"
    ]
    assert "gpt-5.6-luna" in set_models


async def test_copilot_mid_session_model_switch_reapplies_supported_effort(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="copilot:grok-4.5")

    first = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="copilot:grok-4.5",
        prompt="first turn",
        permission_mode="agent",
        thinking_mode="high",
    )
    first_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=first.json()["message_id"]
    )
    assert first_message["stream_status"] == "completed"

    event_count = len(fake_agent.events())
    second = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id="copilot:claude-opus-5",
        prompt="second turn",
        permission_mode="agent",
        thinking_mode="high",
    )
    second_message = await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=second.json()["message_id"]
    )
    assert second_message["stream_status"] == "completed"

    switch_events = fake_agent.events()[event_count:]
    assert not any(
        event["event"] in {"new_session", "load_session"} for event in switch_events
    )
    switch_calls = [
        event for event in switch_events if event["event"] == "set_config_option"
    ]
    assert [(event["config_id"], event["value"]) for event in switch_calls] == [
        ("model", "claude-opus-5"),
        ("reasoning_effort", "high"),
    ]

    no_dial_chat = await create_chat(
        client, headers, workspace, model_id="copilot:auto"
    )
    no_dial_first = await send_message(
        client,
        headers,
        chat_id=no_dial_chat["id"],
        model_id="copilot:auto",
        prompt="first no-dial turn",
        permission_mode="agent",
        thinking_mode="high",
    )
    no_dial_first_message = await wait_for_message(
        client,
        headers,
        chat_id=no_dial_chat["id"],
        message_id=no_dial_first.json()["message_id"],
    )
    assert no_dial_first_message["stream_status"] == "completed"

    event_count = len(fake_agent.events())
    no_dial_second = await send_message(
        client,
        headers,
        chat_id=no_dial_chat["id"],
        model_id="copilot:claude-haiku-4.5",
        prompt="second no-dial turn",
        permission_mode="agent",
        thinking_mode="high",
    )
    no_dial_second_message = await wait_for_message(
        client,
        headers,
        chat_id=no_dial_chat["id"],
        message_id=no_dial_second.json()["message_id"],
    )
    assert no_dial_second_message["stream_status"] == "completed"

    no_dial_switch_events = fake_agent.events()[event_count:]
    assert not any(
        event["event"] in {"new_session", "load_session"}
        for event in no_dial_switch_events
    )
    no_dial_switch_calls = [
        event
        for event in no_dial_switch_events
        if event["event"] == "set_config_option"
    ]
    assert [(event["config_id"], event["value"]) for event in no_dial_switch_calls] == [
        ("model", "claude-haiku-4.5")
    ]


async def test_turn_routes_inherit_settings_only_when_asked(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    detail_url = f"/api/v1/chat/chats/{chat['id']}"
    chat_turn = {"prompt": "again", "chat_id": chat["id"]}
    first = await client.post(
        "/api/v1/chat/chat",
        data={
            **chat_turn,
            "model_id": "sonnet",
            "thinking_mode": "low",
            "selected_persona_name": "Bugbot",
        },
        headers=headers,
    )
    assert first.status_code == 200, first.text

    for url, data in (
        ("/api/v1/chat/chat", chat_turn),
        (f"{detail_url}/queue", {"content": "again"}),
    ):
        await wait_for_latest_assistant(client, headers, chat["id"])
        for flag in ("false", "true"):
            missing = await client.post(
                url, data={**data, "inherit_turn_settings": flag}, headers=headers
            )
            assert missing.status_code == 422, missing.text
            assert missing.json()["detail"][0]["loc"] == ["body", "model_id"]

        inherited = await client.post(
            url,
            data={**data, "model_id": "sonnet", "inherit_turn_settings": "true"},
            headers=headers,
        )
        assert inherited.is_success, inherited.text
        await wait_for_latest_assistant(client, headers, chat["id"])
        body = (await client.get(detail_url, headers=headers)).json()
        assert (body["last_thinking_mode"], body["last_persona_name"]) == (
            "low",
            "Bugbot",
        )

    plain = await client.post(
        "/api/v1/chat/chat", data={**chat_turn, "model_id": "sonnet"}, headers=headers
    )
    assert plain.status_code == 200, plain.text
    await wait_for_latest_assistant(client, headers, chat["id"])
    body = (await client.get(detail_url, headers=headers)).json()
    assert (body["last_thinking_mode"], body["last_persona_name"]) == (
        None,
        DEFAULT_PERSONA_NAME,
    )


@pytest.mark.parametrize(
    "delete_path",
    [
        "/api/v1/chat/chats/{chat_id}",
        "/api/v1/chat/chats/all",
        "/api/v1/workspaces/{workspace_id}",
    ],
)
async def test_deleting_a_chat_tombstones_it_clears_its_queue_and_ends_its_session(
    client: httpx.AsyncClient,
    db_session: AsyncSession,
    fake_agent: FakeAgentHandle,
    auth_workspace: tuple[dict[str, str], Workspace],
    endpoint_cache: EndpointCache,
    delete_path: str,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    turn = await send_message(
        client, headers, chat_id=chat["id"], model_id="sonnet", prompt="hello"
    )
    assert turn.status_code == 200, turn.text
    await wait_for_message(
        client, headers, chat_id=chat["id"], message_id=turn.json()["message_id"]
    )
    session = session_registry._sessions[chat["id"]]
    queue_key = REDIS_KEY_CHAT_QUEUE.format(queue_id=chat["id"])
    await QueueService(endpoint_cache.store).add_message(
        chat["id"],
        QueuedMessageBase(content="queued", device_ids=frozenset(), model_id="sonnet"),
    )
    assert session.acp_session.is_alive()
    assert await endpoint_cache.store.get(queue_key) is not None

    response = await client.delete(
        delete_path.format(chat_id=chat["id"], workspace_id=workspace.id),
        headers=headers,
    )
    await asyncio.gather(
        *[
            task
            for task in asyncio.all_tasks()
            if task.get_coro().__qualname__ in DELETE_CLEANUP_TASKS
        ]
    )

    assert response.status_code == 204, response.text
    chat_id = UUID(chat["id"])
    chat_deleted_at = await db_session.scalar(
        select(Chat.deleted_at).where(Chat.id == chat_id)
    )
    message_deleted_at = (
        await db_session.scalars(
            select(Message.deleted_at).where(Message.chat_id == chat_id)
        )
    ).all()
    assert chat_deleted_at is not None
    assert message_deleted_at
    assert None not in message_deleted_at
    assert await endpoint_cache.store.get(queue_key) is None
    assert chat["id"] not in session_registry._sessions
    assert not session.acp_session.is_alive()


def mentions_advertised_commands(message: dict[str, Any]) -> bool:
    return "Review the current changes" in json.dumps(message["content_render"])


async def test_commands_advertised_before_new_session_returns_are_stored(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    endpoint_cache: EndpointCache,
) -> None:
    headers, workspace = auth_workspace
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "commands_before_new_session")
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    channel = REDIS_KEY_USER_CHATS_LIVE.format(user_id=workspace.user_id)
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(channel)

    message = await run_chat_turn(client, headers, chat["id"], "first")

    assert await wait_for_published_envelope(pubsub, "slash_commands_updated") == {
        "kind": "slash_commands_updated",
        "workspace_id": str(workspace.id),
        "agent_kind": "claude",
    }
    await pubsub.unsubscribe(channel)
    assert message["stream_status"] == "completed"
    assert not mentions_advertised_commands(message)
    response = await client.get(
        f"/api/v1/workspaces/{workspace.id}/resources", headers=headers
    )
    assert response.json()["builtin_slash_commands"]["claude"] == [
        {
            "value": "/review",
            "label": "review",
            "description": "Review the current changes",
            "hint": "[focus]",
        },
        {
            "value": "/compact",
            "label": "compact",
            "description": "Compact the conversation",
            "hint": None,
        },
    ]


async def test_commands_advertised_during_a_muted_load_are_stored(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, chat["id"], "first")
    assert await advertised_names(client, headers, workspace.id) == []

    await session_registry.close_idle_sessions(ttl_seconds=0)
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "commands_during_load")
    message = await run_chat_turn(client, headers, chat["id"], "second")

    assert fake_agent.events_of("load_session")
    assert message["stream_status"] == "completed"
    assert not mentions_advertised_commands(message)
    assert await advertised_names(client, headers, workspace.id) == [
        "/review",
        "/compact",
    ]


async def test_commands_tagged_with_another_session_id_are_not_stored(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "commands_waves")
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    await run_chat_turn(client, headers, chat["id"], "first")

    assert await advertised_names(client, headers, workspace.id) == [
        "/review",
        "/compact",
        "/init",
    ]


async def test_a_session_that_fails_to_start_stores_no_commands(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "commands_then_crash_new_session")
    chat = await create_chat(client, headers, workspace, model_id="sonnet")

    message = await run_chat_turn(client, headers, chat["id"], "first")

    assert message["stream_status"] == "failed"
    assert fake_agent.events_of("new_session")
    assert await advertised_names(client, headers, workspace.id) == []
    await slash_command_store.reset()
    assert slash_command_store.get(workspace.id, AgentKind.CLAUDE) == []


async def test_one_shot_and_fork_sessions_store_no_commands(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, workspace = auth_workspace
    source = await create_chat(client, headers, workspace, model_id="sonnet")
    await run_chat_turn(client, headers, source["id"], "source turn")
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "commands_before_new_session")

    enhanced = await enhance_prompt(client, headers, prompt="hi", model_id="sonnet")
    forked = await fork_chat(client, headers, source["id"])

    assert enhanced.status_code == 200, enhanced.text
    assert forked.status_code == 201, forked.text
    assert fake_agent.events_of("fork_session")
    assert await advertised_names(client, headers, workspace.id) == []


async def test_host_session_without_agent_binary_names_the_binary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(tmp_path))
    config = AcpSessionConfig(
        sandbox_id="",
        sandbox_provider=SandboxProviderType.HOST,
        cwd="",
        user_id="user",
        device_ids=frozenset(),
        mcp_session_id="session",
        workspace_path=str(tmp_path),
    )

    with pytest.raises(AgentException) as exc_info:
        await AcpSession.create(config)

    assert exc_info.value.message == (
        "claude-agent-acp is required for claude host-mode sessions. "
        "Install it and restart Agentrove."
    )


async def test_chat_remembers_fast_mode_for_direct_and_queued_turns(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
) -> None:
    headers, workspace = auth_workspace
    chat = await create_chat(client, headers, workspace, model_id="gpt-5.4")
    detail = f"/api/v1/chat/chats/{chat['id']}"
    assert (await client.get(detail, headers=headers)).json()["last_fast_mode"] is False
    for url, data, enabled in (
        ("/api/v1/chat/chat", {"chat_id": chat["id"], "prompt": "one"}, True),
        (f"{detail}/queue", {"content": "two"}, False),
    ):
        result = await client.post(
            url,
            headers=headers,
            data={
                **data,
                "model_id": "gpt-5.4",
                "permission_mode": "auto",
                "fast_mode": str(enabled).lower(),
            },
        )
        assert result.is_success, result.text
        await wait_for_latest_assistant(client, headers, chat["id"])
        body = (await client.get(detail, headers=headers)).json()
        assert body["last_fast_mode"] is enabled
