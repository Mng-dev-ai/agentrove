from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from fastapi import UploadFile
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    model_serializer,
)

from app.models.schemas.ai_model import IncomingModelId
from app.models.db_models.enums import AttachmentType, MessageRole, MessageStreamStatus
from app.models.types import PermissionMode
from app.prompts.system_prompt import DEFAULT_PERSONA_NAME
from app.utils.sandbox import BaseBranch


class MessageAttachmentBase(BaseModel):
    file_url: str
    file_type: AttachmentType
    filename: str | None = None


class MediaUrlOut(BaseModel):
    url: str


class MessageAttachment(MessageAttachmentBase):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    message_id: UUID
    created_at: datetime


class VideoUploadCreate(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)
    size: int = Field(..., ge=1)


class VideoUploadCreated(BaseModel):
    upload_id: str
    chunk_size: int


class VideoChunkWritten(BaseModel):
    complete: bool


class AttachedUpload(BaseModel):
    upload_id: str
    filename: str = Field(..., min_length=1, max_length=255)


def split_videos(
    attachments: list[dict[str, Any]] | None,
) -> tuple[list[dict[str, Any]] | None, list[dict[str, Any]] | None]:
    # (others, videos). None stays (None, None); a list always gives two lists.
    if attachments is None:
        return None, None
    others = [item for item in attachments if item["file_type"] != "video"]
    videos = [item for item in attachments if item["file_type"] == "video"]
    return others, videos


class SplitsVideoAttachments(BaseModel):
    # Released frontends crash on "video", so it leaves in its own field.
    @model_serializer(mode="wrap")
    def _split_videos(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        data: dict[str, Any] = handler(self)
        data["attachments"], data["video_attachments"] = split_videos(
            data["attachments"]
        )
        return data


class ChatRequest(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)

    prompt: str = Field(..., min_length=1, max_length=100000)
    chat_id: UUID
    user_message_id: UUID | None = None
    model_id: str = Field(..., min_length=1, max_length=255)
    permission_mode: PermissionMode = "bypassPermissions"
    thinking_mode: str | None = Field(None, max_length=50)
    worktree: bool = False
    base_branch: BaseBranch = None
    # Codex-only: 1.5x speed service tier via codex-acp's fast-mode config.
    fast_mode: bool = False
    selected_persona_name: str = Field(DEFAULT_PERSONA_NAME, max_length=100)
    attached_files: list[UploadFile] | None = None
    attached_uploads: list[AttachedUpload] = Field(default_factory=list)
    report_to_parent: bool = False


class MessageBase(BaseModel):
    content_text: str = ""
    content_render: dict[str, Any] = Field(default_factory=lambda: {"events": []})
    last_seq: int = 0
    active_stream_id: UUID | None = None
    role: MessageRole


class Message(MessageBase, SplitsVideoAttachments):
    model_config = ConfigDict(from_attributes=True, arbitrary_types_allowed=True)

    id: UUID
    chat_id: UUID
    created_at: datetime
    model_id: str | None = None
    stream_status: MessageStreamStatus | None = None
    duration_ms: int | None = None
    attachments: list[MessageAttachment] = Field(default_factory=list)
    checkpoint_id: UUID | None = None
    # History omits completed turns' tool results; the full render is fetched on demand.
    tool_results_omitted: bool = False


class ChatBase(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)


class ChatCreate(ChatBase):
    model_id: IncomingModelId = Field(..., min_length=1, max_length=255)
    workspace_id: UUID
    parent_chat_id: UUID | None = None


class ChatUpdate(BaseModel):
    title: str | None = Field(None, min_length=1, max_length=255)
    pinned: bool | None = None
    archived: bool | None = None


class Chat(ChatBase):
    model_config = ConfigDict(from_attributes=True, arbitrary_types_allowed=True)

    id: UUID
    user_id: UUID
    workspace_id: UUID
    sandbox_id: str
    created_at: datetime
    updated_at: datetime
    context_token_usage: int | None = None
    pinned_at: datetime | None = None
    archived_at: datetime | None = None
    worktree_cwd: str | None = None
    parent_chat_id: UUID | None = None
    channel_id: UUID | None = None
    sub_thread_count: int = 0
    session_agent_kind: str | None = None
    unread: bool = False
    last_model_id: str | None = None
    last_permission_mode: PermissionMode | None = None
    last_thinking_mode: str | None = None
    last_fast_mode: bool = False
    last_persona_name: str | None = None
    forked_from_chat_id: UUID | None = None
    forked_from_title: str | None = None


class ChatFork(BaseModel):
    as_sub_thread: bool = False
    title: str | None = Field(None, min_length=1, max_length=255)


class ContextUsage(BaseModel):
    tokens_used: int
    context_window: int
    percentage: float


class ChatCompletionResponse(BaseModel):
    chat_id: UUID
    message_id: UUID
    last_seq: int = 0
    checkpoint_id: UUID | None = None
    # Set when this turn bound a worktree — client can update UI without waiting.
    worktree_cwd: str | None = None
    already_started: bool = False


class EnhancePromptResponse(BaseModel):
    enhanced_prompt: str


class AskCodeRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=10000)
    code: str = Field(..., min_length=1, max_length=100000)
    # Editor selections only — chat-page text selections omit file identity.
    file_path: str | None = Field(None, min_length=1, max_length=1024)
    language: str | None = Field(None, min_length=1, max_length=64)
    start_line: int | None = Field(None, ge=1)
    end_line: int | None = Field(None, ge=1)
    model_id: IncomingModelId = Field(..., min_length=1, max_length=255)


