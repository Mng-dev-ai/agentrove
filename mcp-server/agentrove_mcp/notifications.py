from typing import Any

from agentrove_mcp.core import _session, mcp
from client import AgentroveError


@mcp.tool()
async def notify_user(title: str, body: str) -> dict[str, Any]:
    """Send the user a message in their AgentRove Inbox (and a push notification when enabled).

    Use it only for something unexpected the user should know before this turn ends
    (a bug or security issue, a blocker needing their input, a finding that changes the
    plan, a consequential decision made on their behalf). Not for progress or expected
    outcomes (pushed, opened a PR, CI passed, done): the final reply already triggers a
    completion push. Title is 1-80 characters, body 1-500.
    Returns the created item.
    """
    client, chat_id = _session()
    if not chat_id:
        raise AgentroveError("notify_user requires an AgentRove chat session")
    return await client.notify_user(chat_id, title, body)
