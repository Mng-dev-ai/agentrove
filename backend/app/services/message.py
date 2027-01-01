import json
import logging
from collections import defaultdict
from datetime import datetime, timezone
from collections.abc import Sequence
from typing import Any, cast
from uuid import UUID, uuid4

from sqlalchemy import LargeBinary, and_, case, delete, insert, or_, select, update
from sqlalchemy import cast as sql_cast
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only, selectinload

from app.models.db_models.chat import (
    Chat,
    ChatCheckpoint,
    Message,
    MessageAttachment,
    MessageEvent,
)
from app.models.db_models.enums import MessageRole, MessageStreamStatus
from app.models.schemas.chat import Message as MessageSchema
from app.models.schemas.pagination import CursorPaginatedResponse
from app.models.types import MessageAttachmentDict
from app.services.db import BaseDbService
from app.services.exceptions import ErrorCode, MessageException
from app.services.send_id import assistant_id_for
from app.services.streaming.types import (
    SNAPSHOT_EVENT_KINDS,
    StreamSnapshotAccumulator,
)
from app.utils.attachment_urls import AttachmentURL
from app.utils.cursor import Cursor, InvalidCursorError

logger = logging.getLogger(__name__)
OMITTED_TOOL_KEYS = ("result", "images")
EVENT_REPLAY_PAGE_SIZE = 500


