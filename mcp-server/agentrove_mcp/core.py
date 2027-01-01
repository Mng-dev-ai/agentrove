import functools
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import httpx
from mcp.server.fastmcp import FastMCP
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from starlette.types import Receive, Scope, Send

from client import DEFAULT_API_URL, AgentroveClient, AgentroveError, is_video

mcp = FastMCP("agentrove")


@functools.cache
def _env_client() -> AgentroveClient:
    # The backend mints a per-user token for the chat's owner at session spawn.
    access_token = os.environ.get("AGENTROVE_ACCESS_TOKEN")
    if not access_token:
        raise AgentroveError("AGENTROVE_ACCESS_TOKEN must be set")
    base_url = os.environ.get("AGENTROVE_API_URL", DEFAULT_API_URL)
    return AgentroveClient(base_url, access_token)


def _session() -> tuple[AgentroveClient, str | None]:
    """The API client and current chat id for this tool call.

    Over HTTP they come from the request (see HttpEndpoint); over stdio, from the
    env vars the backend sets when it spawns this process.
    """
    request = mcp.get_context().request_context.request
    if request is None:
        return _env_client(), os.environ.get("AGENTROVE_CURRENT_CHAT_ID")
    return request.state.agentrove_client, request.state.agentrove_chat_id


class _SandboxClient(AgentroveClient):
    async def attach_file(self, chat_id: str, path: str) -> dict[str, Any]:
        # HTTP callers are Docker sandbox agents: the file lives in their sandbox,
        # not on the backend's filesystem. A video is copied out of it before the
        # backend answers.
        timeout = httpx.Timeout(60.0, read=150.0 if is_video(path) else 60.0)
        return await self._request_object(
            "POST",
            f"/chat/chats/{chat_id}/attachments/sandbox",
            json={"path": path},
            timeout=timeout,
            expected=(201,),
        )


class HttpEndpoint:
    """ASGI app serving these tools over stateless streamable HTTP in the backend.

    The backend's McpAuthMiddleware authenticates the sandbox first and puts a
    short-lived token scoped to the sandbox's workspace, plus the current chat id,
    in the ASGI scope state; tool calls reach the REST API at api_url with that
    token. Request headers are never trusted for either.
    """

    def __init__(self, api_url: str) -> None:
        self._api_url = api_url
        self._session_manager: StreamableHTTPSessionManager | None = None

    @asynccontextmanager
    async def run(self) -> AsyncIterator[None]:
        # A session manager runs only once and FastMCP memoizes its own, so each
        # app lifespan gets a fresh one.
        self._session_manager = StreamableHTTPSessionManager(
            app=mcp._mcp_server, json_response=True, stateless=True
        )
        async with self._session_manager.run():
            yield

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if self._session_manager is None:
            raise RuntimeError("HttpEndpoint.run() must be active to serve requests")
        # Request.state is scope["state"], which the transport hands to tools.
        state = scope["state"]
        client = _SandboxClient(self._api_url, state["agentrove_token"])
        state["agentrove_client"] = client
        try:
            await self._session_manager.handle_request(scope, receive, send)
        finally:
            await client.aclose()


async def _current_workspace_id() -> str | None:
    client, chat_id = _session()
    return (await client.get_chat(chat_id))["workspace_id"] if chat_id else None