class AskCodeResponse(BaseModel):
    answer: str


class GenerateTitleResponse(BaseModel):
    title: str


class PendingElicitation(BaseModel):
    request_id: str
    message: str
    tool_call_id: str | None
    requested_schema: dict[str, Any]


class PendingPermission(BaseModel):
    request_id: str
    tool_name: str
    tool_input: dict[str, Any]
    options: list[dict[str, Any]]
    seq: int


class ChatStatusResponse(BaseModel):
    has_active_task: bool
    message_id: UUID | None = None
    stream_id: UUID | None = None
    last_seq: int = 0
    pending_elicitations: list[PendingElicitation] = Field(default_factory=list)
    pending_permissions: list[PendingPermission] = Field(default_factory=list)


class ActiveStreamStatus(BaseModel):
    chat_id: UUID
    message_id: UUID
    stream_id: UUID | None = None
    last_seq: int = 0


class PermissionRespondResponse(BaseModel):
    success: bool


class ElicitationRespondRequest(BaseModel):
    request_id: str
    action: Literal["accept", "decline", "cancel"]
    content: dict[str, Any] | None = None


class SandboxAttachmentRequest(BaseModel):
    path: str = Field(min_length=1)


class ChatSearchMatch(BaseModel):
    message_id: UUID
    role: MessageRole
    # Pre-split: Python codepoints vs JS UTF-16 disagree on non-BMP offsets.
    snippet_before: str
    snippet_match: str
    snippet_after: str
    created_at: datetime


class ChatSearchResult(BaseModel):
    chat_id: UUID
    chat_title: str
    workspace_id: UUID
    workspace_name: str
    matches: list[ChatSearchMatch]
    match_count: int


class ChannelSearchMatch(BaseModel):
    message_id: UUID
    author: str | None
    snippet_before: str
    snippet_match: str
    snippet_after: str
    created_at: datetime


class ChannelSearchResult(BaseModel):
    channel_id: UUID
    channel_name: str
    workspace_id: UUID
    workspace_name: str
    matches: list[ChannelSearchMatch]
    match_count: int


class ChatSearchResponse(BaseModel):
    results: list[ChatSearchResult]
    channel_results: list[ChannelSearchResult] = []
    truncated: bool
    channel_truncated: bool = False
