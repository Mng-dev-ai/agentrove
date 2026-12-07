from collections.abc import Sequence
from typing import Any
from uuid import UUID

from sqlalchemy import Row, Select, select

from app.models.db_models.chat import Chat, Message
from app.models.db_models.enums import MessageRole
from app.models.db_models.user import User
from app.models.db_models.workspace import Workspace
from app.models.schemas.chat import (
    ChatSearchMatch,
    ChatSearchResponse,
    ChatSearchResult,
)
from app.services.db import BaseDbService

# Context chars kept before a search match in snippets.
SEARCH_SNIPPET_CONTEXT_BEFORE = 30
SEARCH_SNIPPET_MAX_LENGTH = 160
# Safety cap on rows fetched for a single search — prevents a common query
# (e.g. "the") on heavy chat history from loading tens of thousands of rows.
SEARCH_MAX_ROWS = 5000


def group_search_rows(
    rows: Sequence[Row[Any]], key: str, limit: int, per_group_limit: int
) -> tuple[list[tuple[list[Row[Any]], int]], bool]:
    kept: dict[UUID, list[Row[Any]]] = {}
    counts: dict[UUID, int] = {}
    # Hitting the SQL cap means there may be older matches we never saw —
    # report truncation even if the per-group / group-cap loop never trips.
    truncated = len(rows) == SEARCH_MAX_ROWS

    for row in rows:
        group_id = getattr(row, key)
        if group_id not in kept:
            if len(kept) > limit:
                truncated = True
                break
            kept[group_id] = []
            counts[group_id] = 0

        counts[group_id] += 1
        if len(kept[group_id]) >= per_group_limit:
            truncated = True
            continue
        kept[group_id].append(row)

    # The loop only sets truncated when a NEW group would push us past the
    # lookahead cap; if we land at exactly limit+1 and the rows end there,
    # we still drop a group in the slice below — flag it.
    if len(kept) > limit:
        truncated = True
    return [
        (kept[group_id], counts[group_id]) for group_id in list(kept)[:limit]
    ], truncated


def build_snippet(content: str, query_lower: str) -> tuple[str, str, str]:
    # Window around first match; pre-split so consumers ignore codepoint vs UTF-16.
    idx = content.lower().find(query_lower)
    if idx < 0:
        # Shouldn't happen since the SQL filter matched, but fall back to head.
        return content[:SEARCH_SNIPPET_MAX_LENGTH], "", ""

    start = max(0, idx - SEARCH_SNIPPET_CONTEXT_BEFORE)
    end = start + SEARCH_SNIPPET_MAX_LENGTH
    match_end_in_content = idx + len(query_lower)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(content) else ""
    before = prefix + content[start:idx]
    # Slice the matched text out of the original content (preserves the
    # caller's case) instead of echoing query_lower.
    match_text = content[idx:match_end_in_content]
    after = content[match_end_in_content:end] + suffix
    return before, match_text, after


class ChatSearchService(BaseDbService[Chat]):
    @staticmethod
    def build_search_statement(
        user_id: UUID, query: str, workspace_id: UUID | None
    ) -> Select[Any]:
        visible_chats = (
            Chat.user_id == user_id,
            Chat.deleted_at.is_(None),
            Chat.is_visible(),
        )
        stmt = (
            select(
                Message.id,
                Message.chat_id,
                Message.role,
                Message.content_text,
                Message.created_at,
                Chat.title,
                Chat.workspace_id,
                Workspace.name.label("workspace_name"),
            )
            .join(Chat, Chat.id == Message.chat_id)
            .join(Workspace, Workspace.id == Chat.workspace_id)
            .where(
                *visible_chats,
                Message.deleted_at.is_(None),
                Message.content_text.contains(query, autoescape=True),
            )
            .order_by(Message.created_at.desc())
            .limit(SEARCH_MAX_ROWS)
        )
        if workspace_id is None:
            return stmt.where(
                Message.role.in_(tuple(MessageRole)),
                Message.chat_id.in_(select(Chat.id).where(*visible_chats)),
            )
        return stmt.where(Chat.workspace_id == workspace_id)

    async def search_messages(
        self,
        user: User,
        query: str,
        *,
        workspace_id: UUID | None = None,
        limit: int = 50,
        per_chat_limit: int = 5,
    ) -> ChatSearchResponse:
        # content_text search across the user's chats; group/cap in Python.
        workspace_id = self.agent_workspace_filter(user, workspace_id)

        async with self.session_factory() as db:
            result = await db.execute(
                self.build_search_statement(user.id, query, workspace_id)
            )
            rows = result.all()

        groups, truncated = group_search_rows(rows, "chat_id", limit, per_chat_limit)
        query_lower = query.lower()
        results = []
        for matches, match_count in groups:
            first = matches[0]
            chat_result = ChatSearchResult(
                chat_id=first.chat_id,
                chat_title=first.title,
                workspace_id=first.workspace_id,
                workspace_name=first.workspace_name,
                matches=[],
                match_count=match_count,
            )
            for row in matches:
                before, match_text, after = build_snippet(row.content_text, query_lower)
                chat_result.matches.append(
                    ChatSearchMatch(
                        message_id=row.id,
                        role=row.role,
                        snippet_before=before,
                        snippet_match=match_text,
                        snippet_after=after,
                        created_at=row.created_at,
                    )
                )
            results.append(chat_result)
        return ChatSearchResponse(results=results, truncated=truncated)
