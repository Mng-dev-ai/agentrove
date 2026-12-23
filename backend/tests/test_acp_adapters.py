import asyncio
import json
from pathlib import Path
from typing import Any, get_args

import pytest
from acp.connection import StreamDirection
from acp.connection import StreamEvent as AcpStreamEvent
from acp.schema import (
    ContentToolCallContent,
    PermissionOption,
    TextContentBlock,
    ToolCallProgress,
    ToolCallStart,
    ToolCallUpdate,
)

from app.models.types import AgentKind, PermissionMode
from app.services.acp.adapters import (
    AGENT_ADAPTERS,
    CHANNEL_MCP_PERMISSION_MODES,
    UNATTENDED_PERMISSION_MODE,
    UNSPECIFIED_PERMISSION_MODE,
)
from app.services.acp.client import AcpClientHandler
from app.services.streaming.types import ToolPayload


# The frontend's Vitest holds its own mode table to the same file.
FRONTEND_PERMISSION_MODES = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "src"
    / "test"
    / "agentPermissionModes.json"
)
STORED_ONLY_PERMISSION_MODES = {"ask"}
# The frontend's Vitest renders each row's expected tool with its card.
FRONTEND_TOOL_CALLS = (
    Path(__file__).resolve().parents[2] / "frontend" / "src" / "test" / "toolCalls.json"
)
RECORDED_TOOL_CALLS = [
    row for row in json.loads(FRONTEND_TOOL_CALLS.read_text()) if "frames" in row
]
NORMALIZED_TOOL_FIELDS = ("name", "title", "input", "path", "result", "images")


@pytest.mark.parametrize(
    "agent_kind,frame,expected",
    [
        pytest.param(
            AgentKind.CODEX,
            {
                "_meta": {"is_mcp_tool_call": True},
                "rawInput": {
                    "server": "agentrove",
                    "tool": "list_chats",
                    "arguments": {"limit": 5},
                },
            },
            ("mcp__agentrove__list_chats", {"limit": 5}),
            id="codex-mcp",
        ),
        pytest.param(
            AgentKind.CODEX,
            {"kind": "read", "rawInput": {"path": "app.py"}},
            None,
            id="codex-native",
        ),
        pytest.param(
            AgentKind.GROK,
            {
                "_meta": {"x.ai/tool": {"name": "use_tool"}},
                "rawInput": {
                    "tool_name": "agentrove__list_chats",
                    "tool_input": {"limit": 5},
                },
            },
            ("mcp__agentrove__list_chats", {"limit": 5}),
            id="grok-mcp",
        ),
        pytest.param(
            AgentKind.GROK,
            {
                "_meta": {"x.ai/tool": {"name": "read_file"}},
                "rawInput": '{"path": "app.py"}',
            },
            ("read_file", {"path": "app.py"}),
            id="grok-native",
        ),
        pytest.param(AgentKind.GROK, {"kind": "search"}, None, id="grok-web-search"),
        pytest.param(
            AgentKind.ANTIGRAVITY,
            {"title": "Which database?"},
            ("ask_question", {"question": "Which database?"}),
            id="antigravity-question",
        ),
        pytest.param(
            AgentKind.ANTIGRAVITY,
            {"kind": "read", "title": "Reading app.py"},
            None,
            id="antigravity-native",
        ),
    ],
)
def test_adapter_normalizes_its_own_tool_call_envelopes(
    agent_kind: AgentKind,
    frame: dict[str, Any],
    expected: tuple[str, dict[str, Any]] | None,
) -> None:
    tool_call = ToolCallStart.model_validate(
        {"sessionUpdate": "tool_call", "toolCallId": "tool-1", "title": "", **frame}
    )

    assert AGENT_ADAPTERS[agent_kind].normalize_tool_call(tool_call) == expected


def test_claude_meta_is_read_only_by_the_claude_adapter() -> None:
    update = ToolCallProgress.model_validate(
        {
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tool-1",
            "rawOutput": "raw",
            "_meta": {
                "claudeCode": {
                    "toolName": "Read",
                    "parentToolUseId": "parent-1",
                    "toolResponse": {"lines": 42},
                }
            },
        }
    )

    assert [
        (
            adapter.meta_tool_name(update),
            adapter.parent_tool_id(update),
            adapter.extract_tool_result(update),
        )
        for adapter in (
            AGENT_ADAPTERS[AgentKind.CLAUDE],
            AGENT_ADAPTERS[AgentKind.CODEX],
        )
    ] == [("Read", "parent-1", {"lines": 42}), (None, None, "raw")]


