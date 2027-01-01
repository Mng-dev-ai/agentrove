import asyncio
import logging
import math
from contextlib import AsyncExitStack
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID

from fastapi import UploadFile
from sqlalchemy import ColumnElement, func, or_, select, update, true
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, selectinload

from app.catalog import MODELS
from app.constants import REDIS_KEY_CHAT_CONTEXT_USAGE
from app.models.db_models.channel import Channel
from app.models.db_models.chat import Chat, ChatCheckpoint, Message, MessageAttachment
from app.models.db_models.enums import MessageRole, MessageStreamStatus
from app.models.db_models.user import User, UserSettings
from app.models.db_models.workspace import Workspace
from app.models.schemas.chat import Chat as ChatSchema
from app.models.schemas.chat import (
    ActiveStreamStatus,
    ChatCreate,
    ChatRequest,
    ChatUpdate,
)
from app.models.schemas.chat import Message as MessageSchema
from app.models.schemas.sandbox import (
    GitCommandResponse,
)
from app.models.schemas.pagination import (
    CursorPaginatedResponse,
    PaginatedResponse,
    PaginationParams,
)
from app.models.types import ChatCompletionResult, MessageAttachmentDict, PermissionMode
from app.prompts.system_prompt import DEFAULT_PERSONA_NAME, build_system_prompt_for_chat
from app.services.acp.adapters import (
    AGENT_ADAPTERS,
    UNSPECIFIED_PERMISSION_MODE,
    AgentAdapter,
)
from app.services.agent import AgentService
from app.services.chat_events import ChatEventPublisher
from app.services.db import BaseDbService, SessionFactoryType
from app.services.exceptions import ChatException, ErrorCode, MessageException
from app.services.fork import ForkService
from app.services.git import GitService
from app.services.handoff import HandoffService
from app.services.message import MessageService
from app.services.queue import QueueService
from app.services.sandbox import SandboxService
from app.services.sandbox_providers.registry import sandbox_provider_registry
from app.services.send_id import send_lock
from app.services.session_registry import session_registry
from app.services.storage import StorageService
from app.services.streaming.runtime import ChatStreamRuntime
from app.services.streaming.scaffold import TurnScaffold
from app.services.streaming.types import (
    ChannelMemberTurn,
    ChatStreamRequest,
)
from app.services.subthread_wake import subthread_wake
from app.services.user import UserService
from app.utils.cache import CacheError, cache_connection

logger = logging.getLogger(__name__)


