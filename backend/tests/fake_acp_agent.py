from __future__ import annotations

import asyncio
import json
import os
import re
import sys
from uuid import uuid4
from typing import Any

from acp.agent.connection import AgentSideConnection
from acp.exceptions import RequestError
from acp.schema import (
    AgentCapabilities,
    AgentMessageChunk,
    AgentPlanUpdate,
    AgentThoughtChunk,
    AvailableCommand,
    AvailableCommandInput,
    AvailableCommandsUpdate,
    ConfigOptionUpdate,
    ContentToolCallContent,
    CurrentModeUpdate,
    Cost,
    ElicitationFormSessionMode,
    FileEditToolCallContent,
    ForkSessionResponse,
    ImageContentBlock,
    InitializeResponse,
    ListSessionsResponse,
    LoadSessionResponse,
    NewSessionResponse,
    PermissionOption,
    PlanEntry,
    PromptResponse,
    ResourceContentBlock,
    SessionConfigOptionSelect,
    SessionConfigSelectOption,
    SessionInfoUpdate,
    SetSessionConfigOptionResponse,
    SetSessionModeResponse,
    TextContentBlock,
    ToolCallLocation,
    ToolCallProgress,
    ToolCallStart,
    ToolCallUpdate,
    UsageUpdate,
    UserMessageChunk,
)
from acp.stdio import stdio_streams

# Session-lifecycle behavior, selected once at process start (mirrors how a real
# agent binary would fail deterministically at handshake/session-setup time).
SCENARIO = os.environ.get("FAKE_ACP_SCENARIO", "normal")
LOG_PATH = os.environ.get("FAKE_ACP_LOG")
NEW_SESSION_GATE = os.environ.get("FAKE_ACP_NEW_SESSION_GATE")
# Grok CLI 1.0.89 accepts only these ids and rejects others with -32602.
GROK_MODE_IDS = ("default", "plan")
# Real agents advertise their effort option after a model set; offer every tier
# under each agent's config id so effort validation sees a live list.
EFFORT_TIERS = (
    "default",
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
)
EFFORT_CONFIG_OPTIONS = [
    SessionConfigOptionSelect(
        id=config_id,
        name=config_id,
        type="select",
        current_value="medium",
        options=[SessionConfigSelectOption(value=v, name=v) for v in EFFORT_TIERS],
    )
    for config_id in ("effort", "reasoning_effort")
]
ADVERTISED_COMMANDS = [
    AvailableCommand(
        name="review",
        description="Review the current changes",
        input=AvailableCommandInput.model_validate({"hint": "[focus]"}),
    ),
    AvailableCommand(name="compact", description="Compact the conversation"),
]
ADVERTISED_COMMANDS_B = [
    *ADVERTISED_COMMANDS,
    AvailableCommand(name="init", description="Write an AGENTS.md"),
]
OTHER_COMMANDS = [
    AvailableCommand(name="other-session", description="Another session's command")
]

