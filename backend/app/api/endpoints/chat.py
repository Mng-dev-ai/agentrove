import asyncio
import gzip
import io
import json
import logging
import mimetypes
import posixpath
from collections.abc import AsyncIterator
from typing import Annotated, Any
from uuid import UUID

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.exceptions import RequestValidationError
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from sse_starlette.sse import EventSourceResponse, ServerSentEvent
from starlette.datastructures import Headers

from app.constants import ATTACHABLE_FILES, REDIS_KEY_CHAT_CONTEXT_USAGE
from app.core.config import get_settings
from app.core.deps import (
    ensure_chat_access,
    ensure_member_chat_access,
    get_agent_service,
    get_attached_uploads,
    get_chat_feed_service,
    get_chat_search_service,
    get_chat_service,
    get_queue_service,
)
from app.core.middleware import GZIP_THREAD_MINIMUM_SIZE, accepts_gzip
from app.core.security import get_current_user
from app.db.session import get_db
from app.models.db_models.chat import Chat, MessageAttachment
from app.models.db_models.user import User
from app.models.types import MessageAttachmentDict, PermissionMode, RateLimits
from app.models.schemas.ai_model import IncomingModelId
from app.models.schemas.chat import (
    ActiveStreamStatus,
    AskCodeRequest,
    AskCodeResponse,
    AttachedUpload,
    Chat as ChatSchema,
    ChatCompletionResponse,
    ChatCreate,
    ChatFork,
    ChatSearchResponse,
    ChatStatusResponse,
    ChatUpdate,
    ChatRequest,
    ContextUsage,
    ElicitationRespondRequest,
    EnhancePromptResponse,
    GenerateTitleResponse,
    Message as MessageSchema,
    MessageAttachment as MessageAttachmentSchema,
    PermissionRespondResponse,
    SandboxAttachmentRequest,
)
from app.models.schemas.sandbox import (
    FileContentResponse,
    GitCommandResponse,
)
from app.models.schemas.pagination import (
    CursorPaginatedResponse,
    CursorPaginationParams,
    PaginatedResponse,
    PaginationParams,
)
from app.services.channels.service import channel_service
from app.services.channels.engine import channel_engine
from app.services.chat import ChatService
from app.services.chat_events import ChatEventPublisher
from app.services.chat_feeds import ChatFeedService
from app.services.chat_search import ChatSearchService
from app.services.sandbox_providers import SandboxProviderType
from app.services.sandbox_providers.registry import sandbox_provider_registry
from app.services.device_session import DeviceSession
from app.services.agent import AgentService
from app.services.exceptions import (
    ChatException,
    OutsideFileError,
    OutsideFileKind,
    SandboxException,
    StorageException,
)
from app.services.queue import QueueService
from app.services.session_registry import session_registry
from app.services.storage import StorageService
from app.services.streaming.rate_limits import load_rate_limits
from app.services.streaming.runtime import ChatStreamRuntime
from app.services.turn_settings import resolve_turn_settings
from app.services.video_upload import video_extension
from app.utils.cache import CacheError, cache_connection
from app.utils.parsing import parse_stream_cursors

router = APIRouter()
logger = logging.getLogger(__name__)
settings = get_settings()

INACTIVE_TASK_RESPONSE: dict[str, Any] = {
    "has_active_task": False,
    "stream_id": None,
    "last_seq": 0,
    "pending_elicitations": [],
    "pending_permissions": [],
}

# Bounds the HTTP hold for pathological unwinds.
CANCEL_UNWIND_TIMEOUT_SECONDS = 10.0

SANDBOX_VIDEO_TIMEOUT_SECONDS = 120.0
NO_TURN_IN_PROGRESS = "No assistant turn is in progress for this chat"

OUTSIDE_FILE_MAX_PATH_LENGTH = 4096
OUTSIDE_FILE_ERRORS: dict[OutsideFileKind, tuple[int, str]] = {
    "not_found": (status.HTTP_404_NOT_FOUND, "File not found"),
    "denied": (status.HTTP_403_FORBIDDEN, "Permission denied"),
    "not_regular": (status.HTTP_422_UNPROCESSABLE_CONTENT, "Not a regular file"),
    "too_large": (status.HTTP_413_CONTENT_TOO_LARGE, "File is too large"),
    "unsupported_container": (
        status.HTTP_409_CONFLICT,
        "Recreate the workspace to open files outside it",
    ),
}


