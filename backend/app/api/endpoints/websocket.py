import asyncio
import errno
import json
import logging
import re
from typing import Any

from fastapi import APIRouter, WebSocket
from pydantic import TypeAdapter, ValidationError
from starlette.websockets import WebSocketDisconnect

from app.constants import (
    DEFAULT_PTY_COLS,
    DEFAULT_PTY_ROWS,
    DEFAULT_TERMINAL_ID,
    WS_CLOSE_AUTH_FAILED,
    WS_CLOSE_INVALID_CWD,
    WS_CLOSE_SLOW_VIEWER,
    WS_MSG_CLOSE,
    WS_MSG_DETACH,
    WS_MSG_INIT,
    WS_MSG_PING,
    WS_MSG_REFRESH,
    WS_MSG_RESIZE,
)
from app.core.security import (
    resolve_websocket_sandbox_access,
    wait_for_websocket_auth,
)
from app.models.db_models.user import User
from app.models.schemas.browser import (
    REQUEST_ID_PATTERN,
    BrowserClientMessage,
    BrowserCookiesFailedMessage,
    BrowserErrorBody,
    BrowserPingMessage,
)
from app.services.browser.registry import (
    BrowserSandbox,
    BrowserViewer,
    browser_registry,
)
from app.services.device_session import DeviceSession
from app.services.sandbox_providers import SandboxProviderType
from app.services.terminal import TerminalSessionRecord, terminal_session_registry
from app.utils.parsing import parse_pty_dimension
from app.utils.sandbox import normalize_relative_path

router = APIRouter()
logger = logging.getLogger(__name__)

WS_RECEIVE_TIMEOUT_SECONDS = 30.0
BROWSER_CLIENT_MESSAGE: TypeAdapter[BrowserClientMessage] = TypeAdapter(
    BrowserClientMessage
)
MAX_BROWSER_MESSAGE_BYTES = 2 * 1024 * 1024
COOKIE_MESSAGE_TYPES = frozenset({"cookies_import", "cookies_clear"})
TOO_LARGE_ERROR = BrowserErrorBody(
    code="too_large", message="The import is larger than 2 MiB."
)
INVALID_COOKIES_ERROR = BrowserErrorBody(
    code="invalid_request",
    message="The import was rejected as invalid. Nothing was applied.",
)


async def _authenticate(
    websocket: WebSocket, sandbox_id: str
) -> tuple[User, DeviceSession, SandboxProviderType, str] | None:
    await websocket.accept()
    user = await wait_for_websocket_auth(websocket)
    if not user:
        await websocket.close(code=WS_CLOSE_AUTH_FAILED, reason="Authentication failed")
        return None
    device_session = DeviceSession(user.id, user.device_ids)
    access = await resolve_websocket_sandbox_access(websocket, sandbox_id, user)
    if access is None:
        return None
    return user, device_session, *access


async def _close(websocket: WebSocket, code: int, reason: str | None) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except RuntimeError:
        # Already closed (attach takeover / PTY exit); second close raises.
        pass
    except OSError as exc:
        if exc.errno != errno.EPIPE:
            logger.error("Failed to close websocket cleanly: %s", exc)


@router.websocket("/{sandbox_id}/terminal")
async def terminal_websocket(
    websocket: WebSocket,
    sandbox_id: str,
) -> None:
    # After accept: first frame = auth; then raw PTY stdin or JSON control
    # (init/refresh/resize/close/detach). 30s receive timeout → keepalive ping.
    authenticated = await _authenticate(websocket, sandbox_id)
    if authenticated is None:
        return
    user, device_session, provider_type, workspace_path = authenticated

    # worktree_cwd lands the shell in a worktree-backed chat's tree, not root.
    try:
        cwd = normalize_relative_path(websocket.query_params.get("cwd"))
    except ValueError:
        await websocket.close(code=WS_CLOSE_INVALID_CWD, reason="Invalid terminal cwd")
        return

    terminal_id = websocket.query_params.get("terminalId") or DEFAULT_TERMINAL_ID
    session = await terminal_session_registry.get_or_create(
        user_id=str(user.id),
        sandbox_id=sandbox_id,
        terminal_id=terminal_id,
        cwd=cwd,
        provider_type=provider_type,
        workspace_path=workspace_path,
    )

    serve = asyncio.create_task(serve_terminal(websocket, session, device_session))
    watchdog = asyncio.create_task(device_session.watch())
    close_code, close_reason = 1000, None
    try:
        await asyncio.wait({serve, watchdog}, return_when=asyncio.FIRST_COMPLETED)
        if watchdog.done() or not serve.result():
            close_code, close_reason = WS_CLOSE_AUTH_FAILED, "Device revoked"
    except WebSocketDisconnect:
        pass
    finally:
        serve.cancel()
        watchdog.cancel()
        await asyncio.gather(serve, watchdog, return_exceptions=True)
        if session.active_websocket is websocket:
            await session.detach()
        await _close(websocket, close_code, close_reason)