# Prompt markers select per-turn behavior so one fake covers all branches.
MARKER_TOOL_DIFF = "MARKER_TOOL_DIFF"
MARKER_TOOL_TEXT_RESULT = "MARKER_TOOL_TEXT_RESULT"
MARKER_TOOL_CODEX_ERROR = "MARKER_TOOL_CODEX_ERROR"
MARKER_TOOL_STRING_ERROR = "MARKER_TOOL_STRING_ERROR"
MARKER_TOOL_TEXT_ERROR = "MARKER_TOOL_TEXT_ERROR"
MARKER_UNTRACKED_TOOL_UPDATES = "MARKER_UNTRACKED_TOOL_UPDATES"
MARKER_RAW_INPUT_STRING = "MARKER_RAW_INPUT_STRING"
MARKER_RAW_INPUT_INVALID = "MARKER_RAW_INPUT_INVALID"
MARKER_PERMISSION = "MARKER_PERMISSION"
MARKER_ELICITATION = "MARKER_ELICITATION"
MARKER_CONCURRENT_ELICITATIONS = "MARKER_CONCURRENT_ELICITATIONS"
MARKER_ASK_USER_QUESTION = "MARKER_ASK_USER_QUESTION"
MARKER_CANCEL = "MARKER_CANCEL"
MARKER_CRASH_MID_PROMPT = "MARKER_CRASH_MID_PROMPT"
MARKER_AGENT_EXIT_MID_PROMPT = "MARKER_AGENT_EXIT_MID_PROMPT"
MARKER_TOOL_LEFT_OPEN = "MARKER_TOOL_LEFT_OPEN"
MARKER_IMAGE_CONTENT = "MARKER_IMAGE_CONTENT"
MARKER_TOOL_EMPTY_RESULT = "MARKER_TOOL_EMPTY_RESULT"
MARKER_TOOL_START_DIFF = "MARKER_TOOL_START_DIFF"
MARKER_TOOL_UNKNOWN_DICT_ERROR = "MARKER_TOOL_UNKNOWN_DICT_ERROR"
MARKER_ENTER_PLAN_MODE = "MARKER_ENTER_PLAN_MODE"
MARKER_EXIT_PLAN_MODE = "MARKER_EXIT_PLAN_MODE"
MARKER_TOOL_LOCATIONS = "MARKER_TOOL_LOCATIONS"
MARKER_TOOL_ANTIGRAVITY_MCP = "MARKER_TOOL_ANTIGRAVITY_MCP"
MARKER_TOOL_IMAGE_BLOCK = "MARKER_TOOL_IMAGE_BLOCK"
IMAGE_READ_RE = re.compile(r"\b(view_image|open_image)=([^\s<]+)")
# claude-agent-acp 0.109.0 ExitPlanMode options and the mode each switches to.
EXIT_PLAN_OPTIONS = {
    "exit-plan-clear-bypass": "bypassPermissions",
    "exit-plan-auto": "auto",
    "exit-plan-bypass": "bypassPermissions",
    "exit-plan-accept-edits": "acceptEdits",
    "exit-plan-default": "default",
    "reject": None,
}
# Title generation echoes the user's prompt, markers included.
TITLE_PROMPT_PREFIX = "Generate a title for this message:"
# 1x1 transparent PNG, reused wherever the protocol needs inline image bytes.
TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

ELICITATION_REQUESTED_SCHEMA = {
    "type": "object",
    "properties": {
        "question_0": {
            "type": "string",
            "title": "Pick a color",
            "oneOf": [
                {"const": "Red", "title": "Red"},
                {"const": "Blue", "title": "Blue"},
            ],
        },
        "question_0_custom": {
            "type": "string",
            "title": "Other",
            "_meta": {"_askUserQuestionCustomAnswer": True},
        },
    },
}


def log_event(record: dict[str, Any]) -> None:
    # Best-effort JSONL audit trail so tests can assert on exactly what the
    # real client sent (mcp servers, session ids, model ids, ...).
    if not LOG_PATH:
        return
    with open(LOG_PATH, "a") as handle:
        handle.write(json.dumps({**record, "pid": os.getpid()}, default=str) + "\n")


def text_block(text: str) -> TextContentBlock:
    return TextContentBlock(type="text", text=text)


