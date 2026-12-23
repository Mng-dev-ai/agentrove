import asyncio
from uuid import UUID, uuid5
from weakref import WeakValueDictionary

ASSISTANT_ID_NAMESPACE = UUID("3f0a5c1e-6f1b-4c57-9d0e-2b8f6a7d4e90")

# Single uvicorn worker only (entrypoint.sh).
_locks: WeakValueDictionary[tuple[UUID, UUID], asyncio.Lock] = WeakValueDictionary()


def assistant_id_for(user_message_id: UUID) -> UUID:
    return uuid5(ASSISTANT_ID_NAMESPACE, str(user_message_id))


def send_lock(chat_id: UUID, message_id: UUID) -> asyncio.Lock:
    return _locks.setdefault((chat_id, message_id), asyncio.Lock())
