from typing import Any, Literal

from agentrove_mcp.core import _current_workspace_id, _session, mcp
from client import AgentroveError

MEMORY_SEARCH_LIMIT = 10


def _memory_summary(memory: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": memory["id"],
        "scope": "global" if memory["workspace_id"] is None else "workspace",
        "title": memory["title"],
        "content": memory["content"],
        "pinned": memory["pinned"],
        "updated_at": memory["updated_at"][:10],
    }


@mcp.tool()
async def remember(
    title: str,
    content: str,
    scope: Literal["workspace", "global"] | None = None,
    memory_id: str | None = None,
    workspace_id: str | None = None,
) -> str:
    """Save a durable fact to the AgentRove memory shared by every agent and chat.

    Only for preferences, corrections, conventions and environment facts — not task
    progress. Search first and pass memory_id to update an existing memory instead of
    adding a duplicate. scope "workspace" ties it to workspace_id (default: this chat's
    workspace), "global" applies everywhere; new memories default to "workspace", and
    updates keep the existing scope unless scope is given. Title is 1-80 characters on
    one line, content 1-1200; keep one topic per memory. Don't write dates into content;
    the last-updated date is tracked automatically. Returns the memory id.
    """
    client, chat_id = _session()
    if scope is None and memory_id is None:
        scope = "workspace"
    body: dict[str, Any] = {"title": title, "content": content}
    if chat_id:
        body["chat_id"] = chat_id
    if scope == "workspace":
        workspace_id = workspace_id or await _current_workspace_id()
        if workspace_id is None:
            raise AgentroveError(
                "remember with scope 'workspace' requires workspace_id or an "
                "AgentRove chat session"
            )
        body["workspace_id"] = workspace_id
    elif scope == "global":
        body["workspace_id"] = None
    if memory_id:
        memory = await client.update_memory(memory_id, body)
    else:
        memory = await client.create_memory(body)
    saved_id: str = memory["id"]
    return saved_id


@mcp.tool()
async def search_memory(
    query: str, all_workspaces: bool = False
) -> list[dict[str, Any]]:
    """Search the shared AgentRove memory (case-insensitive whole words; any may match).

    Covers this chat's workspace plus global memories. Pass several relevant words, or
    an empty query to list them all. Hyphenated words, plurals and tenses match; rarer
    words and title words weigh more, and a word in every memory doesn't rank alone. Returns id, scope, title, content, pinned and
    updated_at (YYYY-MM-DD), best match first, then pinned, then newest (an empty query
    lists pinned first, then newest); a non-empty query returns the top 10.
    all_workspaces covers every workspace instead and adds each memory's workspace_id
    (null for global; map it to a name with list_workspaces). A sandboxed agent still
    gets only its own workspace.
    """
    client, _ = _session()
    workspace_id = None if all_workspaces else await _current_workspace_id()
    memories = await client.search_memories(query, workspace_id)
    if query.strip():
        memories = memories[:MEMORY_SEARCH_LIMIT]
    if all_workspaces:
        return [
            {**_memory_summary(m), "workspace_id": m["workspace_id"]} for m in memories
        ]
    return [_memory_summary(m) for m in memories]


@mcp.tool()
async def read_memories(memory_ids: list[str]) -> list[dict[str, Any]]:
    """Read memories by id, e.g. ones listed in the memory index of the first message.

    Returns the same fields as search_memory; ids that don't exist or aren't visible
    from this chat's workspace are left out.
    """
    client, _ = _session()
    workspace_id = await _current_workspace_id()
    memories = await client.read_memories(memory_ids, workspace_id)
    return [_memory_summary(m) for m in memories]


@mcp.tool()
async def forget(memory_id: str) -> dict[str, Any]:
    """Delete a memory from the shared AgentRove memory, e.g. one that turned out wrong."""
    client, _ = _session()
    await client.delete_memory(memory_id)
    return {"deleted": True}