class FakeAgent:
    def __init__(self) -> None:
        self._client: AgentSideConnection | None = None
        self._cancel_events: dict[str, asyncio.Event] = {}

    def on_connect(self, conn: AgentSideConnection) -> None:
        self._client = conn

    async def initialize(
        self,
        protocol_version: int,
        client_capabilities: Any = None,
        client_info: Any = None,
        **kwargs: Any,
    ) -> InitializeResponse:
        log_event(
            {
                "event": "initialize",
                "argv": sys.argv[1:],
                "client_capabilities": {
                    "elicitation": client_capabilities.elicitation.model_dump(
                        mode="json", by_alias=True, exclude_none=True
                    )
                },
            }
        )
        return InitializeResponse(
            protocol_version=protocol_version,
            agent_capabilities=AgentCapabilities(load_session=True),
        )

    async def new_session(
        self,
        cwd: str,
        mcp_servers: list[Any] | None = None,
        **kwargs: Any,
    ) -> NewSessionResponse:
        log_event(
            {
                "event": "new_session",
                "cwd": cwd,
                "meta": kwargs,
                "mcp_servers": [
                    server.model_dump(mode="json", by_alias=True)
                    for server in (mcp_servers or [])
                ],
            }
        )
        if SCENARIO == "crash_new_session":
            raise RuntimeError("simulated new_session failure")
        session_id = f"fake-acp-session-{uuid4().hex}"
        if SCENARIO in ("commands_before_new_session", "commands_waves"):
            await self._advertise_commands(session_id, ADVERTISED_COMMANDS)
        if SCENARIO == "commands_then_crash_new_session":
            await self._advertise_commands(session_id, ADVERTISED_COMMANDS)
            raise RuntimeError("simulated new_session failure")
        while NEW_SESSION_GATE and not os.path.exists(NEW_SESSION_GATE):
            await asyncio.sleep(0.05)
        return NewSessionResponse(session_id=session_id)

    async def load_session(
        self,
        cwd: str,
        session_id: str,
        mcp_servers: list[Any] | None = None,
        **kwargs: Any,
    ) -> LoadSessionResponse:
        log_event(
            {
                "event": "load_session",
                "cwd": cwd,
                "session_id": session_id,
                "mcp_servers": [
                    server.model_dump(mode="json", by_alias=True)
                    for server in (mcp_servers or [])
                ],
            }
        )
        if SCENARIO == "load_session_missing":
            raise RequestError.resource_not_found(session_id)
        if SCENARIO == "commands_during_load":
            await self._advertise_commands(session_id, ADVERTISED_COMMANDS)
        if SCENARIO == "load_session_replay" and self._client is not None:
            # Simulates an agent that replays prior history on resume — the
            # real client must mute these via handler.muted during load_session.
            await self._client.session_update(
                session_id=session_id,
                update=AgentMessageChunk(
                    session_update="agent_message_chunk",
                    content=text_block("REPLAYED_HISTORY_SHOULD_BE_MUTED"),
                ),
            )
        if SCENARIO == "load_session_fast_mode_on":
            return LoadSessionResponse(
                config_options=[
                    SessionConfigOptionSelect(
                        id="fast-mode",
                        name="fast-mode",
                        type="select",
                        current_value="on",
                        options=[
                            SessionConfigSelectOption(value=v, name=v)
                            for v in ("on", "off")
                        ],
                    )
                ]
            )
        return LoadSessionResponse()

    async def _advertise_commands(
        self, session_id: str, commands: list[AvailableCommand]
    ) -> None:
        assert self._client is not None
        await self._client.session_update(
            session_id=session_id,
            update=AvailableCommandsUpdate(
                session_update="available_commands_update",
                available_commands=commands,
            ),
        )

    async def list_sessions(
        self, cursor: str | None = None, cwd: str | None = None, **kwargs: Any
    ) -> ListSessionsResponse:
        return ListSessionsResponse(sessions=[])

    async def set_session_mode(
        self, mode_id: str, session_id: str, **kwargs: Any
    ) -> SetSessionModeResponse:
        log_event({"event": "set_session_mode", "mode_id": mode_id})
        if SCENARIO == "config_error":
            raise RuntimeError("simulated set_session_mode failure")
        if SCENARIO == "grok_mode_ids" and mode_id not in GROK_MODE_IDS:
            raise RequestError(-32602, "Invalid params", f"unknown mode id: {mode_id}")
        return SetSessionModeResponse()

    async def set_config_option(
        self, config_id: str, session_id: str, value: str | bool, **kwargs: Any
    ) -> SetSessionConfigOptionResponse:
        log_event(
            {"event": "set_config_option", "config_id": config_id, "value": value}
        )
        if (SCENARIO in ("config_error", "effort_error") and config_id != "model") or (
            SCENARIO == "model_error" and config_id == "model"
        ):
            raise RuntimeError("simulated set_config_option failure")
        return SetSessionConfigOptionResponse(config_options=EFFORT_CONFIG_OPTIONS)

    async def authenticate(self, method_id: str, **kwargs: Any) -> None:
        return None

    async def fork_session(
        self,
        cwd: str,
        session_id: str,
        mcp_servers: list[Any] | None = None,
        **kwargs: Any,
    ) -> ForkSessionResponse:
        log_event({"event": "fork_session", "cwd": cwd, "session_id": session_id})
        if SCENARIO == "fork_session_error":
            raise RuntimeError("simulated fork_session failure")
        fork_id = f"fake-acp-fork-{uuid4().hex}"
        if SCENARIO == "commands_before_new_session":
            await self._advertise_commands(fork_id, OTHER_COMMANDS)
        return ForkSessionResponse(session_id=fork_id)

    async def resume_session(
        self,
        cwd: str,
        session_id: str,
        mcp_servers: list[Any] | None = None,
        **kwargs: Any,
    ) -> None:
        raise NotImplementedError

    async def close_session(self, session_id: str, **kwargs: Any) -> None:
        return None

    async def cancel(self, session_id: str, **kwargs: Any) -> None:
        # session/cancel is a notification — the pending prompt() request below
        # is what actually unblocks the client's send_prompt() call.
        self._cancel_events.setdefault(session_id, asyncio.Event()).set()

    async def ext_method(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def ext_notification(self, method: str, params: dict[str, Any]) -> None:
        return None

    async def prompt(
        self,
        prompt: list[Any],
        session_id: str,
        message_id: str | None = None,
        **kwargs: Any,
    ) -> PromptResponse:
        assert self._client is not None
        text = "".join(
            block.text for block in prompt if getattr(block, "type", None) == "text"
        )
        block_types = [getattr(block, "type", None) for block in prompt]
        log_event(
            {
                "event": "prompt",
                "session_id": session_id,
                "text": text,
                "block_types": block_types,
            }
        )

        if text.startswith(TITLE_PROMPT_PREFIX):
            return await self._run_default_turn(session_id, text)
        if SCENARIO == "commands_waves":
            await self._advertise_commands(session_id, ADVERTISED_COMMANDS_B)
            await self._advertise_commands("fake-acp-other-session", OTHER_COMMANDS)
        # Markers replayed in a provider-handoff transcript must not re-trigger.
        text = text.rpartition("</previous_conversation>")[2]
        if MARKER_CRASH_MID_PROMPT in text:
            await self._emit_image_reads(session_id, text)
            await self._emit_tool_started(session_id, "tool-crash", "Doing risky work")
            raise RuntimeError("simulated mid-prompt agent failure")
        if MARKER_AGENT_EXIT_MID_PROMPT in text:
            await self._emit_tool_started(session_id, "tool-crash", "Doing risky work")
            os._exit(1)
        if MARKER_CANCEL in text:
            return await self._run_cancel_turn(session_id)
        if MARKER_PERMISSION in text:
            return await self._run_permission_turn(session_id)
        if MARKER_CONCURRENT_ELICITATIONS in text:
            return await self._run_concurrent_elicitation_turn(session_id)
        if MARKER_ELICITATION in text:
            return await self._run_elicitation_turn(session_id)
        if MARKER_ASK_USER_QUESTION in text:
            return await self._run_ask_user_question_turn(session_id)
        if MARKER_ENTER_PLAN_MODE in text:
            return await self._run_enter_plan_mode_turn(session_id)
        if MARKER_EXIT_PLAN_MODE in text:
            return await self._run_exit_plan_mode_turn(session_id)

        return await self._run_default_turn(session_id, text)

    async def _run_enter_plan_mode_turn(self, session_id: str) -> PromptResponse:
        # EnterPlanMode tool completion is the only path to map_session_mode().
        assert self._client is not None
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallStart(
                session_update="tool_call",
                tool_call_id="tool-enter-plan",
                title="Entering plan mode",
                field_meta={"claudeCode": {"toolName": "EnterPlanMode"}},
            ),
        )
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallProgress(
                session_update="tool_call_update",
                tool_call_id="tool-enter-plan",
                status="completed",
                field_meta={"claudeCode": {"toolName": "EnterPlanMode"}},
            ),
        )
        await asyncio.sleep(0.05)
        return PromptResponse(stop_reason="end_turn")

    async def _run_exit_plan_mode_turn(self, session_id: str) -> PromptResponse:
        # Like claude-agent-acp, the agent switches its own mode on approval.
        assert self._client is not None
        tool_call_id = "tool-exit-plan"
        field_meta = {"claudeCode": {"toolName": "ExitPlanMode"}}
        await self._emit_tool_started(
            session_id, tool_call_id, "Ready to code?", field_meta=field_meta
        )
        response = await self._client.request_permission(
            options=[
                PermissionOption(
                    kind="allow_always", name=option_id, option_id=option_id
                )
                for option_id in EXIT_PLAN_OPTIONS
            ],
            session_id=session_id,
            tool_call=ToolCallUpdate(
                tool_call_id=tool_call_id, status="pending", field_meta=field_meta
            ),
        )
        mode = EXIT_PLAN_OPTIONS.get(getattr(response.outcome, "option_id", ""))
        if mode:
            await self._client.session_update(
                session_id=session_id,
                update=CurrentModeUpdate(
                    session_update="current_mode_update", current_mode_id=mode
                ),
            )
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallProgress(
                session_update="tool_call_update",
                tool_call_id=tool_call_id,
                status="completed",
                field_meta=field_meta,
            ),
        )
        await asyncio.sleep(0.05)
        return PromptResponse(stop_reason="end_turn")

    async def _emit_tool_started(
        self,
        session_id: str,
        tool_call_id: str,
        title: str,
        *,
        field_meta: dict[str, Any] | None = None,
        raw_input: Any = None,
        kind: str = "execute",
        content: list[Any] | None = None,
        locations: list[ToolCallLocation] | None = None,
    ) -> None:
        assert self._client is not None
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallStart(
                session_update="tool_call",
                tool_call_id=tool_call_id,
                title=title,
                kind=kind,
                raw_input=raw_input,
                field_meta=field_meta,
                content=content,
                locations=locations,
            ),
        )

    async def _run_cancel_turn(self, session_id: str) -> PromptResponse:
        await self._emit_tool_started(
            session_id, "tool-cancel", "Working before cancel"
        )
        event = self._cancel_events.setdefault(session_id, asyncio.Event())
        try:
            await asyncio.wait_for(event.wait(), timeout=5.0)
        except asyncio.TimeoutError:
            pass
        finally:
            self._cancel_events.pop(session_id, None)
        # Yield so fire-and-forget notifications land before prompt() resolves.
        await asyncio.sleep(0.05)
        return PromptResponse(stop_reason="cancelled")

    async def _run_permission_turn(self, session_id: str) -> PromptResponse:
        assert self._client is not None
        tool_call_id = "tool-permission"
        await self._emit_tool_started(session_id, tool_call_id, "Editing a file")

        options = [
            PermissionOption(
                kind="allow_once", name="Accept Edits", option_id="acceptEdits"
            ),
            PermissionOption(
                kind="reject_once", name="Reject", option_id="reject-once"
            ),
            # Resolvable mode then fail — tool_failed with resolved permission.
            PermissionOption(kind="allow_always", name="Plan", option_id="plan"),
        ]
        response = await self._client.request_permission(
            options=options,
            session_id=session_id,
            tool_call=ToolCallUpdate(tool_call_id=tool_call_id, status="pending"),
        )
        outcome = response.outcome
        selected_option_id = getattr(outcome, "option_id", None)

        if selected_option_id == "plan":
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id=tool_call_id,
                    status="failed",
                    raw_output="Command failed even though a mode was approved",
                ),
            )
        elif selected_option_id:
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id=tool_call_id,
                    status="completed",
                    raw_output={"decision": selected_option_id},
                ),
            )
        else:
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id=tool_call_id,
                    status="failed",
                    raw_output="Permission denied by user",
                ),
            )
        await asyncio.sleep(0.05)
        return PromptResponse(stop_reason="end_turn")

    async def _run_elicitation_turn(self, session_id: str) -> PromptResponse:
        assert self._client is not None
        tool_call_id = "tool-elicitation"
        await self._emit_tool_started(
            session_id, tool_call_id, "Asking the user a question"
        )
        response = await self._client.create_elicitation(
            message="Choose a color",
            mode=ElicitationFormSessionMode.model_validate(
                {
                    "sessionId": session_id,
                    "toolCallId": tool_call_id,
                    "requestedSchema": ELICITATION_REQUESTED_SCHEMA,
                }
            ),
        )
        response_data = response.model_dump(
            mode="json", by_alias=True, exclude_none=True
        )
        log_event({"event": "elicitation_response", "response": response_data})
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallProgress(
                session_update="tool_call_update",
                tool_call_id=tool_call_id,
                status="failed" if response.action == "cancel" else "completed",
                raw_output=response_data,
            ),
        )
        await asyncio.sleep(0.05)
        return PromptResponse(
            stop_reason="cancelled" if response.action == "cancel" else "end_turn"
        )

    async def _run_concurrent_elicitation_turn(self, session_id: str) -> PromptResponse:
        assert self._client is not None
        tool_call_id = "tool-concurrent-elicitations"
        await self._emit_tool_started(
            session_id, tool_call_id, "Asking two user questions"
        )
        first = asyncio.create_task(
            self._client.create_elicitation(
                message="First question",
                mode=ElicitationFormSessionMode.model_validate(
                    {
                        "sessionId": session_id,
                        "toolCallId": tool_call_id,
                        "requestedSchema": ELICITATION_REQUESTED_SCHEMA,
                    }
                ),
            )
        )
        await asyncio.sleep(0)
        second = asyncio.create_task(
            self._client.create_elicitation(
                message="Second question",
                mode=ElicitationFormSessionMode.model_validate(
                    {
                        "sessionId": session_id,
                        "toolCallId": tool_call_id,
                        "requestedSchema": ELICITATION_REQUESTED_SCHEMA,
                    }
                ),
            )
        )
        responses = await asyncio.gather(first, second)
        response_data = [
            response.model_dump(mode="json", by_alias=True, exclude_none=True)
            for response in responses
        ]
        log_event(
            {"event": "concurrent_elicitation_responses", "responses": response_data}
        )
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallProgress(
                session_update="tool_call_update",
                tool_call_id=tool_call_id,
                status="completed",
                raw_output=response_data,
            ),
        )
        await asyncio.sleep(0.05)
        return PromptResponse(stop_reason="end_turn")

    async def _run_ask_user_question_turn(self, session_id: str) -> PromptResponse:
        # Grok ask_user_question via ext_method (SDK adds `_` prefix).
        assert self._client is not None
        tool_call_id = "tool-ask-user"
        await self._emit_tool_started(session_id, tool_call_id, "Ask: Pick a color")
        response = await self._client.ext_method(
            "x.ai/ask_user_question",
            {
                "sessionId": session_id,
                "toolCallId": tool_call_id,
                "questions": [
                    {
                        "question": "Pick a color",
                        "options": [
                            {"label": "Red", "description": "Warm"},
                            {"label": "Blue", "description": "Cool"},
                        ],
                        "multiSelect": False,
                    }
                ],
                "mode": "default",
            },
        )
        log_event({"event": "ask_user_question", "response": response})
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallProgress(
                session_update="tool_call_update",
                tool_call_id=tool_call_id,
                status="completed",
                raw_output=response,
            ),
        )
        await asyncio.sleep(0.05)
        return PromptResponse(stop_reason="end_turn")

    async def _run_default_turn(self, session_id: str, text: str) -> PromptResponse:
        assert self._client is not None
        client = self._client

        await client.session_update(
            session_id=session_id,
            update=AgentThoughtChunk(
                session_update="agent_thought_chunk",
                content=text_block("Thinking it over..."),
            ),
        )
        await client.session_update(
            session_id=session_id,
            update=AgentMessageChunk(
                session_update="agent_message_chunk", content=text_block("Hello from ")
            ),
        )
        await client.session_update(
            session_id=session_id,
            update=AgentMessageChunk(
                session_update="agent_message_chunk",
                content=text_block("the fake agent."),
            ),
        )
        await client.session_update(
            session_id=session_id,
            update=UserMessageChunk(
                session_update="user_message_chunk",
                content=text_block("(echoed user note)"),
            ),
        )
        if MARKER_IMAGE_CONTENT in text:
            # Non-text on message/thought/user chunks maps to None — no FE event.
            image_block = ImageContentBlock(
                type="image", data=TINY_PNG_BASE64, mimeType="image/png"
            )
            await client.session_update(
                session_id=session_id,
                update=AgentMessageChunk(
                    session_update="agent_message_chunk", content=image_block
                ),
            )
            await client.session_update(
                session_id=session_id,
                update=AgentThoughtChunk(
                    session_update="agent_thought_chunk", content=image_block
                ),
            )
            await client.session_update(
                session_id=session_id,
                update=UserMessageChunk(
                    session_update="user_message_chunk", content=image_block
                ),
            )
        # Not part of the client's mapped update union — exercises the
        # "Unhandled ACP update type" fallthrough in client.py.
        await client.session_update(
            session_id=session_id,
            update=ConfigOptionUpdate(
                session_update="config_option_update", config_options=[]
            ),
        )
        await client.session_update(
            session_id=session_id,
            update=SessionInfoUpdate(
                session_update="session_info_update", title="Fake session title"
            ),
        )

        raw_input: Any = {"path": "app.py"}
        if MARKER_RAW_INPUT_STRING in text:
            raw_input = json.dumps({"path": "encoded.py"})
        elif MARKER_RAW_INPUT_INVALID in text:
            raw_input = "not-json{{"

        start_content: list[Any] | None = None
        if MARKER_TOOL_START_DIFF in text:
            # Codex attaches edit diffs to the initial tool_call and ends with a
            # status-only update — the diff must survive to tool_completed.
            start_content = [
                FileEditToolCallContent(
                    type="diff", path="app.py", old_text="old", new_text="new"
                )
            ]
        await self._emit_tool_started(
            session_id,
            "tool-primary",
            "Reading a file",
            field_meta={
                "claudeCode": {"toolName": "Read", "parentToolUseId": "parent-1"}
            },
            raw_input=raw_input,
            content=start_content,
            locations=(
                [ToolCallLocation(path="/workspace/app.py", line=3)]
                if MARKER_TOOL_LOCATIONS in text
                else None
            ),
        )
        # Title-only update with no status — re-emitted as tool_started so the
        # UI can refresh the loading title before the tool finishes.
        await client.session_update(
            session_id=session_id,
            update=ToolCallProgress(
                session_update="tool_call_update",
                tool_call_id="tool-primary",
                title="Reading app.py",
            ),
        )
        if MARKER_RAW_INPUT_STRING not in text and MARKER_RAW_INPUT_INVALID not in text:
            # Progress-time raw_input (distinct from ToolCallStart path).
            await client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id="tool-primary",
                    raw_input={"path": "app.py", "revised": True},
                ),
            )
        await self._complete_primary_tool(session_id, text)

        if MARKER_UNTRACKED_TOOL_UPDATES in text:
            await self._emit_untracked_tool_updates(session_id)

        await self._emit_image_reads(session_id, text)

        if MARKER_TOOL_ANTIGRAVITY_MCP in text:
            await self._emit_tool_started(
                session_id,
                "tool-mcp",
                "agentrove_list_chats",
                kind="other",
                field_meta={
                    "is_mcp_tool_call": True,
                    "mcp": {"tool": "list_chats", "server": "agentrove"},
                },
                raw_input={"arguments": {"limit": 5}, "limit": 5},
            )

        await self._emit_tool_started(session_id, "tool-secondary", "Running a command")
        if MARKER_TOOL_LEFT_OPEN in text:
            # Leave tool-secondary active for finish()'s leftover auto-complete.
            pass
        elif MARKER_TOOL_TEXT_ERROR in text:
            await client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id="tool-secondary",
                    status="failed",
                    content=[
                        ContentToolCallContent(
                            type="content",
                            content=text_block("command failed: no output"),
                        )
                    ],
                ),
            )
        else:
            secondary_output: Any = {"error": "boom opencode"}
            if MARKER_TOOL_CODEX_ERROR in text:
                secondary_output = {"formatted_output": "boom codex"}
            elif MARKER_TOOL_STRING_ERROR in text:
                secondary_output = "boom plain string"
            elif MARKER_TOOL_UNKNOWN_DICT_ERROR in text:
                secondary_output = {"unexpected_key": "value"}
            await client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id="tool-secondary",
                    status="failed",
                    raw_output=secondary_output,
                ),
            )

        await client.session_update(
            session_id=session_id,
            update=UsageUpdate(
                session_update="usage_update",
                used=1234,
                size=100000,
                cost=Cost(amount=0.05, currency="USD"),
            ),
        )
        await client.session_update(
            session_id=session_id,
            update=AgentPlanUpdate(
                session_update="plan",
                entries=[
                    PlanEntry(
                        content="Investigate", status="completed", priority="high"
                    ),
                    PlanEntry(
                        content="Fix it", status="in_progress", priority="medium"
                    ),
                ],
            ),
        )

        await asyncio.sleep(0.05)
        return PromptResponse(stop_reason="end_turn")

    async def _emit_image_reads(self, session_id: str, text: str) -> None:
        assert self._client is not None
        for index, (kind, path) in enumerate(IMAGE_READ_RE.findall(text)):
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallStart(
                    session_update="tool_call",
                    tool_call_id=f"tool-image-{index}",
                    title=f"View Image {path}",
                    kind="read",
                    status="completed" if kind == "view_image" else None,
                    raw_input={"path": path},
                    locations=[ToolCallLocation(path=path)],
                    content=[
                        ContentToolCallContent(
                            type="content",
                            content=ResourceContentBlock(
                                type="resource_link", name=path, uri=f"file://{path}"
                            ),
                        )
                    ],
                ),
            )
            if kind == "open_image":
                await self._client.session_update(
                    session_id=session_id,
                    update=ToolCallProgress(
                        session_update="tool_call_update",
                        tool_call_id=f"tool-image-{index}",
                        status="completed",
                    ),
                )
        if MARKER_TOOL_IMAGE_BLOCK in text:
            await self._emit_tool_started(
                session_id,
                "tool-image-block",
                "red_cat.png",
                kind="read",
                raw_input={"filePath": "red_cat.png"},
            )
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id="tool-image-block",
                    status="completed",
                    raw_output={"metadata": {"truncated": False}},
                    content=[
                        ContentToolCallContent(
                            type="content",
                            content=text_block("Image read successfully"),
                        ),
                        ContentToolCallContent(
                            type="content",
                            content=ImageContentBlock(
                                type="image", data=TINY_PNG_BASE64, mimeType="image/png"
                            ),
                        ),
                    ],
                ),
            )

    async def _emit_untracked_tool_updates(self, session_id: str) -> None:
        # Updates for tool ids that never had a tool_call start.
        assert self._client is not None
        updates: list[dict[str, Any]] = [
            {"toolCallId": "tool-orphan"},
            {"toolCallId": "tool-bare", "status": "in_progress"},
            {"toolCallId": "tool-bare", "status": "completed"},
            {
                "toolCallId": "tool-named",
                "status": "in_progress",
                "_meta": {"claudeCode": {"toolName": "Bash"}},
            },
            {"toolCallId": "tool-named", "status": "completed"},
            {"toolCallId": "tool-titled", "status": "in_progress", "title": "Config"},
            {
                "toolCallId": "tool-new",
                "status": "completed",
                "rawOutput": "synthesized result",
            },
            *(
                {
                    "toolCallId": f"tool-named-heartbeat-{beat}",
                    "status": "in_progress",
                    "_meta": {
                        "claudeCode": {
                            "toolName": "Bash",
                            "toolResponse": {"elapsedTimeSeconds": 30 * beat},
                        }
                    },
                }
                for beat in (1, 2)
            ),
        ]
        for update in updates:
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress.model_validate(
                    {"sessionUpdate": "tool_call_update", **update}
                ),
            )

    async def _complete_primary_tool(self, session_id: str, text: str) -> None:
        assert self._client is not None
        if MARKER_TOOL_DIFF in text:
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id="tool-primary",
                    status="completed",
                    content=[
                        FileEditToolCallContent(
                            type="diff",
                            path="app.py",
                            old_text="old",
                            new_text="new",
                        )
                    ],
                ),
            )
            return
        if MARKER_TOOL_TEXT_RESULT in text:
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id="tool-primary",
                    status="completed",
                    content=[
                        ContentToolCallContent(
                            type="content", content=text_block("plain text result")
                        )
                    ],
                ),
            )
            return
        if MARKER_TOOL_EMPTY_RESULT in text or MARKER_TOOL_START_DIFF in text:
            # Empty terminal update → extract_tool_result None; START_DIFF keeps start diffs.
            await self._client.session_update(
                session_id=session_id,
                update=ToolCallProgress(
                    session_update="tool_call_update",
                    tool_call_id="tool-primary",
                    status="completed",
                ),
            )
            return
        await self._client.session_update(
            session_id=session_id,
            update=ToolCallProgress(
                session_update="tool_call_update",
                tool_call_id="tool-primary",
                status="completed",
                field_meta={"claudeCode": {"toolResponse": {"lines": 42}}},
            ),
        )


async def main() -> None:
    reader, writer = await stdio_streams()
    agent = FakeAgent()
    # listening=False: default True races a second receive loop on stdin.
    conn = AgentSideConnection(
        agent, writer, reader, listening=False, use_unstable_protocol=True
    )
    await conn.listen()


if __name__ == "__main__":
    asyncio.run(main())
