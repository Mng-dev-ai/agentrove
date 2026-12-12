from typing import Any, Literal

from agentrove_mcp.core import _current_workspace_id, _session, mcp


@mcp.tool()
async def list_chats(
    workspace_id: str | None = None,
    page: int = 1,
    per_page: int = 20,
    archived: bool = False,
) -> dict[str, Any]:
    """List existing chats for discovery, most recent first.

    Use a chat's id with send_message — as chat_id to continue it, or as parent_chat_id to
    add a sub-thread (only top-level chats, where parent_chat_id is null, can be parents).
    Filter by workspace_id to scope to one workspace. Archived chats are hidden unless
    archived=true, which lists only archived ones; send_message to an archived chat
    unarchives it. Returns id, title, workspace_id, parent_chat_id, sub_thread_count and
    updated_at, plus pagination.
    """
    client, _ = _session()
    data = await client.list_chats(
        workspace_id, page=page, per_page=per_page, archived=archived
    )
    chats = [
        {
            "id": c["id"],
            "title": c["title"],
            "workspace_id": c["workspace_id"],
            "parent_chat_id": c["parent_chat_id"],
            "sub_thread_count": c["sub_thread_count"],
            "updated_at": c["updated_at"],
        }
        for c in data["items"]
    ]
    return {
        "chats": chats,
        "page": data["page"],
        "pages": data["pages"],
        "total": data["total"],
    }


@mcp.tool()
async def search_chats(
    query: str, scope: Literal["workspace", "all"] = "workspace", limit: int = 10
) -> dict[str, Any]:
    """Search past chat transcripts for a phrase (case-insensitive substring, 2-200 chars).

    For recalling what was discussed or decided in earlier chats that nobody saved to
    memory — try search_memory first. scope "workspace" searches this chat's workspace,
    "all" searches every workspace. Newest first; returns up to `limit` chats (1-200),
    each with up to 5 matching message snippets. Read a hit in full with get_messages.
    truncated means more matches exist; narrow the query.
    """
    client, _ = _session()
    workspace_id = await _current_workspace_id() if scope == "workspace" else None
    data = await client.search_chats(query, workspace_id, limit)
    results = [
        {
            "chat_id": r["chat_id"],
            "title": r["chat_title"],
            "workspace_id": r["workspace_id"],
            "workspace_name": r["workspace_name"],
            "match_count": r["match_count"],
            "matches": [
                {
                    "message_id": m["message_id"],
                    "role": m["role"],
                    "snippet": m["snippet_before"]
                    + m["snippet_match"]
                    + m["snippet_after"],
                    "created_at": m["created_at"],
                }
                for m in r["matches"]
            ],
        }
        for r in data["results"]
    ]
    return {"results": results, "truncated": data["truncated"]}