async def serve_terminal(
    websocket: WebSocket,
    session: TerminalSessionRecord,
    device_session: DeviceSession,
) -> bool:
    while True:
        try:
            message = await asyncio.wait_for(
                websocket.receive(), timeout=WS_RECEIVE_TIMEOUT_SECONDS
            )
        except asyncio.TimeoutError:
            try:
                await websocket.send_text(json.dumps({"type": WS_MSG_PING}))
            except (RuntimeError, OSError):
                # Dead peer: return so the caller detaches instead of raising.
                return True
            continue

        if message.get("type") == "websocket.disconnect":
            return True
        if not await device_session.is_active():
            return False

        if "bytes" in message:
            session.enqueue_input(message["bytes"])
            continue

        if "text" not in message:
            continue

        try:
            data = json.loads(message["text"])
        except json.JSONDecodeError:
            continue

        if not isinstance(data, dict):
            continue

        data_type = data.get("type")
        if not data_type:
            continue

        if data_type == WS_MSG_INIT:
            rows = parse_pty_dimension(
                data.get("rows"),
                default=DEFAULT_PTY_ROWS,
                min_value=1,
                max_value=500,
            )
            cols = parse_pty_dimension(
                data.get("cols"),
                default=DEFAULT_PTY_COLS,
                min_value=1,
                max_value=500,
            )

            await session.ensure_started(rows, cols)
            await session.attach(websocket)

            await websocket.send_text(
                json.dumps(
                    {
                        "type": WS_MSG_INIT,
                        "id": session.pty_id,
                        "rows": rows,
                        "cols": cols,
                    }
                )
            )

        elif data_type == WS_MSG_REFRESH:
            # Client-driven repaint once xterm is sized (not at init — race
            # with reconnect). Via tmux, not pane stdin (TUI would swallow keys).
            await session.refresh_tmux_client()

        elif data_type == WS_MSG_RESIZE:
            rows = parse_pty_dimension(
                data.get("rows"),
                default=0,
                min_value=0,
                max_value=500,
            )
            cols = parse_pty_dimension(
                data.get("cols"),
                default=0,
                min_value=0,
                max_value=500,
            )
            if rows > 0 and cols > 0:
                await session.resize(rows, cols)
        elif data_type == WS_MSG_CLOSE:
            await session.terminate()
            return True
        elif data_type == WS_MSG_DETACH:
            return True


@router.websocket("/{sandbox_id}/browser")
async def browser_websocket(websocket: WebSocket, sandbox_id: str) -> None:
    authenticated = await _authenticate(websocket, sandbox_id)
    if authenticated is None:
        return
    _user, device_session, provider_type, workspace_path = authenticated

    sandbox = browser_registry.sandbox(sandbox_id, provider_type, workspace_path)
    viewer = BrowserViewer(websocket)
    sandbox.attach(viewer)
    serve = asyncio.create_task(
        serve_browser(websocket, sandbox, viewer, device_session)
    )
    writer = asyncio.create_task(viewer.run())
    watchdog = asyncio.create_task(device_session.watch())
    close_code, close_reason = 1000, None
    try:
        await asyncio.wait(
            {serve, writer, watchdog}, return_when=asyncio.FIRST_COMPLETED
        )
        if watchdog.done() or (serve.done() and not serve.result()):
            close_code, close_reason = WS_CLOSE_AUTH_FAILED, "Device revoked"
        elif writer.done():
            close_code = writer.result()
            if close_code == WS_CLOSE_SLOW_VIEWER:
                close_reason = "Frames were not acknowledged"
    except WebSocketDisconnect:
        pass
    finally:
        for task in (serve, writer, watchdog):
            task.cancel()
        await asyncio.gather(serve, writer, watchdog, return_exceptions=True)
        await sandbox.detach(viewer)
        await _close(websocket, close_code, close_reason)


async def serve_browser(
    websocket: WebSocket,
    sandbox: BrowserSandbox,
    viewer: BrowserViewer,
    device_session: DeviceSession,
) -> bool:
    while True:
        try:
            message = await asyncio.wait_for(
                websocket.receive(), timeout=WS_RECEIVE_TIMEOUT_SECONDS
            )
        except asyncio.TimeoutError:
            viewer.send(BrowserPingMessage())
            continue
        if message.get("type") == "websocket.disconnect":
            return True
        if not await device_session.is_active():
            return False
        text = message.get("text")
        if not isinstance(text, str):
            continue
        if len(text.encode()) > MAX_BROWSER_MESSAGE_BYTES:
            viewer.send(BrowserCookiesFailedMessage(id=None, error=TOO_LARGE_ERROR))
            continue
        try:
            parsed = BROWSER_CLIENT_MESSAGE.validate_json(text)
        except ValidationError:
            _reject_cookie_request(viewer, text)
            continue
        await sandbox.handle_message(viewer, parsed)


def _reject_cookie_request(viewer: BrowserViewer, text: str) -> None:
    try:
        request: Any = json.loads(text)
    except (ValueError, RecursionError):
        return
    if (
        not isinstance(request, dict)
        or not isinstance(request.get("type"), str)
        or request["type"] not in COOKIE_MESSAGE_TYPES
    ):
        return
    request_id = request.get("id")
    if not isinstance(request_id, str) or not re.fullmatch(
        REQUEST_ID_PATTERN, request_id
    ):
        request_id = None
    viewer.send(BrowserCookiesFailedMessage(id=request_id, error=INVALID_COOKIES_ERROR))