def test_opencode_adapter_names_tools_from_the_wire_and_reshapes_results() -> None:
    opencode = AGENT_ADAPTERS[AgentKind.OPENCODE]
    update = ToolCallProgress(
        session_update="tool_call_update",
        tool_call_id="tool-1",
        raw_output={"metadata": {"truncated": False}},
        content=[
            ContentToolCallContent(
                type="content", content=TextContentBlock(type="text", text="done")
            )
        ],
    )

    assert [
        opencode.wire_tool_name(tool_call)
        for tool_call in ({"name": "Bash"}, {"name": "todowrite"}, {"name": ""}, {})
    ] == ["shell", "todowrite", None, None]
    assert AGENT_ADAPTERS[AgentKind.CODEX].wire_tool_name({"name": "Bash"}) is None
    assert opencode.extract_tool_result(update) == {
        "output": "done",
        "metadata": {"truncated": False},
    }
    assert AGENT_ADAPTERS[AgentKind.CODEX].extract_tool_result(update) == {
        "metadata": {"truncated": False}
    }


def test_grok_adapter_prefers_the_content_text_of_a_failed_tool() -> None:
    update = ToolCallProgress(
        session_update="tool_call_update",
        tool_call_id="tool-1",
        status="failed",
        raw_output={"type": "FileNotFound"},
        content=[
            ContentToolCallContent(
                type="content",
                content=TextContentBlock(type="text", text="app.py not found"),
            )
        ],
    )

    assert AGENT_ADAPTERS[AgentKind.GROK].extract_tool_error(update) == (
        "app.py not found"
    )
    assert AGENT_ADAPTERS[AgentKind.CODEX].extract_tool_error(update) == str(
        {"type": "FileNotFound"}
    )


def test_grok_adapter_replaces_malformed_utf8_in_grep_output() -> None:
    update = ToolCallProgress(
        session_update="tool_call_update",
        tool_call_id="tool-1",
        status="completed",
        raw_output={
            "type": "GrepSearch",
            "stdout": [0xFF, 0x61],
            "stderr": [0xFF, 0x62],
        },
    )

    assert AGENT_ADAPTERS[AgentKind.GROK].extract_tool_result(update) == {
        "type": "GrepSearch",
        "stdout": "�a",
        "stderr": "�b",
    }


def test_adapter_lifecycle_hooks_per_agent() -> None:
    assert {
        agent_kind: (
            adapter.needs_instructions_file(True),
            adapter.needs_instructions_file(False),
        )
        for agent_kind, adapter in AGENT_ADAPTERS.items()
    } == {
        **dict.fromkeys(AgentKind, (False, False)),
        AgentKind.CODEX: (True, False),
        AgentKind.OPENCODE: (False, True),
    }
    modes = ("auto", "always-approve", "plan")
    assert [AGENT_ADAPTERS[AgentKind.GROK].wire_mode_id(mode) for mode in modes] == [
        "default",
        "default",
        "plan",
    ]
    assert [AGENT_ADAPTERS[AgentKind.CODEX].wire_mode_id(mode) for mode in modes] == [
        "auto",
        "always-approve",
        "plan",
    ]
    antigravity_modes = ("default", "accept-edits", "auto", "plan", "bypassPermissions")
    assert [
        AGENT_ADAPTERS[AgentKind.ANTIGRAVITY].wire_mode_id(mode)
        for mode in antigravity_modes
    ] == ["default", "accept-edits", "auto", "plan", "default"]


def test_adapter_image_read_path_uses_the_agents_input_key() -> None:
    tools = [
        ToolPayload(name="read", input={"path": "shot.PNG"}),
        ToolPayload(name="read", input={"file_path": "shot.png"}),
        ToolPayload(name="read", input={"path": "notes.txt"}),
        ToolPayload(name="edit", input={"path": "shot.png"}),
        ToolPayload(name="read", input=None),
    ]

    assert {
        agent_kind: [AGENT_ADAPTERS[agent_kind].image_read_path(tool) for tool in tools]
        for agent_kind in (AgentKind.CODEX, AgentKind.ANTIGRAVITY, AgentKind.CLAUDE)
    } == {
        AgentKind.CODEX: ["shot.PNG", None, None, None, None],
        AgentKind.ANTIGRAVITY: [None, "shot.png", None, None, None],
        AgentKind.CLAUDE: [None] * 5,
    }


def test_grok_adapter_shapes_the_question_response() -> None:
    grok = AGENT_ADAPTERS[AgentKind.GROK]

    assert grok.question_response({"Which database?": "SQLite"}) == {
        "outcome": "accepted",
        "answers": {"Which database?": "SQLite"},
    }
    assert grok.question_response(None) == {"outcome": "skip_interview"}


