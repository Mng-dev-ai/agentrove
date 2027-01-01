from typing import Any

from agentrove_mcp.core import _session, mcp
from client import AgentroveError


@mcp.tool()
async def get_current_chat() -> dict[str, Any]:
    """Return the chat this MCP server is running inside, when known.

    Use its chat_id as send_message's parent_chat_id to create sub-threads under the
    current chat. Returns {"chat_id": null} if unknown (e.g. the server was launched
    standalone rather than for an AgentRove chat session).
    """
    _, chat_id = _session()
    return {"chat_id": chat_id}


@mcp.tool()
async def attach_file(path: str) -> dict[str, Any]:
    """Attach a local file to the current assistant message for the user to view or download.

    Use this for screenshots, audio, video and other output files the user should see
    or hear. Supported: PNG, JPEG, GIF, WebP, PDF, XLSX and MP3 files up to 5 MB, and
    MP4, M4V, MOV and WebM videos up to 256 MB.
    Accepts an absolute path (including /tmp) or a path relative to the session's
    working directory. The file is copied into chat storage and remains available
    after the sandbox is deleted. Requires an active turn in an AgentRove chat.
    """
    client, chat_id = _session()
    if not chat_id:
        raise AgentroveError("attach_file requires an AgentRove chat session")
    return await client.attach_file(chat_id, path)
