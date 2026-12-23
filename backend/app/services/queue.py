import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import Any, ClassVar, Generic, TypeVar, cast
from uuid import UUID, uuid4

from pydantic import BaseModel

from app.constants import (
    QUEUE_SEND_NOW_TTL_SECONDS,
    REDIS_KEY_CHANNEL_QUEUE,
    REDIS_KEY_CHAT_QUEUE,
    REDIS_KEY_CHAT_QUEUE_SEND_NOW,
)
from app.models.schemas.queue import (
    QueueAddResponse,
    QueuedChannelMessage,
    QueuedMessage,
    QueuedMessageEdit,
)
from app.services.pairing import PairingService
from app.utils.cache import CacheError, CacheStore, cache_connection

logger = logging.getLogger(__name__)

ItemT = TypeVar("ItemT", bound=BaseModel)


class BaseQueueService(Generic[ItemT]):
    key_template: ClassVar[str]
    item_type: type[ItemT]
    # Serializes per-queue read-modify-write; single uvicorn worker only
    # (entrypoint.sh). Locks are retained for the process lifetime.
    _locks: ClassVar[dict[str, asyncio.Lock]] = {}

    def __init__(self, cache: CacheStore):
        self.cache = cache

    def _lock(self, queue_id: str) -> asyncio.Lock:
        return self._locks.setdefault(self._queue_key(queue_id), asyncio.Lock())

    def _queue_key(self, queue_id: str) -> str:
        return self.key_template.format(queue_id=queue_id)

    async def _read_queue(self, key: str) -> list[dict[str, Any]]:
        raw = await self.cache.get(key)
        if not raw:
            return []
        return [
            {"device_ids": [], **item}
            for item in cast(list[dict[str, Any]], json.loads(raw))
        ]

    async def _write_queue(self, key: str, queue: list[dict[str, Any]]) -> None:
        if not queue:
            await self.cache.delete(key)
        else:
            await self.cache.set(key, json.dumps(queue))

    @staticmethod
    def add_devices(item: dict[str, Any], device_ids: frozenset[UUID]) -> None:
        item["device_ids"] = sorted({*item["device_ids"], *map(str, device_ids)})

    async def add_message(
        self,
        queue_id: str,
        message: BaseModel,
        attachments: list[dict[str, Any]] | None = None,
    ) -> QueueAddResponse:
        async with self._lock(queue_id):
            key = self._queue_key(queue_id)
            queue = await self._read_queue(key)
            return await self._append(
                key,
                queue,
                {**message.model_dump(mode="json"), "attachments": attachments},
            )

    async def add_message_once(
        self, queue_id: str, message: BaseModel, automation_id: UUID
    ) -> QueueAddResponse | None:
        # At most one pending item per automation, so a stalled target can't pile
        # up a run per slot.
        async with self._lock(queue_id):
            key = self._queue_key(queue_id)
            queue = await self._read_queue(key)
            if any(item.get("automation_id") == str(automation_id) for item in queue):
                return None
            return await self._append(
                key,
                queue,
                {
                    **message.model_dump(mode="json"),
                    "attachments": None,
                    "automation_id": str(automation_id),
                },
            )

    async def _append(
        self, key: str, queue: list[dict[str, Any]], item: dict[str, Any]
    ) -> QueueAddResponse:
        message_id = uuid4()
        queued_at = datetime.now(timezone.utc)
        queue.append(
            {**item, "id": str(message_id), "queued_at": queued_at.isoformat()}
        )
        await self._write_queue(key, queue)
        return QueueAddResponse(id=message_id, queued_at=queued_at)

    async def get_queue(self, queue_id: str) -> list[ItemT]:
        key = self._queue_key(queue_id)
        queue = await self._read_queue(key)
        return [self.item_type.model_validate(item) for item in queue]

    async def update_message(
        self, queue_id: str, message_id: str, update: QueuedMessageEdit
    ) -> ItemT | None:
        async with self._lock(queue_id):
            key = self._queue_key(queue_id)
            queue = await self._read_queue(key)

            for item in queue:
                if item["id"] == message_id:
                    device_ids = PairingService.edited_device_ids(
                        frozenset(map(UUID, item["device_ids"])),
                        update.device_ids,
                        bool(item["attachments"]) or item["content"] == update.content,
                    )
                    item["content"] = update.content
                    item["device_ids"] = sorted(map(str, device_ids))
                    await self._write_queue(key, queue)
                    updated: ItemT = self.item_type.model_validate(item)
                    return updated

            return None

    async def delete_message(
        self, queue_id: str, message_id: str
    ) -> dict[str, Any] | None:
        async with self._lock(queue_id):
            key = self._queue_key(queue_id)
            queue = await self._read_queue(key)
            removed = next((item for item in queue if item["id"] == message_id), None)
            if removed is None:
                return None

            await self._write_queue(
                key, [item for item in queue if item["id"] != message_id]
            )
            return removed

    async def clear_queue(self, queue_id: str) -> None:
        # Locked so a concurrent pop's _write_queue can't resurrect the key.
        async with self._lock(queue_id):
            key = self._queue_key(queue_id)
            await self.cache.delete(key)

    @classmethod
    async def clear_queues(cls, queue_ids: list[str]) -> None:
        # Runs after the owner's delete commits; a stale key beats failing it.
        try:
            async with cache_connection() as cache:
                service = cls(cache)
                for queue_id in queue_ids:
                    await service.clear_queue(queue_id)
        except CacheError as exc:
            logger.error("Failed to clear queues %s: %s", queue_ids, exc)

    async def pop_next_message(self, queue_id: str) -> dict[str, Any] | None:
        async with self._lock(queue_id):
            key = self._queue_key(queue_id)
            queue = await self._read_queue(key)

            if not queue:
                return None

            next_msg = queue[0]
            await self._write_queue(key, queue[1:])
            return next_msg

    async def requeue_message(
        self,
        queue_id: str,
        message_data: dict[str, Any],
        only_if: Callable[[], Awaitable[bool]] | None = None,
    ) -> bool:
        # Front of queue so a failed process is retried next.
        async with self._lock(queue_id):
            # Checked under the lock: a delete committing later clears after the write.
            if only_if is not None and not await only_if():
                return False
            key = self._queue_key(queue_id)
            queue = await self._read_queue(key)
            automation_id = message_data.get("automation_id")
            if automation_id is not None:
                # A run that landed while this item was out added its own copy.
                queue = [
                    item for item in queue if item.get("automation_id") != automation_id
                ]
            queue.insert(0, message_data)
            await self._write_queue(key, queue)
            return True