def test_permission_mode_tables_hold_each_agents_own_modes() -> None:
    assert AGENT_ADAPTERS.keys() == set(AgentKind)
    for table in (UNSPECIFIED_PERMISSION_MODE, UNATTENDED_PERMISSION_MODE):
        assert table.keys() == set(AgentKind)
        for kind, mode in table.items():
            assert mode in AGENT_ADAPTERS[kind].session_modes
    assert CHANNEL_MCP_PERMISSION_MODES.keys() == set(AgentKind)
    for kind, modes in CHANNEL_MCP_PERMISSION_MODES.items():
        assert modes <= AGENT_ADAPTERS[kind].session_modes


def test_adapter_session_modes_are_the_permission_modes_both_sides_declare() -> None:
    by_kind = {
        kind.value: sorted(adapter.session_modes)
        for kind, adapter in AGENT_ADAPTERS.items()
    }

    assert {mode for modes in by_kind.values() for mode in modes} == set(
        get_args(PermissionMode)
    ) - STORED_ONLY_PERMISSION_MODES
    assert json.loads(FRONTEND_PERMISSION_MODES.read_text()) == by_kind


@pytest.mark.parametrize("row", RECORDED_TOOL_CALLS, ids=lambda row: row["id"])
def test_recorded_tool_call_frames_normalize_to_the_shared_fixture(
    row: dict[str, Any],
) -> None:
    handler = AcpClientHandler(AgentKind(row["agent_kind"]))
    for frame in row["frames"]:
        handler.observe_stream(
            AcpStreamEvent(direction=StreamDirection.INCOMING, message=frame)
        )

    tools = [event["tool"] for event in handler.take_unread_events() if "tool" in event]
    tool = tools[-1]
    assert tool["status"] == "completed"
    assert {
        field: tool[field] for field in NORMALIZED_TOOL_FIELDS if field in tool
    } == row["expected"]


def _session_update(tool_call_id: str, update: dict[str, Any]) -> AcpStreamEvent:
    return AcpStreamEvent(
        direction=StreamDirection.INCOMING,
        message={
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session",
                "update": {"toolCallId": tool_call_id, **update},
            },
        },
    )


@pytest.mark.parametrize("verdict", ["denied", "timedOut"])
def test_codex_guardian_review_that_blocks_an_action_keeps_its_verdict(
    verdict: str,
) -> None:
    handler = AcpClientHandler(AgentKind.CODEX)
    review_id = "guardian_assessment:review-1"
    started, blocked = (
        {
            "threadId": "thread-1",
            "turnId": "turn-1",
            "reviewId": "review-1",
            "review": {"status": status},
            "action": {"type": "command", "source": "shell", "command": "rm -rf x"},
        }
        for status in ("inProgress", verdict)
    )
    handler.observe_stream(
        _session_update(
            review_id,
            {
                "sessionUpdate": "tool_call",
                "kind": "think",
                "title": "Guardian Review",
                "status": "in_progress",
                "rawInput": started,
            },
        )
    )
    handler.observe_stream(
        _session_update(
            review_id,
            {
                "sessionUpdate": "tool_call_update",
                "status": "failed",
                "rawOutput": blocked,
            },
        )
    )

    event = handler.take_unread_events()[-1]
    assert event["type"] == "tool_failed"
    assert event["tool"]["input"] == started
    assert event["tool"].get("result") == blocked


def test_codex_terminal_output_deltas_join_into_the_completed_result() -> None:
    handler = AcpClientHandler(AgentKind.CODEX)
    started = {"sessionUpdate": "tool_call", "kind": "execute", "title": "run"}
    for event in (
        _session_update("exec-1", started),
        _session_update("exec-2", started),
        _session_update(
            "exec-1",
            {
                "sessionUpdate": "tool_call_update",
                "_meta": {"terminal_output_delta": {"data": "alpha\n"}},
            },
        ),
        _session_update(
            "exec-1",
            {
                "sessionUpdate": "tool_call_update",
                "_meta": {"terminal_output_delta": {"data": "beta\n"}},
            },
        ),
        _session_update(
            "exec-1",
            {
                "sessionUpdate": "tool_call_update",
                "status": "completed",
                "rawOutput": {"exit_code": 0},
            },
        ),
        _session_update(
            "exec-2", {"sessionUpdate": "tool_call_update", "status": "completed"}
        ),
    ):
        handler.observe_stream(event)

    completed = {
        event["tool"]["id"]: event["tool"]
        for event in handler.take_unread_events()
        if event["type"] == "tool_completed"
    }
    assert completed["exec-1"]["result"] == {"exit_code": 0, "stdout": "alpha\nbeta\n"}
    assert completed["exec-2"]["result"] is None


