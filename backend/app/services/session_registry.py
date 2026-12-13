from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from dataclasses import dataclass, field
from functools import partial
from typing import Any, Literal
from uuid import UUID

from acp.schema import AvailableCommand

from app.models.types import AgentKind
from app.services.acp.adapters import AGENT_ADAPTERS
from app.services.acp.session import AcpSession, AcpSessionConfig
from app.services.slash_commands import slash_command_store

logger = logging.getLogger(__name__)

TASK_CANCEL_TIMEOUT_SECONDS = 5.0

IDLE_CHECK_INTERVAL_SECONDS = 60.0

PENDING_CANCEL_TTL_SECONDS = 30.0


@dataclass
class ChatSession:
    chat_id: str
    acp_session: AcpSession
    fingerprint: str
    mcp_session_id: str
    active_generation_task: asyncio.Task[Any] | None = None
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    last_used_at: float = field(default_factory=time.monotonic)


# In-process ACP sessions by chat_id. Fingerprint changes (model/env/MCP/etc.) tear down and recreate.
class SessionRegistry:
    def __init__(self) -> None:
        self._sessions: dict[str, ChatSession] = {}
        # Pending cancels are tracked separately so a cancel request that
        # arrives between generations (no active task to cancel) is still
        # honoured when the next generation starts.
        self._pending_cancels: dict[str, float | None] = {}
        # Sessions by the `sid` of the sandbox MCP token they were spawned with;
        # None while the session is being created, when the agent already
        # connects to its MCP servers. In-process state is authoritative because
        # the API runs one uvicorn worker; a restart drops every session and
        # with it every sandbox token.
        self._mcp_sessions: dict[str, ChatSession | None] = {}

    def is_mcp_session_live(self, mcp_session_id: str) -> bool:
        if mcp_session_id not in self._mcp_sessions:
            return False
        session = self._mcp_sessions[mcp_session_id]
        return session is None or session.acp_session.is_alive()

    async def get_or_create(
        self,
        *,
        chat_id: str,
        config: AcpSessionConfig,
        workspace_id: UUID,
    ) -> ChatSession:
        session = self._sessions.get(chat_id)
        fingerprint = self._compute_fingerprint(config)

        if session is not None and not session.acp_session.is_alive():
            del self._sessions[chat_id]
            await self._close_session(session)
            session = None

        if session is not None and (
            session.fingerprint != fingerprint
            or session.acp_session.acp_session_id != config.resume_session_id
        ):
            # resume_session_id is the session the turn's handoff was built
            # against (None = fresh), so a live process on any other session
            # would get the wrong history; respawn and load_session it instead.
            del self._sessions[chat_id]
            await self._close_session(session)
            session = None

        if session is None:
            self._mcp_sessions[config.mcp_session_id] = None
            try:
                acp_session = await AcpSession.create(config)
            except BaseException:
                del self._mcp_sessions[config.mcp_session_id]
                raise
            self._wire_slash_commands(acp_session, config, workspace_id)
            session = ChatSession(
                chat_id=chat_id,
                acp_session=acp_session,
                fingerprint=fingerprint,
                mcp_session_id=config.mcp_session_id,
            )
            self._sessions[chat_id] = session
            self._mcp_sessions[config.mcp_session_id] = session

        session.last_used_at = time.monotonic()
        return session

    @staticmethod
    def _wire_slash_commands(
        acp_session: AcpSession, config: AcpSessionConfig, workspace_id: UUID
    ) -> None:
        store_commands = partial(
            SessionRegistry._store_slash_commands,
            acp_session.acp_session_id,
            workspace_id,
            config.agent_kind,
            UUID(config.user_id),
        )
        handler = acp_session.handler
        handler.on_commands_update = store_commands
        buffered = handler.advertised_commands.get(acp_session.acp_session_id)
        if buffered is not None:
            store_commands(acp_session.acp_session_id, buffered)

    @staticmethod
    def _store_slash_commands(
        acp_session_id: str,
        workspace_id: UUID,
        kind: AgentKind,
        owner: UUID,
        session_id: str,
        commands: list[AvailableCommand],
    ) -> None:
        if session_id == acp_session_id:
            slash_command_store.submit(workspace_id, kind, owner, commands)

    async def cancel_generation(
        self, chat_id: str, *, persistent: bool = False
    ) -> None:
        if persistent:
            self._pending_cancels[chat_id] = None
        elif self._pending_cancels.get(chat_id, 0.0) is not None:
            self._pending_cancels[chat_id] = time.monotonic()
        session = self._sessions.get(chat_id)
        if session is None:
            return
        # Not every agent unblocks pending client RPCs on session/cancel.
        session.acp_session.handler.dismiss_pending_permissions()
        session.acp_session.handler.dismiss_pending_elicitations()
        try:
            await session.acp_session.cancel()
        finally:
            session.cancel_event.set()

    def resolve_permission(
        self,
        chat_id: str,
        request_id: str,
        *,
        option_id: str = "",
    ) -> bool:
        session = self._sessions.get(chat_id)
        if session is None:
            return False
        return session.acp_session.handler.resolve_permission(
            request_id,
            option_id=option_id,
        )

    def resolve_elicitation(
        self,
        chat_id: str,
        request_id: str,
        *,
        action: Literal["accept", "decline", "cancel"],
        content: dict[str, Any] | None = None,
    ) -> bool:
        session = self._sessions.get(chat_id)
        if session is None:
            return False
        return session.acp_session.handler.resolve_elicitation(
            request_id,
            action=action,
            content=content,
        )

    def pending_permission_ids(self, chat_id: str) -> list[str]:
        session = self._sessions.get(chat_id)
        if session is None or not session.acp_session.is_alive():
            return []
        return list(session.acp_session.handler._pending_permissions)

    def pending_elicitations(self, chat_id: str) -> list[dict[str, Any]]:
        session = self._sessions.get(chat_id)
        if session is None or not session.acp_session.is_alive():
            return []
        return [
            {"request_id": request_id, **payload}
            for request_id, payload in session.acp_session.handler._pending_elicitation_payloads.items()
        ]

    def consume_pending_cancel(self, chat_id: str) -> bool:
        if chat_id not in self._pending_cancels:
            return False
        created_at = self._pending_cancels.pop(chat_id)
        return (
            created_at is None
            or (time.monotonic() - created_at) <= PENDING_CANCEL_TTL_SECONDS
        )

    async def terminate(self, chat_id: str) -> None:
        session = self._sessions.pop(chat_id, None)
        if session is not None:
            await self._close_session(session)

    async def terminate_all(self) -> None:
        sessions = list(self._sessions.values())
        self._sessions.clear()
        await asyncio.gather(
            *[self._close_session(s) for s in sessions],
            return_exceptions=True,
        )

    async def close_idle_sessions(self, ttl_seconds: float) -> None:
        now = time.monotonic()
        expired: list[str] = []

        for chat_id, session in self._sessions.items():
            task = session.active_generation_task
            if task is not None and not task.done():
                continue
            if (now - session.last_used_at) >= ttl_seconds:
                expired.append(chat_id)

        await asyncio.gather(
            *[self._close_session(self._sessions.pop(cid)) for cid in expired],
            return_exceptions=True,
        )

        if expired:
            logger.info("Closed %d idle chat session(s)", len(expired))

    @staticmethod
    def _redact_mcp_tokens(mcp_servers: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # The MCP token is minted per spawn, so hashing it would respawn every
        # turn. A chat's owner can't change — same chat means same identity, and
        # a reused session keeps the still-valid token it was spawned with.
        redacted: list[dict[str, Any]] = []
        for server in mcp_servers:
            env = {
                k: v
                for k, v in server.get("env", {}).items()
                if k != "AGENTROVE_ACCESS_TOKEN"
            }
            headers = {
                k: v
                for k, v in server.get("headers", {}).items()
                if k != "Authorization"
            }
            redacted.append({**server, "env": env, "headers": headers})
        return redacted

    @staticmethod
    def _compute_fingerprint(config: AcpSessionConfig) -> str:
        # cwd is stable per chat (workspace root or the chat's worktree, never
        # agent-reported paths), so including it respawns the agent process in
        # the worktree when worktree mode is enabled mid-chat — otherwise the
        # reused session keeps editing the workspace root while the UI targets
        # the worktree. resume_session_id carries context across the respawn.
        fingerprint_dict: dict[str, Any] = {
            "agent_kind": config.agent_kind.value,
            "channel_member": config.channel_member,
            "cwd": config.cwd,
            "device_ids": sorted(map(str, config.device_ids)),
            "env": config.env,
            "mcp_servers": SessionRegistry._redact_mcp_tokens(config.mcp_servers),
            "system_prompt": config.system_prompt,
            "reasoning_effort": config.reasoning_effort,
            # Agents that switch mode live would respawn needlessly if their
            # mode were fingerprinted.
            "permission_mode": (
                config.permission_mode
                if AGENT_ADAPTERS[config.agent_kind].respawns_on_mode_change
                else None
            ),
        }
        data = json.dumps(fingerprint_dict, sort_keys=True, default=str)
        return hashlib.sha256(data.encode()).hexdigest()

    async def _close_session(self, session: ChatSession) -> None:
        self._mcp_sessions.pop(session.mcp_session_id, None)
        task = session.active_generation_task
        try:
            if task is not None and not task.done():
                if not task.cancelling():
                    task.cancel()
                # Not wait_for: at the deadline it cancels the turn again, which
                # aborts the recovery write its CancelledError handler runs.
                _, pending = await asyncio.wait(
                    {task}, timeout=TASK_CANCEL_TIMEOUT_SECONDS
                )
                if pending:
                    logger.warning(
                        "Turn for chat %s still running %.1fs after cancel",
                        session.chat_id,
                        TASK_CANCEL_TIMEOUT_SECONDS,
                    )
        finally:
            try:
                await session.acp_session.close()
            except (OSError, ConnectionError) as exc:
                logger.debug(
                    "Error closing ACP session for chat %s: %s", session.chat_id, exc
                )


session_registry = SessionRegistry()