class QueueService(BaseQueueService[QueuedMessage]):
    key_template = REDIS_KEY_CHAT_QUEUE
    item_type = QueuedMessage

    async def clear_queue(self, queue_id: str) -> None:
        async with self._lock(queue_id):
            await self.cache.delete(
                self._queue_key(queue_id),
                REDIS_KEY_CHAT_QUEUE_SEND_NOW.format(chat_id=queue_id),
            )

    async def mark_send_now(
        self, chat_id: str, message_id: str, device_ids: frozenset[UUID]
    ) -> bool:
        # Runtime checks this key to skip normal queue order.
        async with self._lock(chat_id):
            key = self._queue_key(chat_id)
            queue = await self._read_queue(key)
            item = next((item for item in queue if item["id"] == message_id), None)
            if item is None:
                return False
            if device_ids:
                self.add_devices(item, device_ids)
                await self._write_queue(key, queue)

            send_now_key = REDIS_KEY_CHAT_QUEUE_SEND_NOW.format(chat_id=chat_id)
            await self.cache.set(
                send_now_key, message_id, ex=QUEUE_SEND_NOW_TTL_SECONDS
            )
            return True

    async def pop_send_now_message(self, chat_id: str) -> dict[str, Any] | None:
        async with self._lock(chat_id):
            send_now_key = REDIS_KEY_CHAT_QUEUE_SEND_NOW.format(chat_id=chat_id)
            message_id = await self.cache.get(send_now_key)
            if not message_id:
                return None

            await self.cache.delete(send_now_key)

            key = self._queue_key(chat_id)
            queue = await self._read_queue(key)
            target = None
            remaining = []
            for item in queue:
                if item["id"] == message_id and target is None:
                    target = item
                else:
                    remaining.append(item)

            if target is None:
                return None

            await self._write_queue(key, remaining)
            return target


class ChannelQueueService(BaseQueueService[QueuedChannelMessage]):
    key_template = REDIS_KEY_CHANNEL_QUEUE
    item_type = QueuedChannelMessage