class ChatService(BaseDbService[Chat]):
    def __init__(
        self,
        user_service: UserService,
        session_factory: SessionFactoryType | None = None,
    ) -> None:
        super().__init__(session_factory)
        self.message_service = MessageService(session_factory=self._session_factory)
        self._user_service = user_service

    @staticmethod
    def sandbox_for_workspace(workspace: Workspace) -> SandboxService:
        return SandboxService(
            sandbox_provider_registry.get(
                workspace.sandbox_provider, workspace.workspace_path
            )
        )

    async def get_user_chats(
        self,
        user: User,
        pagination: PaginationParams | None = None,
        workspace_id: UUID | None = None,
        pinned: bool | None = None,
        include_sub_threads: bool = False,
        archived: bool = False,
    ) -> PaginatedResponse[ChatSchema]:
        # Top-level chats by default (include_sub_threads=True adds sub-threads,
        # e.g. for composer @chat mentions); pinned first, then recency.
        if pagination is None:
            pagination = PaginationParams()
        workspace_id = self.agent_workspace_filter(user, workspace_id)

        async with self.session_factory() as db:
            base_filters = [
                Chat.user_id == user.id,
                Chat.deleted_at.is_(None),
                Chat.is_visible(),
            ]
            if archived:
                base_filters.append(Chat.archived_at.isnot(None))
            else:
                base_filters.append(Chat.archived_at.is_(None))
            if not include_sub_threads:
                base_filters.append(Chat.parent_chat_id.is_(None))
            if workspace_id is not None:
                base_filters.append(Chat.workspace_id == workspace_id)
            if pinned is True:
                base_filters.append(Chat.pinned_at.isnot(None))
            elif pinned is False:
                base_filters.append(Chat.pinned_at.is_(None))

            count_query = select(func.count(Chat.id)).filter(*base_filters)
            count_result = await db.execute(count_query)
            total = count_result.scalar() or 0

            offset = (pagination.page - 1) * pagination.per_page

            SubThread = aliased(Chat)
            sub_count_sq = (
                select(func.count())
                .where(
                    SubThread.parent_chat_id == Chat.id,
                    SubThread.deleted_at.is_(None),
                    SubThread.is_visible(),
                )
                .correlate(Chat)
                .scalar_subquery()
                .label("sub_thread_count")
            )

            query = (
                select(Chat, sub_count_sq)
                .options(selectinload(Chat.workspace))
                .filter(*base_filters)
                .order_by(Chat.pinned_at.desc().nulls_last(), Chat.updated_at.desc())
                .offset(offset)
                .limit(pagination.per_page)
            )
            result = await db.execute(query)
            rows = result.all()

            items = []
            for chat, sub_thread_count in rows:
                schema = ChatSchema.model_validate(chat)
                schema.sub_thread_count = sub_thread_count
                items.append(schema)

            return PaginatedResponse[ChatSchema](
                items=items,
                page=pagination.page,
                per_page=pagination.per_page,
                total=total,
                pages=math.ceil(total / pagination.per_page),
            )

    async def create_chat(
        self,
        user: User,
        chat_data: ChatCreate,
    ) -> Chat:
        async with self.write_session() as db:
            workspace_id = chat_data.workspace_id
            worktree_cwd: str | None = None

            if chat_data.parent_chat_id:
                parent = await self._attach_to_parent(
                    db, user, chat_data.parent_chat_id
                )
                workspace_id = parent.workspace_id
                # Sub-threads run in the parent's worktree so they see its
                # uncommitted changes (e.g. /review-branch on the parent's diff).
                worktree_cwd = parent.worktree_cwd

            self.require_agent_workspace(user, workspace_id)
            ws_result = await db.execute(
                select(Workspace).filter(
                    Workspace.id == workspace_id,
                    Workspace.user_id == user.id,
                    Workspace.deleted_at.is_(None),
                )
            )
            workspace = ws_result.scalar_one_or_none()
            if not workspace:
                raise ChatException(
                    "Workspace not found",
                    error_code=ErrorCode.WORKSPACE_NOT_FOUND,
                    details={"workspace_id": str(workspace_id)},
                    status_code=404,
                )

            return await self._commit_and_announce(
                db,
                Chat(
                    title=chat_data.title,
                    last_model_id=chat_data.model_id,
                    user_id=user.id,
                    workspace_id=workspace.id,
                    parent_chat_id=chat_data.parent_chat_id,
                    worktree_cwd=worktree_cwd,
                ),
            )

    async def fork_chat(
        self,
        chat_id: UUID,
        user: User,
        *,
        as_sub_thread: bool = False,
        title: str | None = None,
    ) -> Chat:
        # Write lock before reading the source: deleting it, or removing the
        # worktree it shares, checks for live references under the same lock, so
        # neither can land between this read and the insert.
        async with self.write_session() as db:
            source = await self._live_chat(db, chat_id, user)
            model_id = source.last_model_id
            model = MODELS.get(model_id or "")
            if (
                model_id is None
                or model is None
                or not AGENT_ADAPTERS[model.agent_kind].supports_fork
            ):
                raise ChatException(
                    "This chat's agent can't fork a conversation",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    status_code=400,
                )
            if as_sub_thread:
                await self._attach_to_parent(db, user, source.id)
            anchor = await HandoffService.latest_settled_turn(
                db, source.id, model.agent_kind
            )
            if anchor is None:
                raise ChatException(
                    "This chat has no finished turn to fork yet",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    status_code=409,
                )
            chat = await self._commit_and_announce(
                db,
                Chat(
                    title=title or f"Fork: {source.title}"[:255],
                    user_id=user.id,
                    workspace_id=source.workspace_id,
                    parent_chat_id=source.id if as_sub_thread else None,
                    worktree_cwd=source.worktree_cwd,
                    last_model_id=model_id,
                    last_permission_mode=source.last_permission_mode,
                    last_thinking_mode=source.last_thinking_mode,
                    last_fast_mode=source.last_fast_mode,
                    last_persona_name=source.last_persona_name,
                    forked_from_chat_id=source.id,
                    forked_from_title=source.title,
                    fork_source_session_id=anchor.session_id,
                    fork_agent_kind=model.agent_kind.value,
                ),
            )

        # Copy the source's session now rather than on the fork's first turn,
        # so the fork holds what the source knew at the click.
        config = await AgentService(self.session_factory).build_session_config(
            user=user,
            device_ids=user.device_ids,
            chat=chat,
            model_id=model_id,
            permission_mode=source.last_permission_mode
            or UNSPECIFIED_PERMISSION_MODE[model.agent_kind],
            session_id=None,
        )
        ForkService(self.session_factory).start(chat.id, config)
        return chat

    @staticmethod
    async def top_level_chat(
        db: AsyncSession, user: User, parent_id: UUID, child_kind: str
    ) -> Chat:
        parent_result = await db.execute(
            select(Chat).filter(
                Chat.id == parent_id,
                Chat.user_id == user.id,
                Chat.deleted_at.is_(None),
                Chat.is_visible(),
            )
        )
        parent: Chat | None = parent_result.scalar_one_or_none()
        if not parent:
            raise ChatException(
                "Parent chat not found",
                error_code=ErrorCode.CHAT_NOT_FOUND,
                details={"parent_chat_id": str(parent_id)},
                status_code=404,
            )
        if parent.parent_chat_id is not None:
            raise ChatException(
                f"Cannot create a {child_kind} of a sub-thread",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=400,
            )
        return parent

    @classmethod
    async def _attach_to_parent(
        cls, db: AsyncSession, user: User, parent_id: UUID
    ) -> Chat:
        parent = await cls.top_level_chat(db, user, parent_id, "sub-thread")
        # Ordering-only bump, not new parent content — carry read state
        # across it so an already-read parent doesn't flip to unread.
        was_read = not parent.unread
        now = datetime.now(timezone.utc)
        parent.updated_at = now
        if was_read:
            parent.last_viewed_at = now
        return parent

    async def promote_chat(self, chat_id: UUID, user: User) -> Chat:
        async with (
            ChatStreamRuntime.chat_start_slot(str(chat_id)) as reserved,
            self.write_session() as db,
        ):
            chat = await self._live_chat(db, chat_id, user)
            if chat.parent_chat_id is None:
                raise ChatException(
                    "Only a sub-thread can be promoted",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    status_code=400,
                )
            if (
                not reserved
                or await self.message_service.get_in_progress_assistant_message(chat.id)
            ):
                raise ChatException(
                    "This chat can be promoted when its turn finishes",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    status_code=409,
                )
            now = datetime.now(timezone.utc)
            chat.parent_chat_id = None
            chat.updated_at = now
            chat.last_viewed_at = now
            return await self._commit_and_announce(db, chat)

    async def _commit_and_announce(self, db: AsyncSession, chat: Chat) -> Chat:
        db.add(chat)
        await db.commit()
        result = await db.execute(
            select(Chat)
            .options(selectinload(Chat.workspace))
            .filter(Chat.id == chat.id)
        )
        loaded_chat: Chat = result.scalar_one()
        # Announce so open browser sessions can show chats created out-of-band
        # (e.g. via the MCP server) without a refresh.
        await ChatEventPublisher.publish(
            loaded_chat.user_id,
            {
                "kind": "chat_created",
                "chat": ChatSchema.model_validate(loaded_chat).model_dump(mode="json"),
            },
        )
        return loaded_chat

    async def get_sub_threads(self, chat_id: UUID, user: User) -> list[Chat]:
        # sub_thread_count defaults to 0 (nesting is one level only).
        async with self.session_factory() as db:
            parent_exists = await db.execute(
                select(Chat.id).filter(
                    Chat.id == chat_id,
                    Chat.user_id == user.id,
                    Chat.deleted_at.is_(None),
                    Chat.is_visible(),
                )
            )
            if not parent_exists.scalar_one_or_none():
                raise ChatException(
                    "Chat not found",
                    error_code=ErrorCode.CHAT_NOT_FOUND,
                    details={"chat_id": str(chat_id)},
                    status_code=404,
                )

            result = await db.execute(
                select(Chat)
                .options(selectinload(Chat.workspace))
                .filter(
                    Chat.parent_chat_id == chat_id,
                    Chat.user_id == user.id,
                    Chat.deleted_at.is_(None),
                    Chat.is_visible(),
                )
                .order_by(Chat.updated_at.desc())
            )
            return list(result.scalars().all())

    async def get_active_streams(
        self, user: User, chat_ids: list[UUID]
    ) -> list[ActiveStreamStatus]:
        # One ownership query for runtime-active chats, then in-progress message per survivor.
        async with self.session_factory() as db:
            result = await db.execute(
                select(Chat.id).filter(
                    Chat.id.in_(chat_ids),
                    Chat.user_id == user.id,
                    Chat.deleted_at.is_(None),
                    Chat.is_visible(),
                )
            )
            owned_ids = list(result.scalars().all())

        statuses: list[ActiveStreamStatus] = []
        for chat_id in owned_ids:
            message = await self.message_service.get_in_progress_assistant_message(
                chat_id
            )
            if message:
                statuses.append(
                    ActiveStreamStatus(
                        chat_id=chat_id,
                        message_id=message.id,
                        stream_id=message.active_stream_id,
                        last_seq=message.last_seq,
                    )
                )
        return statuses

    async def update_chat(
        self, chat_id: UUID, chat_update: ChatUpdate, user: User
    ) -> Chat:
        unarchived = False
        async with self.write_session() as db:
            chat = await self._live_chat(db, chat_id, user)
            root_id = chat.parent_chat_id or chat.id

            if chat_update.title is not None:
                chat.title = chat_update.title

            if chat_update.archived:
                await self._archive_family(db, chat)
            elif chat_update.archived is False:
                result = await db.execute(Chat.unarchive_family(root_id))
                unarchived = result.rowcount > 0

            if chat_update.pinned is not None:
                if chat_update.pinned and chat.archived_at is not None:
                    raise ChatException(
                        "An archived chat can't be pinned",
                        error_code=ErrorCode.VALIDATION_ERROR,
                        status_code=400,
                    )
                chat.pinned_at = (
                    datetime.now(timezone.utc) if chat_update.pinned else None
                )

            # Rename/pin/archive isn't new content — carry read state across the
            # updated_at bump so an already-read chat doesn't flip to unread.
            was_read = not chat.unread
            now = datetime.now(timezone.utc)
            chat.updated_at = now
            if was_read:
                chat.last_viewed_at = now
            await db.commit()

        if chat_update.archived:
            await ChatEventPublisher.publish_chat_archived(user.id, root_id)
        elif unarchived:
            await ChatEventPublisher.publish_chat_unarchived(user.id, root_id)
        return chat

    async def _archive_family(self, db: AsyncSession, chat: Chat) -> None:
        if chat.parent_chat_id is not None:
            raise ChatException(
                "Only a top-level chat can be archived",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=400,
            )
        sub_thread_ids = list(
            (
                await db.execute(
                    select(Chat.id).filter(
                        Chat.parent_chat_id == chat.id, Chat.deleted_at.is_(None)
                    )
                )
            ).scalars()
        )
        family_ids = [chat.id, *sub_thread_ids]
        # No start slot is held: the write lock orders any later start after this
        # commit, and that start unarchives the family.
        if any(
            ChatStreamRuntime.has_pending_start(str(family_id))
            or ChatStreamRuntime.has_pending_restore(str(family_id))
            or ChatStreamRuntime.has_active_chat(str(family_id))
            for family_id in family_ids
        ) or await self._has_in_progress_turn(family_ids):
            raise ChatException(
                "This chat can be archived when its turns finish",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=409,
            )
        await db.execute(
            update(Chat)
            .where(Chat.id.in_(family_ids))
            .values(
                archived_at=datetime.now(timezone.utc),
                pinned_at=None,
                updated_at=Chat.updated_at,
            )
        )

    async def archive_idle_chats(self) -> dict[str, Any]:
        async with self.session_factory() as db:
            opted_in = (
                await db.execute(
                    select(
                        UserSettings.user_id, UserSettings.auto_archive_idle_days
                    ).where(UserSettings.auto_archive_idle_days.isnot(None))
                )
            ).all()
        now = datetime.now(timezone.utc)
        archived = skipped = 0
        for user_id, idle_days in opted_in:
            try:
                user_archived, user_skipped = await self._archive_idle_chats_of(
                    user_id, now - timedelta(days=idle_days)
                )
            except Exception:
                logger.exception("Idle chat archive failed for user %s", user_id)
                continue
            archived += user_archived
            skipped += user_skipped
        return {"archived": archived, "skipped": skipped}

    async def _archive_idle_chats_of(
        self, user_id: UUID, cutoff: datetime
    ) -> tuple[int, int]:
        idle = self._idle_chat_filters(user_id, cutoff)
        async with self.session_factory() as db:
            chat_ids = list(
                (
                    await db.execute(
                        select(Chat.id).where(*idle).order_by(Chat.updated_at)
                    )
                ).scalars()
            )
        archived = skipped = 0
        for chat_id in chat_ids:
            async with self.write_session() as db:
                chat = (
                    await db.execute(select(Chat).where(Chat.id == chat_id, *idle))
                ).scalar_one_or_none()
                if chat is None:
                    continue
                try:
                    await self._archive_family(db, chat)
                except ChatException as e:
                    if e.status_code != 409:
                        raise
                    skipped += 1
                    continue
                await db.commit()
            archived += 1
            await ChatEventPublisher.publish_chat_archived(user_id, chat_id)
        return archived, skipped

    @staticmethod
    def _idle_chat_filters(
        user_id: UUID, cutoff: datetime
    ) -> list[ColumnElement[bool]]:
        # "Read" is the SQL mirror of Chat.unread, as in the sub-thread turn bump.
        SubThread = aliased(Chat)
        unread_sub_thread = (
            select(SubThread.id)
            .where(
                SubThread.parent_chat_id == Chat.id,
                SubThread.deleted_at.is_(None),
                SubThread.is_visible(),
                or_(
                    SubThread.last_viewed_at.is_(None),
                    SubThread.last_viewed_at < SubThread.updated_at,
                ),
            )
            .exists()
        )
        return [
            Chat.user_id == user_id,
            Chat.parent_chat_id.is_(None),
            Chat.is_visible(),
            Chat.deleted_at.is_(None),
            Chat.archived_at.is_(None),
            Chat.pinned_at.is_(None),
            Chat.last_viewed_at >= Chat.updated_at,
            Chat.updated_at < cutoff,
            ~unread_sub_thread,
        ]

    async def _has_in_progress_turn(self, chat_ids: list[UUID]) -> bool:
        for chat_id in chat_ids:
            if await self.message_service.get_in_progress_assistant_message(chat_id):
                return True
        return False

    async def get_chat(
        self, chat_id: UUID, user: User, *, include_channel: bool = False
    ) -> Chat:
        async with self.session_factory() as db:
            return await self._live_chat(
                db, chat_id, user, include_channel=include_channel
            )

    async def _live_chat(
        self,
        db: AsyncSession,
        chat_id: UUID,
        user: User,
        *,
        include_channel: bool = False,
    ) -> Chat:
        if not include_channel:
            access = Chat.is_visible()
        elif user.agent_token:
            access = self._member_access(user)
        else:
            access = true()
        # Workspace eager-loaded for sandbox_id; messages via /messages. sub_thread_count is caller-side.
        query = (
            select(Chat)
            .filter(
                Chat.id == chat_id,
                Chat.user_id == user.id,
                Chat.deleted_at.is_(None),
                access,
            )
            .options(
                selectinload(Chat.workspace),
            )
        )
        result = await db.execute(query)
        chat: Chat | None = result.scalar_one_or_none()

        if not chat:
            raise self._chat_not_found(chat_id)
        self.require_agent_workspace(user, chat.workspace_id)

        return chat

    @staticmethod
    def _chat_not_found(chat_id: UUID) -> ChatException:
        return ChatException(
            "Chat not found or you don't have permission to access it",
            error_code=ErrorCode.CHAT_NOT_FOUND,
            details={"chat_id": str(chat_id)},
            status_code=404,
        )

    async def mark_chat_viewed(self, chat_id: UUID) -> None:
        # Explicitly keep updated_at in place — the Base onupdate would otherwise
        # bump it, reordering the sidebar and re-flagging the chat unread.
        async with self.session_factory() as db:
            await db.execute(
                update(Chat)
                .where(Chat.id == chat_id)
                .values(
                    last_viewed_at=datetime.now(timezone.utc),
                    updated_at=Chat.updated_at,
                )
            )
            await db.commit()

    async def count_sub_threads(self, chat_id: UUID, user: User) -> int:
        async with self.session_factory() as db:
            result = await db.execute(
                select(func.count(Chat.id)).filter(
                    Chat.parent_chat_id == chat_id,
                    Chat.user_id == user.id,
                    Chat.deleted_at.is_(None),
                    Chat.is_visible(),
                )
            )
            return result.scalar() or 0

    async def get_title_source(self, chat_id: UUID) -> str | None:
        # First non-empty user message — avoids loading full history for titles.
        async with self.session_factory() as db:
            prompt = (
                await db.execute(
                    select(Message.content_text)
                    .filter(
                        Message.chat_id == chat_id,
                        Message.role == MessageRole.USER,
                        Message.deleted_at.is_(None),
                        func.trim(Message.content_text) != "",
                    )
                    .order_by(Message.created_at.asc())
                    .limit(1)
                )
            ).scalar_one_or_none()

        return prompt or None

    async def get_model_context_window(self, chat_id: UUID) -> int | None:
        last_msg = await self.message_service.get_latest_assistant_message(chat_id)
        model = MODELS.get(last_msg.model_id or "") if last_msg else None
        return model.context_window if model else None

    @staticmethod
    async def soft_delete_messages(
        db: AsyncSession, chat_ids: list[UUID], now: datetime
    ) -> None:
        await db.execute(
            update(Message)
            .where(Message.chat_id.in_(chat_ids), Message.deleted_at.is_(None))
            .values(deleted_at=now)
        )

    @staticmethod
    async def release_deleted_chats(chat_ids: list[UUID]) -> None:
        # Call only after the delete has committed: nothing here rolls back.
        queue_ids = [str(chat_id) for chat_id in chat_ids]
        await QueueService.clear_queues(queue_ids)
        try:
            async with cache_connection() as cache:
                for queue_id in queue_ids:
                    await cache.delete(
                        REDIS_KEY_CHAT_CONTEXT_USAGE.format(chat_id=queue_id)
                    )
        except CacheError as exc:
            logger.error(
                "Failed to clear context usage of chats %s: %s", queue_ids, exc
            )
        for queue_id in queue_ids:
            asyncio.create_task(session_registry.terminate(queue_id))

    @staticmethod
    async def _delete_linked_channels(
        user_id: UUID, parent_chat_ids: list[UUID]
    ) -> None:
        # Avoid circular import with channels/service.py.
        from app.services.channels.service import channel_service

        await channel_service.delete_linked(user_id, parent_chat_ids)

    async def delete_chat(self, chat_id: UUID, user: User) -> None:
        await self._delete_linked_channels(user.id, [chat_id])
        async with self.write_session() as db:
            chat = await self._live_chat(db, chat_id, user)
            await self._delete_live_chat(db, chat, user)

    async def discard_unused_sub_thread_fork(
        self, chat_id: UUID, user: User, queue_service: QueueService
    ) -> None:
        not_discardable = ChatException(
            "Only an unused sub-thread fork can be discarded",
            error_code=ErrorCode.VALIDATION_ERROR,
            status_code=409,
        )
        async with self.write_session() as db:
            chat = await self._live_chat(db, chat_id, user)
            has_message = await db.scalar(
                select(Message.id).filter(Message.chat_id == chat_id).limit(1)
            )
            queued = await queue_service.get_queue(str(chat_id))
            if (
                chat.parent_chat_id is None
                or chat.forked_from_chat_id is None
                or has_message is not None
                or queued
            ):
                raise not_discardable
            # Recorded only after the checks, so a used chat never looks busy; a
            # turn start that sees the record answers 404 instead of queueing.
            with ChatStreamRuntime.discard_record(str(chat_id)) as recorded:
                if not recorded:
                    raise not_discardable
                await self._delete_live_chat(db, chat, user)

    async def _delete_live_chat(self, db: AsyncSession, chat: Chat, user: User) -> None:
        chat_id = chat.id
        sandbox_id = chat.sandbox_id
        sandbox = self.sandbox_for_workspace(chat.workspace)
        now = datetime.now(timezone.utc)
        chat.deleted_at = now

        sub_thread_result = await db.execute(
            select(Chat.id, Chat.worktree_cwd).filter(
                Chat.parent_chat_id == chat_id,
                Chat.user_id == user.id,
                Chat.deleted_at.is_(None),
                Chat.is_visible(),
            )
        )
        sub_threads = sub_thread_result.all()
        sub_thread_ids = [row[0] for row in sub_threads]

        deleted_ids = [chat_id, *sub_thread_ids]

        if sub_thread_ids:
            await db.execute(
                update(Chat)
                .where(Chat.id.in_(sub_thread_ids))
                .values(deleted_at=now, updated_at=now)
            )
        await self.soft_delete_messages(db, deleted_ids, now)

        await db.flush()
        worktrees = await AgentService.unreferenced_worktrees(
            db,
            [
                (chat.workspace_id, cwd)
                for cwd in (chat.worktree_cwd, *(row[1] for row in sub_threads))
            ],
        )
        await db.commit()
        await self.release_deleted_chats(deleted_ids)
        # A channel linked since the first sweep committed before the delete.
        await self._delete_linked_channels(user.id, [chat_id])

        if sandbox_id:
            git_service = GitService(sandbox)
            for _, worktree_cwd in worktrees:
                asyncio.create_task(
                    git_service.remove_worktree(sandbox_id, worktree_cwd)
                )

    async def delete_all_chats(self, user: User) -> int:
        async with self.session_factory() as db:
            live_ids = list(
                (
                    await db.scalars(
                        select(Chat.id).filter(
                            Chat.user_id == user.id,
                            Chat.deleted_at.is_(None),
                            Chat.is_visible(),
                        )
                    )
                ).all()
            )
        await self._delete_linked_channels(user.id, live_ids)
        async with self.write_session() as db:
            chat_query = select(Chat.id, Chat.workspace_id, Chat.worktree_cwd).filter(
                Chat.user_id == user.id,
                Chat.deleted_at.is_(None),
                Chat.is_visible(),
            )
            result = await db.execute(chat_query)
            chat_rows = result.all()
            chat_ids = [row[0] for row in chat_rows]

            now = datetime.now(timezone.utc)

            await db.execute(
                update(Chat)
                .where(
                    Chat.user_id == user.id,
                    Chat.deleted_at.is_(None),
                    Chat.is_visible(),
                )
                .values(deleted_at=now)
            )

            await db.execute(
                update(Message)
                .where(
                    Message.chat_id.in_(
                        select(Chat.id).filter(
                            Chat.user_id == user.id, Chat.is_visible()
                        )
                    ),
                    Message.deleted_at.is_(None),
                )
                .values(deleted_at=now)
            )

            # Host sandboxes share the user's repo, so worktrees would
            # otherwise leak into the project.
            worktrees_by_workspace: dict[UUID, list[str]] = {}
            for ws_id, cwd in await AgentService.unreferenced_worktrees(
                db, [(row[1], row[2]) for row in chat_rows]
            ):
                worktrees_by_workspace.setdefault(ws_id, []).append(cwd)

            workspaces: list[Workspace] = []
            if worktrees_by_workspace:
                ws_result = await db.execute(
                    select(Workspace).filter(
                        Workspace.id.in_(worktrees_by_workspace.keys()),
                        Workspace.deleted_at.is_(None),
                    )
                )
                workspaces = list(ws_result.scalars().all())

            await db.commit()
            await self.release_deleted_chats(chat_ids)
            # A channel linked since the first sweep committed before the delete.
            await self._delete_linked_channels(user.id, chat_ids)

            for ws in workspaces:
                if ws.sandbox_id:
                    git_service = GitService(self.sandbox_for_workspace(ws))
                    for worktree_cwd in worktrees_by_workspace[ws.id]:
                        asyncio.create_task(
                            git_service.remove_worktree(ws.sandbox_id, worktree_cwd)
                        )

            return len(chat_ids)

    @staticmethod
    def _member_access(user: User) -> ColumnElement[bool]:
        if user.agent_chat_id is None:
            return Chat.is_visible()
        # An agent reaches its own member chat and the member chats of channels
        # linked to the chat its session runs in.
        return or_(
            Chat.is_visible(),
            Chat.id == user.agent_chat_id,
            Chat.channel_id.in_(
                select(Channel.id).where(Channel.parent_chat_id == user.agent_chat_id)
            ),
        )

    async def require_readable_chat(self, chat_id: UUID, user: User) -> None:
        async with self.session_factory() as db:
            workspace_id = await db.scalar(
                select(Chat.workspace_id).where(
                    Chat.id == chat_id,
                    Chat.user_id == user.id,
                    Chat.deleted_at.is_(None),
                    self._member_access(user),
                )
            )
            if workspace_id is None:
                raise ChatException(
                    "Chat not found or you don't have permission to access messages",
                    error_code=ErrorCode.CHAT_ACCESS_DENIED,
                    details={"chat_id": str(chat_id)},
                    status_code=403,
                )
            self.require_agent_workspace(user, workspace_id)

    async def get_chat_messages(
        self,
        chat_id: UUID,
        user: User,
        cursor: str | None = None,
        limit: int = 20,
        *,
        omit_tool_results: bool = False,
        omit_live_tool_results: bool = False,
    ) -> CursorPaginatedResponse[MessageSchema]:
        await self.require_readable_chat(chat_id, user)
        return await self.message_service.get_chat_messages(
            chat_id,
            cursor,
            limit,
            omit_tool_results=omit_tool_results,
            omit_live_tool_results=omit_live_tool_results,
        )

    async def attach_to_completed_message(
        self, message_id: UUID, attachment_id: UUID, file: UploadFile, user: User
    ) -> tuple[MessageAttachment, bool]:
        message = await self.message_service.get_message(message_id)
        if message is None or message.deleted_at is not None:
            raise MessageException("Message not found", status_code=404)
        chat = await self.get_chat(message.chat_id, user)
        if (
            message.role != MessageRole.ASSISTANT
            or message.stream_status != MessageStreamStatus.COMPLETED
        ):
            raise MessageException(
                "Only a completed assistant message accepts attachments",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=409,
            )
        existing = await self.message_service.find_attachment(attachment_id)
        if existing is not None:
            return self._require_attached_to(existing, message_id), False

        StorageService.require_document_extension(file.filename, file.content_type)
        storage = StorageService(self.sandbox_for_workspace(chat.workspace))
        saved = await storage.save_file(file, agent_kind=None, user_id=str(user.id))
        try:
            attachment = await self.message_service.create_attachment(
                message_id, saved, attachment_id
            )
        except Exception as error:
            existing = await self.message_service.find_attachment(attachment_id)
            if existing is None or existing.file_path != saved["file_path"]:
                storage.delete_file(saved["file_path"])
            if not isinstance(error, IntegrityError):
                raise
            if existing is None:
                raise MessageException("Message not found", status_code=404) from error
            return self._require_attached_to(existing, message_id), False
        await ChatEventPublisher.publish_message_attachment_added(
            user.id, chat.id, attachment
        )
        return attachment, True

    @staticmethod
    def _require_attached_to(
        attachment: MessageAttachment, message_id: UUID
    ) -> MessageAttachment:
        if attachment.message_id != message_id:
            raise MessageException(
                "This attachment id is already used on another message",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=409,
            )
        return attachment

    async def restore_checkpoint_all(
        self,
        message_id: UUID,
        user: User,
    ) -> GitCommandResponse:
        checkpoint, chat = await self._get_checkpoint_target(message_id, user)
        if checkpoint.head_ref is None:
            raise ChatException(
                "This checkpoint predates branch tracking and can't be restored "
                "safely.",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=409,
            )
        async with self.session_factory() as db:
            result = await db.execute(
                select(Chat.id).where(
                    or_(
                        Chat.id == chat.id,
                        (Chat.workspace_id == chat.workspace_id)
                        & (Chat.worktree_cwd == (checkpoint.cwd or None)),
                    )
                )
            )
            chat_ids = list(result.scalars().all())
        async with AsyncExitStack() as slots:
            for chat_id in chat_ids:
                reserved = await slots.enter_async_context(
                    ChatStreamRuntime.chat_start_slot(str(chat_id), restoring=True)
                )
                if not reserved:
                    raise ChatException(
                        "Cannot restore a checkpoint while a response is starting "
                        "or streaming in this worktree.",
                        error_code=ErrorCode.VALIDATION_ERROR,
                        status_code=409,
                    )
            git_service = GitService(self.sandbox_for_workspace(chat.workspace))
            return await git_service.restore_checkpoint_all(
                chat.workspace.sandbox_id,
                base_head=checkpoint.base_head,
                head_ref=checkpoint.head_ref,
                pre_run_diff=checkpoint.pre_run_diff,
                cwd=checkpoint.cwd,
            )

    async def send_queued_now(
        self,
        chat_id: UUID,
        message_id: UUID,
        device_ids: frozenset[UUID],
        queue_service: QueueService,
    ) -> None:
        if ChatStreamRuntime.has_pending_restore(str(chat_id)):
            raise ChatException(
                "Cannot send now while a checkpoint is being restored.",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=409,
            )
        found = await queue_service.mark_send_now(
            str(chat_id), str(message_id), device_ids
        )
        if not found:
            raise ChatException(
                "Queued message not found",
                error_code=ErrorCode.MESSAGE_NOT_FOUND,
                status_code=404,
            )

        if await ChatStreamRuntime.steer_send_now(str(chat_id)):
            return
        if ChatStreamRuntime.has_pending_start(str(chat_id)) or (
            ChatStreamRuntime.has_active_chat(str(chat_id))
            and not ChatStreamRuntime.has_completed_turn(str(chat_id))
        ):
            # Cancel so send-now is picked up without waiting for the current turn —
            # a reserved start consumes the flag at bootstrap and interrupts the same way.
            await session_registry.cancel_generation(str(chat_id))
        else:
            try:
                started = await ChatStreamRuntime.process_queue_after_turn(
                    str(chat_id), self.session_factory
                )
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.error(
                    "Failed to start idle send-now for chat %s: %s", chat_id, e
                )
                raise ChatException(
                    "Failed to start send-now execution",
                    error_code=ErrorCode.UNKNOWN_ERROR,
                    status_code=503,
                ) from e

            if not started and ChatStreamRuntime.has_pending_restore(str(chat_id)):
                raise ChatException(
                    "Cannot send now while a checkpoint is being restored.",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    status_code=409,
                )

    async def _get_checkpoint_target(
        self,
        message_id: UUID,
        user: User,
    ) -> tuple[ChatCheckpoint, Chat]:
        async with self.session_factory() as db:
            result = await db.execute(
                select(ChatCheckpoint, Chat)
                .join(Chat, Chat.id == ChatCheckpoint.chat_id)
                .options(selectinload(Chat.workspace))
                .where(
                    ChatCheckpoint.assistant_message_id == message_id,
                    Chat.user_id == user.id,
                    Chat.deleted_at.is_(None),
                    Chat.is_visible(),
                )
            )
            row = result.one_or_none()
            if row is None:
                raise ChatException(
                    "Checkpoint not found",
                    error_code=ErrorCode.MESSAGE_NOT_FOUND,
                    details={"message_id": str(message_id)},
                    status_code=404,
                )
            checkpoint, chat = row
            return checkpoint, chat

    async def send_message(
        self,
        request: ChatRequest,
        current_user: User,
        *,
        device_ids: frozenset[UUID],
    ) -> ChatCompletionResult:
        message_id = request.user_message_id
        if message_id is None:
            return await self.initiate_chat_completion(
                request, current_user, device_ids=device_ids
            )
        async with send_lock(message_id):
            chat = await self.get_chat(request.chat_id, current_user)
            turn = await self.message_service.find_sent_turn(chat.id, message_id)
            if turn is None:
                return await self.initiate_chat_completion(
                    request, current_user, device_ids=device_ids
                )
        assistant_id, checkpoint_id = turn
        return {
            "message_id": str(assistant_id),
            "chat_id": str(chat.id),
            # The client seeds its replay cursor from this.
            "last_seq": 0,
            "checkpoint_id": str(checkpoint_id) if checkpoint_id else None,
            "worktree_cwd": chat.worktree_cwd,
            "already_started": True,
        }

    async def initiate_chat_completion(
        self,
        request: ChatRequest,
        current_user: User,
        *,
        device_ids: frozenset[UUID],
        member_turn: ChannelMemberTurn | None = None,
        user_app_notice: str | None = None,
    ) -> ChatCompletionResult:
        if ChatStreamRuntime.has_pending_discard(str(request.chat_id)):
            raise self._chat_not_found(request.chat_id)
        async with ChatStreamRuntime.chat_start_slot(str(request.chat_id)) as reserved:
            if not reserved:
                raise ChatException(
                    "A response is already streaming for this chat. "
                    "Wait for it to finish or queue the message instead.",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    status_code=409,
                )
            return await self._initiate_chat_completion_reserved(
                request, current_user, member_turn, user_app_notice, device_ids
            )

    async def _initiate_chat_completion_reserved(
        self,
        request: ChatRequest,
        current_user: User,
        member_turn: ChannelMemberTurn | None,
        user_app_notice: str | None,
        device_ids: frozenset[UUID],
    ) -> ChatCompletionResult:
        user_settings = await self._user_service.get_user_settings(current_user.id)
        chat = await self.get_chat(
            request.chat_id, current_user, include_channel=member_turn is not None
        )
        if request.report_to_parent and chat.parent_chat_id is None:
            raise ChatException(
                "report_to_parent requires a sub-thread",
                error_code=ErrorCode.VALIDATION_ERROR,
                status_code=400,
            )
        attachments: list[MessageAttachmentDict] | None
        if member_turn is not None:
            attachments = member_turn.attachments
        elif request.attached_files or request.attached_uploads:
            ws_sandbox = self.sandbox_for_workspace(chat.workspace)
            attachments = await StorageService(ws_sandbox).save_attachments(
                request.attached_files or [],
                request.attached_uploads,
                agent_kind=MODELS[request.model_id].agent_kind,
                sandbox_id=chat.sandbox_id,
                user_id=str(current_user.id),
            )
        else:
            attachments = None

        # Bump ordering timestamps at initiation rather than first stream-event
        # persist — open sessions refetch the sidebar on the stream_started
        # broadcast and must already see the new order. Sub-threads bump their
        # parent too, since top-level ordering follows the parent.
        now = datetime.now(timezone.utc)
        async with self.session_factory() as db:
            if chat.parent_chat_id:
                # The parent bump is ordering-only, not new parent content —
                # advance the read marker in lockstep so an already-read parent
                # doesn't flip to unread (the sub-thread row flags its own turn).
                # The WHERE guard is the SQL mirror of "read" per Chat.unread —
                # keep them in sync if that property's boundary ever changes.
                await db.execute(
                    update(Chat)
                    .where(
                        Chat.id == chat.parent_chat_id,
                        Chat.is_visible(),
                        Chat.last_viewed_at >= Chat.updated_at,
                    )
                    .values(last_viewed_at=now)
                )
                await db.execute(
                    update(Chat)
                    .where(Chat.id == chat.parent_chat_id, Chat.is_visible())
                    .values(updated_at=now)
                )
            await db.execute(Chat.unarchive_family(chat.parent_chat_id or chat.id))
            # Record the turn's settings alongside the bump — the server-side
            # source of truth that MCP follow-ups and the UI inherit.
            await db.execute(
                ChatStreamRuntime.record_turn_settings(
                    chat.id,
                    model_id=request.model_id,
                    permission_mode=request.permission_mode,
                    thinking_mode=request.thinking_mode,
                    fast_mode=request.fast_mode,
                    persona_name=request.selected_persona_name,
                    updated_at=now,
                )
            )
            await db.commit()

        chat_id = chat.id

        # Validate before the scaffold writes any rows.
        model = MODELS[request.model_id]
        system_prompt = build_system_prompt_for_chat(
            user_settings,
            agent_kind=model.agent_kind,
            selected_persona_name=request.selected_persona_name,
            channel_member=member_turn is not None,
            agentrove_mcp=AgentAdapter.loads_agentrove_mcp(
                model.agent_kind,
                request.permission_mode,
                channel_member=member_turn is not None,
            ),
            sub_thread=chat.parent_chat_id is not None,
        )

        async with TurnScaffold.open(
            self.message_service,
            chat,
            prompt=request.prompt,
            model_id=request.model_id,
            attachments=attachments,
            worktree=request.worktree,
            base_branch=request.base_branch,
            session_factory=self._session_factory,
            channel_member=member_turn is not None,
            user_app_notice=user_app_notice,
            user_message_id=request.user_message_id,
        ) as (user_message, assistant_message, checkpoint_id):
            if request.report_to_parent:
                async with self.session_factory() as db:
                    await subthread_wake.owe_report(db, chat.id, device_ids)
                    await db.commit()
            task = await self._enqueue_chat_task(
                member_turn=member_turn,
                device_ids=device_ids,
                prompt=request.prompt,
                system_prompt=system_prompt,
                custom_instructions=user_settings.custom_instructions,
                chat=chat,
                permission_mode=request.permission_mode,
                model_id=request.model_id,
                session_id=chat.session_id,
                assistant_message_id=str(assistant_message.id),
                thinking_mode=request.thinking_mode,
                worktree=request.worktree,
                base_branch=request.base_branch,
                fast_mode=request.fast_mode,
                attachments=attachments,
                context_window=model.context_window,
                selected_persona_name=request.selected_persona_name,
                report_parent_id=str(chat.parent_chat_id)
                if request.report_to_parent and chat.parent_chat_id
                else None,
            )

        if member_turn is not None:
            member_turn.task_started(task)
        else:
            # Lets open sessions mark this chat "running" even when the turn was
            # started out-of-band (e.g. via the MCP server) with no client stream.
            await ChatEventPublisher.publish_stream_started(
                current_user.id,
                user_message,
                assistant_message,
                checkpoint_id,
                content=user_app_notice or user_message.content_text,
                app_notice=user_app_notice is not None,
                attachments=MessageService.serialize_attachments(
                    {"attachments": attachments}, user_message
                ),
                model_id=request.model_id,
                thinking_mode=request.thinking_mode,
                permission_mode=request.permission_mode,
                selected_persona_name=request.selected_persona_name,
                parent_chat_id=chat.parent_chat_id,
            )

        return {
            "message_id": str(assistant_message.id),
            "chat_id": str(chat_id),
            "last_seq": chat.last_event_seq,
            "checkpoint_id": str(checkpoint_id) if checkpoint_id else None,
            # The turn scaffold resolves the turn's cwd, so a worktree
            # requested this turn already exists here — surface it now instead
            # of making the client wait for the stream config event.
            "worktree_cwd": chat.worktree_cwd,
            "already_started": False,
        }

    async def _enqueue_chat_task(
        self,
        *,
        member_turn: ChannelMemberTurn | None,
        device_ids: frozenset[UUID],
        prompt: str,
        system_prompt: str,
        custom_instructions: str | None,
        chat: Chat,
        permission_mode: PermissionMode,
        model_id: str,
        session_id: str | None,
        assistant_message_id: str,
        thinking_mode: str | None,
        attachments: list[MessageAttachmentDict] | None,
        worktree: bool = False,
        base_branch: str | None = None,
        fast_mode: bool = False,
        context_window: int | None = None,
        selected_persona_name: str = DEFAULT_PERSONA_NAME,
        report_parent_id: str | None = None,
    ) -> asyncio.Task[str]:
        # Extracted so tests can override and run the stream synchronously.
        stream_attachments = (
            [dict(item) for item in attachments] if attachments else None
        )
        workspace = chat.workspace
        request = ChatStreamRequest(
            member_turn=member_turn,
            device_ids=device_ids,
            prompt=prompt,
            system_prompt=system_prompt,
            custom_instructions=custom_instructions,
            chat_data={
                "id": str(chat.id),
                "user_id": str(chat.user_id),
                "title": chat.title,
                "workspace_id": str(chat.workspace_id),
                "sandbox_id": workspace.sandbox_id,
                "workspace_path": workspace.workspace_path,
                "sandbox_provider": workspace.sandbox_provider,
                "session_id": chat.session_id,
                "session_agent_kind": chat.session_agent_kind,
                "worktree_cwd": chat.worktree_cwd,
                "parent_chat_id": str(chat.parent_chat_id)
                if chat.parent_chat_id
                else None,
                "fork_agent_kind": chat.fork_agent_kind,
            },
            permission_mode=permission_mode,
            model_id=model_id,
            context_window=context_window,
            session_id=session_id,
            assistant_message_id=assistant_message_id,
            thinking_mode=thinking_mode,
            worktree=worktree,
            base_branch=base_branch,
            fast_mode=fast_mode,
            attachments=stream_attachments,
            selected_persona_name=selected_persona_name,
            report_parent_id=report_parent_id,
        )
        return ChatStreamRuntime.start_background_chat(request=request)