class TurnSettingsForm:
    def __init__(
        self,
        model_id: Annotated[IncomingModelId, Form()],
        permission_mode: PermissionMode = Form("bypassPermissions"),
        thinking_mode: str | None = Form(None),
        worktree: bool = Form(False),
        base_branch: str | None = Form(None),
        fast_mode: bool = Form(False),
        selected_persona_name: str | None = Form(None),
        report_to_parent: bool = Form(False),
        inherit_turn_settings: bool = Form(False),
        attached_files: list[UploadFile] | None = File(None),
        attached_uploads: list[AttachedUpload] = Depends(get_attached_uploads),
    ) -> None:
        self.model_id = model_id
        self.permission_mode = permission_mode
        self.thinking_mode = thinking_mode
        self.worktree = worktree
        self.base_branch = base_branch
        self.fast_mode = fast_mode
        self.selected_persona_name = selected_persona_name
        self.report_to_parent = report_to_parent
        self.inherit_turn_settings = inherit_turn_settings
        self.attached_files = attached_files
        self.attached_uploads = attached_uploads

    def resolve(self, inherit_from: Chat | None) -> tuple[str | None, str]:
        return resolve_turn_settings(
            inherit_from,
            self.model_id,
            thinking_mode=self.thinking_mode,
            persona_name=self.selected_persona_name,
        )


