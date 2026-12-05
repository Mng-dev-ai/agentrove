import json
import logging
from collections.abc import AsyncIterator
from typing import Any, cast
from uuid import UUID

from sqlalchemy import select

from app.constants import REDIS_KEY_USER_CHATS_LIVE, REDIS_KEY_USER_STREAMS_LIVE
from app.models.db_models.chat import Chat
from app.models.db_models.enums import StreamEventKind
from app.services.db import BaseDbService, SessionFactoryType
from app.services.message import MessageService
from app.services.streaming.types import StreamEnvelope, StreamEnvelopeKind
from app.utils.cache import CachePubSub, cache_connection, cache_pubsub

logger = logging.getLogger(__name__)


class ChatFeedService(BaseDbService[Chat]):
    def __init__(self, session_factory: SessionFactoryType | None = None) -> None:
        super().__init__(session_factory)
        self.message_service = MessageService(session_factory=self._session_factory)

    async def _replay_stream_backlog(
        self,
        chat_id: UUID,
        after_seq: int,
    ) -> AsyncIterator[dict[str, Any]]:
        # Catch-up after the client's last seq; terminal pruning keeps volume O(turns).
        page_size = 5000
        cursor = after_seq

        while True:
            backlog = await self.message_service.get_chat_events_after_seq(
                chat_id=chat_id,
                after_seq=cursor,
                limit=page_size,
            )
            if not backlog:
                return

            for event in backlog:
                yield self._build_stream_sse_event(
                    chat_id=event.chat_id,
                    message_id=event.message_id,
                    stream_id=event.stream_id,
                    seq=int(event.seq),
                    kind=cast(StreamEnvelopeKind, event.event_type),
                    payload=event.render_payload,
                )

            next_cursor = int(backlog[-1].seq)
            if next_cursor <= cursor:
                logger.warning(
                    "Non-increasing backlog seq for chat %s (cursor=%s, next=%s)",
                    chat_id,
                    cursor,
                    next_cursor,
                )
                return
            cursor = next_cursor

            if len(backlog) < page_size:
                return

    @staticmethod
    def _build_stream_sse_event(
        *,
        chat_id: UUID,
        message_id: UUID,
        stream_id: UUID,
        seq: int,
        kind: StreamEnvelopeKind,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        # SSE envelope shape; live path builds the same {id, event, data} from pre-serialized JSON.
        return {
            "id": str(seq),
            "event": StreamEventKind.STREAM.value,
            "data": StreamEnvelope.serialize(
                chat_id=chat_id,
                message_id=message_id,
                stream_id=stream_id,
                seq=seq,
                kind=kind,
                payload=payload,
            ),
        }

    async def filter_owned_chat_ids(
        self, user_id: UUID, chat_ids: list[UUID]
    ) -> set[UUID]:
        # Cursor chat ids come straight from the client — replay only chats the
        # user owns. One query instead of a per-chat get_chat fan-out.
        if not chat_ids:
            return set()
        async with self.session_factory() as db:
            result = await db.execute(
                select(Chat.id).filter(
                    Chat.id.in_(chat_ids),
                    Chat.user_id == user_id,
                    Chat.deleted_at.is_(None),
                    Chat.is_visible(),
                )
            )
            return set(result.scalars().all())

    async def _stream_live_user_envelopes(
        self,
        user_id: UUID,
        last_seq_by_chat: dict[str, int],
        live_pubsub: CachePubSub,
    ) -> AsyncIterator[dict[str, Any]]:
        # Live leg of the multiplexed feed: every envelope for the user arrives on
        # one channel and self-routes client-side via its chatId. Terminal events
        # end a single turn, not the connection — other chats keep streaming.
        while True:
            message = await live_pubsub.get_message(
                ignore_subscribe_messages=True, timeout=1.0
            )
            if not message or message.get("type") != "message":
                continue

            raw = message.get("data")
            if not raw:
                continue

            try:
                envelope = json.loads(raw)
            except (json.JSONDecodeError, TypeError):
                logger.warning("Malformed stream message for user %s", user_id)
                continue

            if isinstance(envelope, dict) and "channelId" in envelope:
                yield {"event": StreamEventKind.STREAM.value, "data": raw}
                continue

            if not isinstance(envelope, dict) or "seq" not in envelope:
                logger.warning("Stream message missing seq for user %s", user_id)
                continue

            chat_key = str(envelope.get("chatId") or "")
            if not chat_key:
                continue

            seq = int(envelope["seq"])
            # An untracked chat is a turn started after connect — the subscription
            # predates its first event, so that event is a safe seq baseline.
            last_seq = last_seq_by_chat.get(chat_key)
            if last_seq is not None:
                if seq <= last_seq:
                    continue

                # Gap detected — a pub/sub message was missed. Fall back to DB
                # to recover the skipped events before yielding this one.
                if seq > last_seq + 1:
                    async for event in self._replay_stream_backlog(
                        UUID(chat_key), last_seq
                    ):
                        yield event
                        last_seq = int(event["id"])
                    last_seq_by_chat[chat_key] = last_seq
                    if last_seq >= seq:
                        continue

            yield {
                "id": str(seq),
                "event": StreamEventKind.STREAM.value,
                "data": raw,
            }
            last_seq_by_chat[chat_key] = seq

    async def create_user_streams_feed(
        self, user_id: UUID, cursors: dict[UUID, int]
    ) -> AsyncIterator[dict[str, Any]]:
        # One SSE connection carrying every active stream for the user — per-chat
        # connections would exhaust the browser's 6-per-origin HTTP/1.1 pool once
        # several chats stream concurrently. Replays each cursor chat's backlog
        # from the DB, then switches to live pub/sub.
        last_seq_by_chat: dict[str, int] = {}
        try:
            async with cache_connection() as cache:
                channel = REDIS_KEY_USER_STREAMS_LIVE.format(user_id=user_id)
                async with cache_pubsub(cache, channel) as live_pubsub:
                    # Subscribe before replaying so nothing published mid-replay is
                    # lost; the live leg drops what replay already covered via seq.
                    for chat_id, after_seq in cursors.items():
                        last_seq_by_chat[str(chat_id)] = after_seq
                        async for item in self._replay_stream_backlog(
                            chat_id, after_seq
                        ):
                            yield item
                            last_seq_by_chat[str(chat_id)] = int(item["id"])

                    async for event in self._stream_live_user_envelopes(
                        user_id, last_seq_by_chat, live_pubsub
                    ):
                        yield event
        except Exception:
            # A transport failure isn't a turn failure, so no per-message error
            # event — ending the feed lets the client reconnect with fresh cursors.
            logger.error("User streams feed failed for %s", user_id, exc_info=True)

    async def create_chat_events_stream(
        self, user_id: UUID
    ) -> AsyncIterator[dict[str, Any]]:
        # Long-lived per-session feed of chat lifecycle events (chat_created,
        # stream_started) for activity happening out-of-band, e.g. via the MCP
        # server. Payloads pass through verbatim; the "kind" field inside them
        # discriminates. No backlog/replay: an event missed while disconnected
        # is recovered by the sidebar's next normal refetch.
        async with cache_connection() as cache:
            channel = REDIS_KEY_USER_CHATS_LIVE.format(user_id=user_id)
            async with cache_pubsub(cache, channel) as pubsub:
                while True:
                    message = await pubsub.get_message(
                        ignore_subscribe_messages=True, timeout=1.0
                    )
                    if not message or message.get("type") != "message":
                        continue
                    data = message.get("data")
                    if not data:
                        continue
                    yield {"event": "chat_event", "data": data}