class MessageService(BaseDbService[Message]):
    TERMINAL_SIGNAL_KINDS = ("complete", "cancelled", "error", "queue_processing")

    @staticmethod
    def serialize_attachments(
        queued_msg: dict[str, Any],
        user_message: Message,
    ) -> list[dict[str, Any]] | None:
        if not queued_msg.get("attachments") or not user_message.attachments:
            return None

        return [
            {
                "id": str(att.id),
                "message_id": str(att.message_id),
                "file_url": att.file_url,
                "file_type": att.file_type,
                "filename": att.filename,
                "created_at": att.created_at.isoformat(),
            }
            for att in user_message.attachments
        ]

    async def create_message(
        self,
        chat_id: UUID,
        content: str,
        role: MessageRole,
        attachments: list[MessageAttachmentDict] | None = None,
        model_id: str | None = None,
        agent_kind: str | None = None,
        stream_status: MessageStreamStatus | None = None,
        app_notice: str | None = None,
        message_id: UUID | None = None,
    ) -> Message:
        # Assistants start empty (stream fills via update_message_snapshot); users go in whole.
        async with self.session_factory() as db:
            if role == MessageRole.ASSISTANT:
                content_text = ""
                content_render: dict[str, Any] = {"events": []}
            else:
                content_text = content
                content_render = {
                    "events": [
                        {"type": "user_text", "text": content}
                        if app_notice is None
                        else {"type": "app_notice", "text": app_notice}
                    ],
                }

            message_kwargs: dict[str, Any] = {
                "chat_id": chat_id,
                "content_text": content_text,
                "content_render": content_render,
                "last_seq": 0,
                "active_stream_id": None,
                "role": role,
                "model_id": model_id,
                "agent_kind": agent_kind,
            }
            if message_id is not None:
                message_kwargs["id"] = message_id
            if stream_status is not None:
                message_kwargs["stream_status"] = stream_status

            message = Message(**message_kwargs)
            db.add(message)
            await db.commit()
            await db.refresh(message)

            if attachments:
                for attachment_data in attachments:
                    await self._add_attachment(db, message.id, attachment_data)

                await db.commit()
                await db.refresh(message, ["attachments"])

            return message

    async def create_attachment(
        self,
        message_id: UUID,
        attachment_data: MessageAttachmentDict,
        attachment_id: UUID | None = None,
    ) -> MessageAttachment:
        async with self.session_factory() as db:
            attachment = await self._add_attachment(
                db, message_id, attachment_data, attachment_id
            )
            await db.commit()
            await db.refresh(attachment)
            return attachment

    async def create_attachment_if_in_progress(
        self, message_id: UUID, attachment_data: MessageAttachmentDict
    ) -> MessageAttachment | None:
        async with self.write_session() as db:
            stream_status = await db.scalar(
                select(Message.stream_status).where(
                    Message.id == message_id, Message.deleted_at.is_(None)
                )
            )
            if stream_status != MessageStreamStatus.IN_PROGRESS:
                return None
            attachment = await self._add_attachment(db, message_id, attachment_data)
            await db.flush()
            # Refreshed before the commit, so a failure here leaves no row behind.
            await db.refresh(attachment)
            await db.commit()
            return attachment

    @staticmethod
    async def _add_attachment(
        db: AsyncSession,
        message_id: UUID,
        attachment_data: MessageAttachmentDict,
        attachment_id: UUID | None = None,
    ) -> MessageAttachment:
        attachment = MessageAttachment(
            id=attachment_id or uuid4(),
            message_id=message_id,
            file_url=attachment_data["file_url"],
            file_path=attachment_data.get("file_path"),
            file_type=attachment_data["file_type"],
            filename=attachment_data.get("filename"),
        )
        db.add(attachment)
        await db.flush()
        attachment.file_url = AttachmentURL.build_preview_url(attachment.id)
        return attachment

    async def find_attachment(self, attachment_id: UUID) -> MessageAttachment | None:
        async with self.session_factory() as db:
            attachment = await db.scalar(
                select(MessageAttachment).where(MessageAttachment.id == attachment_id)
            )
            return cast(MessageAttachment | None, attachment)

    async def get_message(self, message_id: UUID) -> Message | None:
        async with self.session_factory() as db:
            query = (
                select(Message)
                .options(selectinload(Message.attachments))
                .filter(Message.id == message_id)
            )
            result = await db.execute(query)
            return cast(Message | None, result.scalar_one_or_none())

    async def find_sent_turn(
        self, chat_id: UUID, message_id: UUID
    ) -> tuple[UUID, UUID | None] | None:
        # The assistant message and checkpoint of the turn this user message started.
        assistant_id = assistant_id_for(message_id)
        sent_ids = Message.id.in_((message_id, assistant_id))
        async with self.session_factory() as db:
            result = await db.execute(
                select(Message.chat_id, Message.deleted_at).where(sent_ids)
            )
            rows = result.all()
            if not rows:
                return None
            if all(row.chat_id == chat_id for row in rows):
                if all(row.deleted_at is not None for row in rows):
                    # In a live chat only a failed start leaves deleted messages.
                    await db.execute(
                        delete(Message).where(
                            sent_ids,
                            Message.chat_id == chat_id,
                            Message.deleted_at.is_not(None),
                        )
                    )
                    await db.commit()
                    return None
                if len(rows) == 2 and all(row.deleted_at is None for row in rows):
                    checkpoint_id = await db.scalar(
                        select(ChatCheckpoint.id).where(
                            ChatCheckpoint.assistant_message_id == assistant_id
                        )
                    )
                    return assistant_id, checkpoint_id
        raise MessageException(
            "This message id is already in use. Send the message again.",
            error_code=ErrorCode.MESSAGE_ID_IN_USE,
            status_code=409,
        )

    async def get_message_chat_id(self, message_id: UUID) -> UUID | None:
        async with self.session_factory() as db:
            chat_id = await db.scalar(
                select(Message.chat_id).where(Message.id == message_id)
            )
            return cast(UUID | None, chat_id)

    async def get_message_render_json(self, message_id: UUID) -> bytes | None:
        async with self.session_factory() as db:
            render = await db.scalar(
                select(sql_cast(Message.content_render, LargeBinary)).where(
                    Message.id == message_id
                )
            )
            return cast(bytes | None, render)

    @staticmethod
    def select_tool_events(render: bytes, tool_id: str) -> bytes:
        tool_events = [
            event for event in json.loads(render).get("events", []) if event.get("tool")
        ]
        child_ids: defaultdict[str, set[str]] = defaultdict(set)
        for event in tool_events:
            if parent_id := event["tool"].get("parent_id"):
                child_ids[parent_id].add(event["tool"]["id"])
        selected: set[str] = set()
        pending = {tool_id}
        while pending:
            selected |= pending
            pending = {
                child_id for parent_id in pending for child_id in child_ids[parent_id]
            } - selected
        events = [event for event in tool_events if event["tool"]["id"] in selected]
        return json.dumps({"events": events}).encode()

    async def get_in_progress_assistant_message(self, chat_id: UUID) -> Message | None:
        message = await self.get_latest_assistant_message(chat_id)
        if message and message.stream_status == MessageStreamStatus.IN_PROGRESS:
            return message
        return None

    async def update_message_snapshot(
        self,
        message_id: UUID,
        *,
        content_text: str,
        content_render: dict[str, Any],
        last_seq: int,
        active_stream_id: UUID | None,
        stream_status: MessageStreamStatus | None = None,
        total_cost_usd: float | None = None,
        session_id: str | None = None,
        record_activity: bool = True,
    ) -> tuple[MessageStreamStatus, int | None] | None:
        # Periodic snapshot for reconnect hydration. Returns the winning (status,
        # duration_ms), or None for a missing row; duration is None until recorded.
        async with self.session_factory() as db:
            now = datetime.now(timezone.utc)
            values: dict[str, Any] = {
                "content_text": content_text,
                "content_render": content_render,
                # Monotonic guard: never regress last_seq if a late-arriving
                # flush races with a newer one (can happen during cancellation).
                "last_seq": case(
                    (Message.last_seq > last_seq, Message.last_seq),
                    else_=last_seq,
                ),
                "active_stream_id": active_stream_id,
                "updated_at": now,
            }
            if stream_status is not None:
                values["stream_status"] = stream_status
                # Record total run time once, at the terminal snapshot. created_at
                # marks run start — the empty assistant row is inserted before
                # streaming begins.
                if record_activity and stream_status != MessageStreamStatus.IN_PROGRESS:
                    created_at = await db.scalar(
                        select(Message.created_at).where(Message.id == message_id)
                    )
                    if created_at is not None:
                        values["duration_ms"] = int(
                            (now - created_at).total_seconds() * 1000
                        )
            if total_cost_usd is not None:
                values["total_cost_usd"] = total_cost_usd
            if session_id is not None:
                values["session_id"] = session_id

            result = await db.execute(
                update(Message)
                .where(
                    Message.id == message_id,
                    Message.stream_status == MessageStreamStatus.IN_PROGRESS,
                )
                .values(**values)
                .returning(Message.stream_status, Message.duration_ms)
            )
            row = result.one_or_none()
            if row is None:
                result = await db.execute(
                    select(Message.stream_status, Message.duration_ms).where(
                        Message.id == message_id
                    )
                )
                row = result.one_or_none()
                if row is None:
                    return None
                return row.stream_status, cast(int | None, row.duration_ms)

            # Terminal snapshot supersedes the event log: history renders from
            # content_render and event reads are seq-gated catch-up past
            # last_seq, so a finished message's events are never read again —
            # drop them so message_events doesn't grow unbounded.
            if (
                stream_status is not None
                and stream_status != MessageStreamStatus.IN_PROGRESS
            ):
                await db.execute(
                    delete(MessageEvent).where(MessageEvent.message_id == message_id)
                )

            await db.commit()
            return row.stream_status, cast(int | None, row.duration_ms)

    async def append_event_with_next_seq(
        self,
        *,
        chat_id: UUID,
        message_id: UUID,
        stream_id: UUID,
        event_type: str,
        render_payload: dict[str, Any],
        audit_payload: dict[str, Any] | None,
        record_activity: bool = True,
    ) -> int | None:
        # Allocate a gapless chat-scoped seq atomically via UPDATE...RETURNING;
        # clients use it as the SSE id for catch-up on reconnect.
        values: dict[str, Any] = {"last_event_seq": Chat.last_event_seq + 1}
        if not record_activity:
            # Self-assign to suppress the onupdate bump.
            values["updated_at"] = Chat.updated_at
        async with self.session_factory() as db:
            seq_result = await db.execute(
                update(Chat)
                .where(Chat.id == chat_id)
                .values(**values)
                .returning(Chat.last_event_seq)
            )
            next_seq = seq_result.scalar_one_or_none()
            if next_seq is None:
                raise MessageException(
                    "Chat not found",
                    error_code=ErrorCode.CHAT_NOT_FOUND,
                    details={"chat_id": str(chat_id)},
                    status_code=404,
                )
            next_seq = int(next_seq)

            if event_type in self.TERMINAL_SIGNAL_KINDS:
                existing_seq = await db.scalar(
                    select(MessageEvent.seq).where(
                        MessageEvent.message_id == message_id,
                        MessageEvent.event_type.in_(self.TERMINAL_SIGNAL_KINDS),
                    )
                )
                if existing_seq is not None:
                    return None

            now = datetime.now(timezone.utc)
            await db.execute(
                insert(MessageEvent).values(
                    id=uuid4(),
                    chat_id=chat_id,
                    message_id=message_id,
                    stream_id=stream_id,
                    seq=next_seq,
                    event_type=event_type,
                    render_payload=render_payload,
                    audit_payload=audit_payload,
                    created_at=now,
                    updated_at=now,
                )
            )

            await db.commit()
            return next_seq

    async def append_events_batch(
        self,
        *,
        chat_id: UUID,
        message_id: UUID,
        stream_id: UUID,
        events: Sequence[tuple[str, dict[str, Any], dict[str, Any] | None]],
    ) -> int:
        # Bulk variant: one UPDATE bumps Chat.last_event_seq by N and the
        # contiguous range is assigned to the inserts — cuts write amplification
        # during chunky agent output bursts.
        if not events:
            return 0

        count = len(events)
        async with self.session_factory() as db:
            seq_result = await db.execute(
                update(Chat)
                .where(Chat.id == chat_id)
                .values(last_event_seq=Chat.last_event_seq + count)
                .returning(Chat.last_event_seq)
            )
            end_seq = seq_result.scalar_one_or_none()
            if end_seq is None:
                raise MessageException(
                    "Chat not found",
                    error_code=ErrorCode.CHAT_NOT_FOUND,
                    details={"chat_id": str(chat_id)},
                    status_code=404,
                )
            end_seq = int(end_seq)
            start_seq = end_seq - count + 1

            now = datetime.now(timezone.utc)
            rows = [
                {
                    "id": uuid4(),
                    "chat_id": chat_id,
                    "message_id": message_id,
                    "stream_id": stream_id,
                    "seq": start_seq + i,
                    "event_type": event_type,
                    "render_payload": render_payload,
                    "audit_payload": audit_payload,
                    "created_at": now,
                    "updated_at": now,
                }
                for i, (event_type, render_payload, audit_payload) in enumerate(events)
            ]
            await db.execute(insert(MessageEvent), rows)
            await db.commit()
            return end_seq

    async def get_chat_messages(
        self,
        chat_id: UUID,
        cursor: str | None = None,
        limit: int = 20,
        *,
        omit_tool_results: bool = False,
        omit_live_tool_results: bool = False,
    ) -> CursorPaginatedResponse[MessageSchema]:
        # (created_at, id) tiebreak matters — user + empty-assistant pairs
        # created in the same tick share a timestamp.
        async with self.session_factory() as db:
            # Ordering whole rows makes SQLite copy content_render into its sorter.
            query = (
                select(Message.id, Message.created_at, ChatCheckpoint.id)
                .outerjoin(
                    ChatCheckpoint,
                    ChatCheckpoint.assistant_message_id == Message.id,
                )
                .filter(Message.chat_id == chat_id, Message.deleted_at.is_(None))
                .order_by(Message.created_at.desc(), Message.id.desc())
                .limit(limit + 1)
            )

            if cursor:
                try:
                    ts, mid = Cursor.decode(cursor)
                except InvalidCursorError:
                    raise MessageException(
                        "Invalid pagination cursor",
                        error_code=ErrorCode.VALIDATION_ERROR,
                        status_code=400,
                    )
                query = query.filter(
                    or_(
                        Message.created_at < ts,
                        and_(Message.created_at == ts, Message.id < mid),
                    )
                )

            rows = list((await db.execute(query)).all())
            has_more = len(rows) > limit
            page = rows[:limit]
            loaded = await db.execute(
                select(Message)
                .options(selectinload(Message.attachments))
                .filter(
                    Message.id.in_([message_id for message_id, _, _ in page]),
                    Message.deleted_at.is_(None),
                )
            )
            messages = {message.id: message for message in loaded.scalars()}

            items = []
            for message_id, _, checkpoint_id in page:
                message = messages.get(message_id)
                if message is None:
                    continue
                message.checkpoint_id = checkpoint_id
                item = MessageSchema.model_validate(message)
                omit_results = (
                    omit_live_tool_results
                    if message.stream_status == MessageStreamStatus.IN_PROGRESS
                    else omit_tool_results
                )
                if omit_results and message.role == MessageRole.ASSISTANT:
                    item = self._omit_tool_results(item)
                items.append(item)

            next_cursor = None
            if has_more:
                last_id, last_created_at, _ = page[-1]
                next_cursor = Cursor.encode(last_created_at, last_id)

            return CursorPaginatedResponse[MessageSchema](
                items=items,
                next_cursor=next_cursor,
                has_more=has_more,
            )

    @staticmethod
    def _omit_tool_results(item: MessageSchema) -> MessageSchema:
        # Tool results dominate history size and render only inside the expanded
        # trace, so they're fetched per message on demand.
        events = item.content_render.get("events", [])
        if not any(
            key in (event.get("tool") or {})
            for event in events
            for key in OMITTED_TOOL_KEYS
        ):
            return item
        folded: dict[str, dict[str, Any]] = {}
        compacted = []
        for event in events:
            tool = event.get("tool")
            if not tool:
                compacted.append(event)
                continue
            seen = folded.setdefault(tool.get("id"), {})
            slim = {}
            for key, value in tool.items():
                if key in OMITTED_TOOL_KEYS:
                    continue
                # The client fold keeps the prior input/title when a later
                # event omits them, so repeats of the folded value are dropped.
                # frontend/src/test/contentRenderCompaction.json holds both sides to it.
                if key in ("input", "title") and value not in (None, ""):
                    if seen.get(key) == value:
                        continue
                    seen[key] = value
                slim[key] = value
            compacted.append({**event, "tool": slim})
        return cast(
            MessageSchema,
            item.model_copy(
                update={
                    "content_render": {**item.content_render, "events": compacted},
                    "tool_results_omitted": True,
                }
            ),
        )

    async def get_latest_assistant_message(self, chat_id: UUID) -> Message | None:
        # Callers only read stream metadata; skip the multi-MB render blob.
        async with self.session_factory() as db:
            query = (
                select(Message)
                .options(
                    load_only(
                        Message.id,
                        Message.model_id,
                        Message.stream_status,
                        Message.active_stream_id,
                        Message.last_seq,
                        raiseload=True,
                    )
                )
                .filter(
                    Message.chat_id == chat_id,
                    Message.role == MessageRole.ASSISTANT,
                    Message.deleted_at.is_(None),
                )
                .order_by(Message.created_at.desc())
                .limit(1)
            )
            result = await db.execute(query)
            return cast(Message | None, result.scalar_one_or_none())

    async def get_chat_events_after_seq(
        self,
        chat_id: UUID,
        after_seq: int,
        limit: int = 500,
    ) -> list[MessageEvent]:
        async with self.session_factory() as db:
            query = (
                select(MessageEvent)
                .where(MessageEvent.chat_id == chat_id, MessageEvent.seq > after_seq)
                .order_by(MessageEvent.seq.asc())
                .limit(limit)
            )
            result = await db.execute(query)
            return list(result.scalars().all())

    @staticmethod
    async def read_message_events_after_seq(
        db: AsyncSession, message_id: UUID, after_seq: int, limit: int
    ) -> list[MessageEvent]:
        result = await db.execute(
            select(MessageEvent)
            .where(MessageEvent.message_id == message_id, MessageEvent.seq > after_seq)
            .order_by(MessageEvent.seq.asc())
            .limit(limit)
        )
        return list(result.scalars().all())

    @classmethod
    async def fold_past_checkpoint(
        cls, db: AsyncSession, message: Message
    ) -> tuple[StreamSnapshotAccumulator, int]:
        # Checkpoints lag the event log; fold committed events past the
        # checkpoint into its render.
        snapshot = StreamSnapshotAccumulator.from_render(
            message.content_render.get("events", [])
        )
        last_seq = message.last_seq
        while True:
            page = await cls.read_message_events_after_seq(
                db, message.id, last_seq, EVENT_REPLAY_PAGE_SIZE
            )
            for event in page:
                if event.event_type in SNAPSHOT_EVENT_KINDS:
                    snapshot.add_event(event.event_type, event.render_payload)
                last_seq = event.seq
            if len(page) < EVENT_REPLAY_PAGE_SIZE:
                return snapshot, last_seq

    async def get_permission_requests(
        self, message_id: UUID, request_ids: list[str]
    ) -> list[dict[str, Any]]:
        if not request_ids:
            return []
        async with self.session_factory() as db:
            result = await db.execute(
                select(MessageEvent)
                .where(
                    MessageEvent.message_id == message_id,
                    MessageEvent.event_type == "permission_request",
                )
                .order_by(MessageEvent.seq.asc())
            )
            events = result.scalars().all()
        # Providers may reuse a tool-call id within a turn; the latest ask wins.
        requests = {
            event.render_payload["request_id"]: {
                "request_id": event.render_payload["request_id"],
                "tool_name": event.render_payload["tool_name"],
                "tool_input": event.render_payload["tool_input"],
                "options": event.render_payload["data"]["options"],
                "seq": event.seq,
            }
            for event in events
            if event.render_payload["request_id"] in request_ids
        }
        return list(requests.values())

    async def get_attachment(
        self, attachment_id: UUID, db: AsyncSession
    ) -> MessageAttachment | None:
        # Takes an explicit session so AttachmentService can share the
        # request-scoped one. Eager-loads message.chat for the ownership check.
        result = await db.execute(
            select(MessageAttachment)
            .join(Message, Message.id == MessageAttachment.message_id)
            .join(Chat, Chat.id == Message.chat_id)
            .where(
                Chat.is_visible(),
                Message.deleted_at.is_(None),
                Chat.deleted_at.is_(None),
            )
            .options(selectinload(MessageAttachment.message).selectinload(Message.chat))
            .where(MessageAttachment.id == attachment_id)
        )
        return cast(MessageAttachment | None, result.scalar_one_or_none())

    async def discard_message_quietly(self, message_id: UUID) -> None:
        # Must not mask the original startup error.
        try:
            await self.soft_delete_message(message_id)
        except Exception:
            logger.exception("Failed to discard message %s", message_id)

    async def soft_delete_message(self, message_id: UUID) -> bool:
        async with self.session_factory() as db:
            now = datetime.now(timezone.utc)
            stmt = (
                update(Message)
                .where(Message.id == message_id, Message.deleted_at.is_(None))
                .values(deleted_at=now)
            )
            result = await db.execute(stmt)
            await db.commit()
            return int(getattr(result, "rowcount", 0)) > 0