@router.post(
    "/chats",
    response_model=ChatSchema,
    status_code=status.HTTP_201_CREATED,
)
async def create_chat(
    chat_data: ChatCreate,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> ChatSchema:
    return await chat_service.create_chat(current_user, chat_data)


@router.post(
    "/chats/{chat_id}/fork",
    response_model=ChatSchema,
    status_code=status.HTTP_201_CREATED,
)
async def fork_chat(
    chat_id: UUID,
    fork: ChatFork | None = None,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> ChatSchema:
    return await chat_service.fork_chat(
        chat_id,
        current_user,
        as_sub_thread=bool(fork and fork.as_sub_thread),
        title=fork.title if fork else None,
    )


@router.post("/chats/{chat_id}/promote", response_model=ChatSchema)
async def promote_chat(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> ChatSchema:
    return await chat_service.promote_chat(chat_id, current_user)


@router.post("/chat", response_model=ChatCompletionResponse)
async def send_message(
    prompt: str = Form(...),
    chat_id: UUID = Form(...),
    user_message_id: UUID | None = Form(None),
    turn: TurnSettingsForm = Depends(),
    chat_service: ChatService = Depends(get_chat_service),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    files = turn.attached_files or []
    try:
        thinking_mode, persona_name = turn.resolve(
            await chat_service.get_chat(chat_id, current_user)
            if turn.inherit_turn_settings
            else None
        )
        request = ChatRequest(
            prompt=prompt,
            chat_id=chat_id,
            user_message_id=user_message_id,
            model_id=turn.model_id,
            attached_files=files,
            attached_uploads=turn.attached_uploads,
            permission_mode=turn.permission_mode,
            thinking_mode=thinking_mode,
            worktree=turn.worktree,
            base_branch=turn.base_branch,
            fast_mode=turn.fast_mode,
            selected_persona_name=persona_name,
            report_to_parent=turn.report_to_parent,
        )
        result = await chat_service.send_message(
            request,
            current_user,
            device_ids=current_user.device_ids,
        )

        return {
            "chat_id": result["chat_id"],
            "message_id": result["message_id"],
            "last_seq": result["last_seq"],
            "checkpoint_id": result["checkpoint_id"],
            "worktree_cwd": result["worktree_cwd"],
            "already_started": result["already_started"],
        }
    except ValidationError as e:
        raise RequestValidationError(e.errors()) from e


@router.post("/enhance-prompt", response_model=EnhancePromptResponse)
async def enhance_prompt(
    prompt: Annotated[str, Form()],
    model_id: Annotated[IncomingModelId, Form()],
    ai_service: AgentService = Depends(get_agent_service),
    current_user: User = Depends(get_current_user),
) -> dict[str, str]:
    enhanced_prompt = await ai_service.enhance_prompt(prompt, model_id, current_user)
    return {"enhanced_prompt": enhanced_prompt}


@router.post("/chats/{chat_id}/generate-title", response_model=GenerateTitleResponse)
async def generate_chat_title(
    chat: Chat = Depends(ensure_chat_access),
    current_user: User = Depends(get_current_user),
    ai_service: AgentService = Depends(get_agent_service),
    chat_service: ChatService = Depends(get_chat_service),
) -> dict[str, str]:
    # Same source as automatic background titling on chat start.
    prompt = await chat_service.get_title_source(chat.id)
    if prompt is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Chat has no messages to generate a title from",
        )

    title = await ai_service.generate_title(prompt, current_user, chat=chat)
    if not title:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Title generation failed",
        )
    return {"title": title[:255]}


@router.post("/chats/{chat_id}/ask-code", response_model=AskCodeResponse)
async def ask_about_code(
    request: AskCodeRequest,
    chat: Chat = Depends(ensure_member_chat_access),
    current_user: User = Depends(get_current_user),
    ai_service: AgentService = Depends(get_agent_service),
) -> dict[str, str]:
    # Inline editor Q&A — no turn/message rows; chat is for workspace access only.
    answer = await ai_service.answer_code_question(
        request.question,
        request.code,
        request.file_path,
        request.language,
        request.start_line,
        request.end_line,
        request.model_id,
        current_user,
        chat=chat,
    )
    return {"answer": answer}


@router.get("/chats", response_model=PaginatedResponse[ChatSchema])
async def get_chats(
    workspace_id: UUID | None = None,
    pinned: bool | None = None,
    include_sub_threads: bool = False,
    archived: bool = False,
    pagination: PaginationParams = Depends(),
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> PaginatedResponse[ChatSchema]:
    return await chat_service.get_user_chats(
        current_user,
        pagination,
        workspace_id=workspace_id,
        pinned=pinned,
        include_sub_threads=include_sub_threads,
        archived=archived,
    )


@router.get("/chats/search", response_model=ChatSearchResponse)
async def search_chats(
    q: str = Query(..., min_length=2, max_length=200),
    workspace_id: UUID | None = None,
    limit: int = Query(50, ge=1, le=200),
    per_chat_limit: int = Query(5, ge=1, le=50),
    current_user: User = Depends(get_current_user),
    chat_search_service: ChatSearchService = Depends(get_chat_search_service),
) -> ChatSearchResponse:
    # Whitespace-only would bypass min_length and match everything via %LIKE%.
    stripped = q.strip()
    if len(stripped) < 2:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Query must contain at least 2 non-whitespace characters",
        )
    chats = await chat_search_service.search_messages(
        current_user,
        stripped,
        workspace_id=workspace_id,
        limit=limit,
        per_chat_limit=per_chat_limit,
    )
    channels, channels_truncated = await channel_service.search_messages(
        current_user, stripped, workspace_id, limit, per_chat_limit
    )
    return ChatSearchResponse(
        results=chats.results,
        channel_results=channels,
        truncated=chats.truncated,
        channel_truncated=channels_truncated,
    )


@router.get("/chats/active-streams", response_model=list[ActiveStreamStatus])
async def get_active_streams(
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> list[ActiveStreamStatus]:
    # Bulk status: one registry read instead of per-chat/sub-thread polling.
    active_ids = ChatStreamRuntime.active_chat_ids()
    if not active_ids:
        return []
    return await chat_service.get_active_streams(
        current_user, [UUID(chat_id) for chat_id in active_ids]
    )


@router.get("/chats/events")
async def stream_user_chat_events(
    current_user: User = Depends(get_current_user),
    chat_feed_service: ChatFeedService = Depends(get_chat_feed_service),
    db: AsyncSession = Depends(get_db),
) -> EventSourceResponse:
    # Before /chats/{chat_id} so "events" isn't parsed as a UUID. Release the
    # auth-chain DB session — FastAPI keeps yield deps open for the SSE lifetime.
    await db.close()
    return EventSourceResponse(
        DeviceSession(current_user.id, current_user.device_ids).guard(
            chat_feed_service.create_chat_events_stream(current_user.id)
        ),
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/chats/streams")
async def stream_user_streams(
    cursors: str | None = Query(None, max_length=8192),
    current_user: User = Depends(get_current_user),
    chat_feed_service: ChatFeedService = Depends(get_chat_feed_service),
    db: AsyncSession = Depends(get_db),
) -> EventSourceResponse:
    # Multiplexed SSE for all active streams (chatId-routed client-side) so N
    # chats share one connection. `cursors`: chat id -> last seen seq for replay.
    try:
        requested = parse_stream_cursors(cursors)
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(e)
        ) from e
    owned = await chat_feed_service.filter_owned_chat_ids(
        current_user.id, list(requested)
    )
    replay_cursors = {cid: seq for cid, seq in requested.items() if cid in owned}

    # Same as /chats/events: release DB session before long-lived SSE.
    await db.close()
    return EventSourceResponse(
        DeviceSession(current_user.id, current_user.device_ids).guard(
            chat_feed_service.create_user_streams_feed(current_user.id, replay_cursors)
        ),
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
        # Real events — EventSource can't see comment pings — so the client can detect stalls.
        ping_message_factory=lambda: ServerSentEvent(event="ping", data=""),
    )


@router.get("/chats/{chat_id}/sub-threads", response_model=list[ChatSchema])
async def get_sub_threads(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> list[ChatSchema]:
    return await chat_service.get_sub_threads(chat_id, current_user)


@router.get(
    "/chats/{chat_id}",
    response_model=ChatSchema,
)
async def get_chat_detail(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> ChatSchema:
    # Channel member chats back the channel's terminal, editor and diff views.
    chat = await chat_service.get_chat(chat_id, current_user, include_channel=True)
    chat.sub_thread_count = await chat_service.count_sub_threads(chat_id, current_user)
    return chat


@router.get("/chats/{chat_id}/context-usage", response_model=ContextUsage)
async def get_chat_context_usage(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> ContextUsage:
    chat = await chat_service.get_chat(chat_id, current_user, include_channel=True)

    try:
        async with cache_connection() as cache:
            cache_key = REDIS_KEY_CHAT_CONTEXT_USAGE.format(chat_id=str(chat_id))
            cached = await cache.get(cache_key)
            if cached:
                # Partial/malformed cache payloads must raise so we fall back to DB.
                data = json.loads(cached)
                return ContextUsage(
                    tokens_used=int(data["tokens_used"]),
                    context_window=int(data["context_window"]),
                    percentage=float(data["percentage"]),
                )
    except (CacheError, ValueError, KeyError, TypeError, json.JSONDecodeError) as e:
        logger.warning("Failed to get context usage from cache: %s", e)

    tokens_used = chat.context_token_usage
    context_window = await chat_service.get_model_context_window(chat_id) or 0
    percentage = 0.0
    if context_window > 0:
        percentage = min((tokens_used / context_window) * 100, 100.0)

    return ContextUsage(
        tokens_used=tokens_used,
        context_window=context_window,
        percentage=percentage,
    )


@router.get("/chats/{chat_id}/rate-limits", response_model=RateLimits)
async def get_chat_rate_limits(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> RateLimits:
    chat = await chat_service.get_chat(chat_id, current_user, include_channel=True)
    try:
        async with cache_connection() as cache:
            return await load_rate_limits(cache, str(chat.user_id))
    except CacheError as e:
        logger.warning("Failed to get rate limits from cache: %s", e)
        return RateLimits(windows={}, is_using_overage=False)


@router.patch("/chats/{chat_id}", response_model=ChatSchema)
async def update_chat(
    chat_id: UUID,
    chat_update: ChatUpdate,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> ChatSchema:
    return await chat_service.update_chat(chat_id, chat_update, current_user)


@router.post("/chats/{chat_id}/viewed", status_code=status.HTTP_204_NO_CONTENT)
async def mark_chat_viewed(
    chat_id: UUID,
    _chat: Chat = Depends(ensure_chat_access),
    chat_service: ChatService = Depends(get_chat_service),
) -> None:
    await chat_service.mark_chat_viewed(chat_id)


@router.delete("/chats/all", status_code=status.HTTP_204_NO_CONTENT)
async def delete_all_chats(
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> None:
    await chat_service.delete_all_chats(current_user)


@router.delete("/chats/{chat_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_chat(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> None:
    await chat_service.delete_chat(chat_id, current_user)


@router.post("/chats/{chat_id}/discard-unused", status_code=status.HTTP_204_NO_CONTENT)
async def discard_unused_chat(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
    queue_service: QueueService = Depends(get_queue_service),
) -> None:
    await chat_service.discard_unused_sub_thread_fork(
        chat_id, current_user, queue_service
    )


@router.get(
    "/chats/{chat_id}/messages", response_model=CursorPaginatedResponse[MessageSchema]
)
async def get_chat_messages(
    chat_id: UUID,
    pagination: CursorPaginationParams = Depends(),
    # Opt-in: only clients that fetch /render on demand can handle omitted results.
    omit_tool_results: bool = False,
    omit_live_tool_results: bool = False,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> CursorPaginatedResponse[MessageSchema]:
    return await chat_service.get_chat_messages(
        chat_id,
        current_user,
        pagination.cursor,
        pagination.limit,
        omit_tool_results=omit_tool_results,
        omit_live_tool_results=omit_live_tool_results,
    )


@router.get("/chats/{chat_id}/status", response_model=ChatStatusResponse)
async def get_stream_status(
    chat_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> dict[str, Any]:
    # Poll-hot path: short-circuit inactive chats before any DB hit; ownership
    # is checked only when a stream is actually live.
    if not ChatStreamRuntime.has_active_chat(str(chat_id)):
        return INACTIVE_TASK_RESPONSE.copy()

    try:
        await chat_service.require_readable_chat(chat_id, current_user)
    except ChatException:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Chat not found or access denied",
        )

    active_assistant_message = (
        await chat_service.message_service.get_in_progress_assistant_message(chat_id)
    )

    if not active_assistant_message:
        return INACTIVE_TASK_RESPONSE.copy()

    return {
        "has_active_task": True,
        "message_id": active_assistant_message.id,
        "stream_id": active_assistant_message.active_stream_id,
        "last_seq": active_assistant_message.last_seq,
        "pending_elicitations": session_registry.pending_elicitations(str(chat_id)),
        "pending_permissions": await chat_service.message_service.get_permission_requests(
            active_assistant_message.id,
            session_registry.pending_permission_ids(str(chat_id)),
        ),
    }


@router.get("/messages/{message_id}/render", response_model=dict[str, Any])
async def get_message_render(
    message_id: UUID,
    request: Request,
    tool_id: str | None = None,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> Response:
    chat_id = await chat_service.message_service.get_message_chat_id(message_id)
    if chat_id is None:
        raise HTTPException(status_code=404, detail="Message not found")
    try:
        await chat_service.get_chat(chat_id, current_user)
    except ChatException:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Chat not found or access denied",
        )
    render = await chat_service.message_service.get_message_render_json(message_id)
    if render is None:
        raise HTTPException(status_code=404, detail="Message not found")
    if tool_id is not None:
        render = chat_service.message_service.select_tool_events(render, tool_id)
    if len(render) < GZIP_THREAD_MINIMUM_SIZE or not accepts_gzip(request.headers):
        return Response(render, media_type="application/json")
    return Response(
        await asyncio.to_thread(gzip.compress, render, compresslevel=1),
        media_type="application/json",
        headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
    )


@router.post(
    "/messages/{message_id}/checkpoint/restore-all",
    response_model=GitCommandResponse,
)
async def restore_message_checkpoint(
    message_id: UUID,
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> GitCommandResponse:
    try:
        return await chat_service.restore_checkpoint_all(message_id, current_user)
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        ) from e


@router.delete("/chats/{chat_id}/stream", status_code=status.HTTP_204_NO_CONTENT)
async def cancel_stream(
    chat_id: UUID,
    _chat: Chat = Depends(ensure_chat_access),
) -> None:
    await ChatStreamRuntime.cancel_chat_turn(
        str(chat_id), timeout=CANCEL_UNWIND_TIMEOUT_SECONDS
    )


def _require_attachable(filename: str | None, content_type: str | None) -> None:
    if StorageService.storage_target(content_type) is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot attach {filename}. Supported: {ATTACHABLE_FILES}",
        )
    try:
        StorageService.require_document_extension(filename, content_type)
    except StorageException as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{e.message}. Supported: {ATTACHABLE_FILES}",
        ) from e


async def _current_message_id(chat: Chat, chat_service: ChatService) -> UUID:
    message = await chat_service.message_service.get_in_progress_assistant_message(
        chat.id
    )
    if message is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=NO_TURN_IN_PROGRESS
        )
    message_id: UUID = message.id
    return message_id


async def _show_attachment(
    chat: Chat, message_id: UUID, attachment: MessageAttachment, user: User
) -> None:
    if chat.channel_id is None:
        await ChatEventPublisher.publish_message_attachment_added(
            user.id, chat.id, attachment
        )
    await channel_engine.attachment_saved(chat, message_id)


async def _attach_to_current_message(
    chat: Chat, file: UploadFile, user: User, chat_service: ChatService
) -> MessageAttachment:
    message_id = await _current_message_id(chat, chat_service)
    if (file.size or 0) > settings.MAX_UPLOAD_SIZE:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"{file.filename} is too large. Supported: {ATTACHABLE_FILES}",
        )
    if chat.channel_id is None:
        attachment_data = await StorageService(
            ChatService.sandbox_for_workspace(chat.workspace)
        ).save_file(file, agent_kind=None, user_id=str(user.id))
    else:
        channel = await channel_service.get(chat.channel_id, user)
        [attachment_data] = await channel_service.save_attachments(channel, [file], [])
    attachment = await chat_service.message_service.create_attachment(
        message_id, attachment_data
    )
    await _show_attachment(chat, message_id, attachment, user)
    return attachment


async def _save_video(
    chat: Chat, filename: str, size: int, pieces: AsyncIterator[bytes], user: User
) -> MessageAttachmentDict:
    if size < 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{filename} is empty. Supported: {ATTACHABLE_FILES}",
        )
    if size > settings.MAX_VIDEO_SIZE:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"{filename} is too large. Supported: {ATTACHABLE_FILES}",
        )
    return await StorageService(
        ChatService.sandbox_for_workspace(chat.workspace)
    ).save_agent_video(
        filename,
        size,
        pieces,
        sandbox_id=None if chat.channel_id is None else chat.sandbox_id,
        user_id=str(user.id),
    )


async def _attach_saved_video(
    chat: Chat,
    message_id: UUID,
    saved: MessageAttachmentDict,
    user: User,
    chat_service: ChatService,
) -> MessageAttachment:
    try:
        attachment = (
            await chat_service.message_service.create_attachment_if_in_progress(
                message_id, saved
            )
        )
        if attachment is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail=NO_TURN_IN_PROGRESS
            )
    except Exception:
        StorageService(ChatService.sandbox_for_workspace(chat.workspace)).delete_file(
            saved["file_path"]
        )
        raise
    await _show_attachment(chat, message_id, attachment, user)
    return attachment


@router.post(
    "/chats/{chat_id}/attachments",
    response_model=MessageAttachmentSchema,
    status_code=status.HTTP_201_CREATED,
)
async def attach_file_to_current_message(
    chat_id: UUID,
    file: UploadFile = File(...),
    chat: Chat = Depends(ensure_member_chat_access),
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> MessageAttachment:
    _require_attachable(file.filename, file.content_type)
    return await _attach_to_current_message(chat, file, current_user, chat_service)


@router.post(
    "/chats/{chat_id}/attachments/video",
    response_model=MessageAttachmentSchema,
    status_code=status.HTTP_201_CREATED,
)
async def attach_video_to_current_message(
    chat_id: UUID,
    request: Request,
    filename: str = Query(min_length=1, max_length=255),
    size: int = Query(...),
    chat: Chat = Depends(ensure_member_chat_access),
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
    db: AsyncSession = Depends(get_db),
) -> MessageAttachment:
    message_id = await _current_message_id(chat, chat_service)
    if video_extension(filename) is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot attach {filename}. Supported: {ATTACHABLE_FILES}",
        )
    await db.close()
    saved = await _save_video(chat, filename, size, request.stream(), current_user)
    return await _attach_saved_video(
        chat, message_id, saved, current_user, chat_service
    )


@router.post(
    "/chats/{chat_id}/attachments/sandbox",
    response_model=MessageAttachmentSchema,
    status_code=status.HTTP_201_CREATED,
)
async def attach_sandbox_file_to_current_message(
    chat_id: UUID,
    request: SandboxAttachmentRequest,
    chat: Chat = Depends(ensure_member_chat_access),
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
    db: AsyncSession = Depends(get_db),
) -> MessageAttachment:
    # A host sandbox is the API's own filesystem, so only Docker chats read by path.
    if chat.sandbox_provider != SandboxProviderType.DOCKER or not chat.sandbox_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only Docker sandbox chats can attach files by sandbox path",
        )
    provider = ChatService.sandbox_for_workspace(chat.workspace).provider
    path = posixpath.join(
        provider.resolve_workspace_path(chat.worktree_cwd), request.path
    )
    filename = posixpath.basename(path)
    if video_extension(filename) is not None:
        message_id = await _current_message_id(chat, chat_service)
        await db.close()
        try:
            async with (
                asyncio.timeout(SANDBOX_VIDEO_TIMEOUT_SECONDS),
                provider.stream_outside_file(
                    chat.sandbox_id, path, SANDBOX_VIDEO_TIMEOUT_SECONDS
                ) as (size, pieces),
            ):
                saved = await _save_video(chat, filename, size, pieces, current_user)
        except OutsideFileError as e:
            status_code, detail = OUTSIDE_FILE_ERRORS[e.kind]
            raise HTTPException(status_code=status_code, detail=detail) from e
        except TimeoutError as e:
            raise HTTPException(
                status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                detail=f"Reading {filename} from the sandbox took longer than "
                f"{SANDBOX_VIDEO_TIMEOUT_SECONDS:g} seconds",
            ) from e
        return await _attach_saved_video(
            chat, message_id, saved, current_user, chat_service
        )
    content_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
    _require_attachable(filename, content_type)
    content = await provider.read_file_bytes(
        chat.sandbox_id, path, settings.MAX_UPLOAD_SIZE + 1
    )
    file = UploadFile(
        io.BytesIO(content),
        size=len(content),
        filename=filename,
        headers=Headers({"content-type": content_type}),
    )
    return await _attach_to_current_message(chat, file, current_user, chat_service)


@router.put(
    "/messages/{message_id}/attachments/{attachment_id}",
    response_model=MessageAttachmentSchema,
    status_code=status.HTTP_201_CREATED,
    responses={status.HTTP_200_OK: {"model": MessageAttachmentSchema}},
)
async def attach_file_to_completed_message(
    message_id: UUID,
    attachment_id: UUID,
    response: Response,
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> MessageAttachment:
    attachment, created = await chat_service.attach_to_completed_message(
        message_id, attachment_id, file, current_user
    )
    if not created:
        response.status_code = status.HTTP_200_OK
    return attachment


@router.get("/chats/{chat_id}/outside-file", response_model=FileContentResponse)
async def get_outside_file(
    chat_id: UUID,
    path: str = Query(...),
    chat: Chat = Depends(ensure_member_chat_access),
) -> FileContentResponse:
    # Read-only and any absolute path: the chat's own provider reads it, so a
    # Docker chat never touches the host.
    if (
        not path.startswith("/")
        or "\0" in path
        or len(path) > OUTSIDE_FILE_MAX_PATH_LENGTH
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Path must be absolute",
        )
    provider = sandbox_provider_registry.get(
        chat.workspace.sandbox_provider, chat.workspace.workspace_path
    )
    try:
        content_bytes = await provider.read_outside_file(
            chat.sandbox_id, path, settings.MAX_UPLOAD_SIZE
        )
    except OutsideFileError as e:
        status_code, detail = OUTSIDE_FILE_ERRORS[e.kind]
        raise HTTPException(status_code=status_code, detail=detail) from e
    except SandboxException as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=e.message
        ) from e
    content, is_binary = provider.encode_file_content(path, content_bytes)
    return FileContentResponse(
        path=path, content=content, type="file", is_binary=is_binary
    )


@router.post(
    "/chats/{chat_id}/permissions/{request_id}/respond",
    response_model=PermissionRespondResponse,
    status_code=status.HTTP_200_OK,
)
async def respond_to_permission(
    chat_id: UUID,
    request_id: str,
    option_id: str = Form(""),
    _chat: Chat = Depends(ensure_member_chat_access),
) -> PermissionRespondResponse:
    acp_resolved = session_registry.resolve_permission(
        str(chat_id),
        request_id,
        option_id=option_id,
    )
    if not acp_resolved:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Permission request not found or expired",
        )

    return PermissionRespondResponse(success=True)


@router.post(
    "/chats/{chat_id}/elicitation/{request_id}/respond",
    response_model=PermissionRespondResponse,
    status_code=status.HTTP_200_OK,
)
async def respond_to_elicitation(
    chat_id: UUID,
    request_id: str,
    response: ElicitationRespondRequest,
    _chat: Chat = Depends(ensure_member_chat_access),
) -> PermissionRespondResponse:
    if response.request_id != request_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Elicitation request ID does not match path",
        )

    acp_resolved = session_registry.resolve_elicitation(
        str(chat_id),
        request_id,
        action=response.action,
        content=response.content,
    )
    if not acp_resolved:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Elicitation request not found or expired",
        )

    return PermissionRespondResponse(success=True)
