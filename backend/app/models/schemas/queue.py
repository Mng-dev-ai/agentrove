from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, Field

from app.models.schemas.chat import SplitsVideoAttachments
from app.models.types import PermissionMode
from app.prompts.system_prompt import DEFAULT_PERSONA_NAME
from app.utils.sandbox import BaseBranch

QUEUE_CONTENT_MAX_LENGTH = 100000


class QueueMessageContent(BaseModel):
    content: str = Field(..., min_length=1, max_length=QUEUE_CONTENT_MAX_LENGTH)


class QueuedMessageEdit(QueueMessageContent):
    device_ids: frozenset[UUID]


class QueuedMessageBase(QueuedMessageEdit):
    model_id: str = Field(..., min_length=1, max_length=255)
    permission_mode: PermissionMode = "bypassPermissions"
    thinking_mode: str | None = None
    worktree: bool = False
    base_branch: BaseBranch = None
    fast_mode: bool = False
    selected_persona_name: str = DEFAULT_PERSONA_NAME
    report_to_parent: bool = False


class QueuedMessage(QueuedMessageBase, SplitsVideoAttachments):
    id: UUID
    queued_at: datetime
    attachments: list[dict[str, Any]] | None = None


class QueuedChannelMessage(QueuedMessageEdit, SplitsVideoAttachments):
    id: UUID
    queued_at: datetime
    attachments: list[dict[str, Any]] | None = None


class QueueAddResponse(BaseModel):
    id: UUID
    queued_at: datetime
    send_now_failed: bool = False
    started: bool = False