def test_codex_terminal_output_survives_a_completion_swept_by_finish() -> None:
    handler = AcpClientHandler(AgentKind.CODEX)
    handler.observe_stream(
        _session_update(
            "exec-1", {"sessionUpdate": "tool_call", "kind": "execute", "title": "run"}
        )
    )
    handler.observe_stream(
        _session_update(
            "exec-1",
            {
                "sessionUpdate": "tool_call_update",
                "_meta": {"terminal_output_delta": {"data": "hi\n"}},
            },
        )
    )

    handler.finish(prompt_completed=True)

    [completed] = [
        event["tool"]
        for event in handler.take_unread_events()
        if event["type"] == "tool_completed"
    ]
    assert completed["result"] == {"stdout": "hi\n"}


def test_finish_sweeps_a_completed_tool_like_a_terminal_update() -> None:
    handler = AcpClientHandler(AgentKind.OPENCODE)
    handler.observe_stream(
        _session_update(
            "call-1",
            {"sessionUpdate": "tool_call", "title": "ls", "name": "bash"},
        )
    )
    handler._resolved_permissions["call-1"] = "acceptEdits"

    handler.finish(prompt_completed=True)

    [completed] = [
        event["tool"]
        for event in handler.take_unread_events()
        if event["type"] == "tool_completed"
    ]
    assert completed["permission_mode"] == "acceptEdits"
    assert "call-1" not in handler._wire_tool_names


def test_finish_sweeps_an_interrupted_tool_like_a_terminal_update() -> None:
    handler = AcpClientHandler(AgentKind.OPENCODE)
    handler.observe_stream(
        _session_update(
            "call-1",
            {"sessionUpdate": "tool_call", "title": "ls", "name": "bash"},
        )
    )
    handler._resolved_permissions["call-1"] = "acceptEdits"
    handler._terminal_output["call-1"] = "partial\n"

    handler.finish(prompt_completed=False)

    [failed] = [
        event["tool"]
        for event in handler.take_unread_events()
        if event["type"] == "tool_failed"
    ]
    assert failed["permission_mode"] == "acceptEdits"
    assert failed["error"] == "Tool ended before a terminal ACP update arrived"
    assert "stdout" not in (failed.get("result") or {})
    assert "call-1" not in handler._wire_tool_names


def test_finish_forgets_wire_names_of_tools_that_never_started() -> None:
    handler = AcpClientHandler(AgentKind.OPENCODE)
    handler.observe_stream(
        AcpStreamEvent(
            direction=StreamDirection.INCOMING,
            message={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "session",
                    "toolCall": {"toolCallId": "call-1", "name": "bash"},
                    "options": [],
                },
            },
        )
    )
    assert handler._wire_tool_names == {"call-1": "shell"}

    handler.finish(prompt_completed=True)

    assert handler._wire_tool_names == {}


def test_codex_terminal_output_keeps_only_the_head_past_the_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("app.services.acp.client.TERMINAL_OUTPUT_LIMIT", 10)
    handler = AcpClientHandler(AgentKind.CODEX)
    handler.observe_stream(
        _session_update(
            "exec-1", {"sessionUpdate": "tool_call", "kind": "execute", "title": "run"}
        )
    )
    for data in ("0123456789", "abc\n", "def\n"):
        handler.observe_stream(
            _session_update(
                "exec-1",
                {
                    "sessionUpdate": "tool_call_update",
                    "_meta": {"terminal_output_delta": {"data": data}},
                },
            )
        )
        assert len(handler._terminal_output["exec-1"]) <= 11
    handler.observe_stream(
        _session_update(
            "exec-1", {"sessionUpdate": "tool_call_update", "status": "completed"}
        )
    )

    [completed] = [
        event["tool"]
        for event in handler.take_unread_events()
        if event["type"] == "tool_completed"
    ]
    assert completed["result"] == {"stdout": "0123456789\n… output truncated"}


@pytest.mark.anyio
async def test_permission_options_switch_only_to_the_agents_own_modes() -> None:
    handler = AcpClientHandler(AgentKind.ANTIGRAVITY)
    options = [
        PermissionOption(kind="allow_once", name="Accept edits", option_id="a"),
        PermissionOption(kind="allow_once", name="Edit", option_id="accept-edits"),
        PermissionOption(kind="allow_once", name="Plan", option_id="b"),
    ]
    request = asyncio.create_task(
        handler.request_permission(
            options=options,
            session_id="session-1",
            tool_call=ToolCallUpdate(tool_call_id="tool-1"),
        )
    )
    event = await handler.event_queue.get()
    handler.resolve_permission("tool-1", option_id="a")
    await request

    assert isinstance(event, dict)
    # "Accept edits" names Claude's acceptEdits, which Antigravity lacks.
    assert [o["permission_mode"] for o in event["data"]["options"]] == [
        None,
        "accept-edits",
        "plan",
    ]
