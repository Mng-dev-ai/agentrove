import logging
from uuid import UUID

from fastapi import APIRouter, Depends, Form, HTTPException, status
from fastapi.exceptions import RequestValidationError
from pydantic import ValidationError

from app.api.endpoints.chat import TurnSettingsForm
from app.catalog import MODELS
from app.core.deps import ensure_chat_access, get_chat_service, get_queue_service
from app.core.security import get_current_user
from app.models.db_models.chat import Chat
from app.models.db_models.user import User
from app.models.schemas.queue import (
    QueueAddResponse,
    QueuedMessage,
    QueuedMessageBase,
    QueuedMessageEdit,
    QueueMessageContent,
)
from app.models.types import MessageAttachmentDict
from app.services.chat import ChatService
from app.services.queue import QueueService
from app.services.storage import StorageService
from app.services.streaming.runtime import ChatStreamRuntime

router = APIRouter()
logger = logging.getLogger(__name__)


@router.post(
    "/chats/{chat_id}/queue",
    response_model=QueueAddResponse,
    status_code=status.HTTP_201_CREATED,
)
async def queue_message(
    chat_id: UUID,
    content: str = Form(...),
    send_now: bool = Form(False),
    turn: TurnSettingsForm = Depends(),
    chat: Chat = Depends(ensure_chat_access),
    current_user: User = Depends(get_current_user),
    queue_service: QueueService = Depends(get_queue_service),
    chat_service: ChatService = Depends(get_chat_service),
) -> QueueAddResponse:
    if turn.report_to_parent and chat.parent_chat_id is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="report_to_parent requires a sub-thread",
        )
    thinking_mode, persona_name = turn.resolve(
        chat if turn.inherit_turn_settings else None
    )
    try:
        queued_message = QueuedMessageBase(
            content=content,
            model_id=turn.model_id,
            permission_mode=turn.permission_mode,
            thinking_mode=thinking_mode,
            worktree=turn.worktree,
            base_branch=turn.base_branch,
            fast_mode=turn.fast_mode,
            selected_persona_name=persona_name,
            report_to_parent=turn.report_to_parent,
            device_ids=current_user.device_ids,
        )
    except ValidationError as e:
        raise RequestValidationError(e.errors()) from e

    attachments: list[MessageAttachmentDict] | None = None
    files = turn.attached_files or []
    if files or turn.attached_uploads:
        ws_sandbox = ChatService.sandbox_for_workspace(chat.workspace)
        file_storage = StorageService(ws_sandbox)
        agent_kind = MODELS[turn.model_id].agent_kind
        attachments = await file_storage.save_files(
            files,
            agent_kind=agent_kind,
            sandbox_id=chat.workspace.sandbox_id,
            user_id=str(current_user.id),
        )
        attachments += await file_storage.attach_uploads(
            turn.attached_uploads,
            agent_kind=agent_kind,
            sandbox_id=chat.workspace.sandbox_id,
            user_id=str(current_user.id),
        )
    queue_attachments = [dict(item) for item in attachments] if attachments else None

    response = await queue_service.add_message(
        str(chat_id), queued_message, queue_attachments
    )

    if send_now:
        try:
            await chat_service.send_queued_now(
                chat_id, response.id, current_user.device_ids, queue_service
            )
        except Exception:
            response.send_now_failed = True
            logger.exception(
                "Failed to send newly queued message %s for chat %s",
                response.id,
                chat_id,
            )
    else:
        try:
            await ChatStreamRuntime.process_queue_after_turn(
                str(chat_id), chat_service.session_factory
            )
            response.started = all(
                item.id != response.id
                for item in await queue_service.get_queue(str(chat_id))
            )
        except Exception:
            logger.exception(
                "Failed to start queued message %s after the turn for chat %s",
                response.id,
                chat_id,
            )
    return response


@router.get(
    "/chats/{chat_id}/queue",
    response_model=list[QueuedMessage],
)
async def get_queue(
    chat_id: UUID,
    _chat: Chat = Depends(ensure_chat_access),
    queue_service: QueueService = Depends(get_queue_service),
) -> list[QueuedMessage]:
    return await queue_service.get_queue(str(chat_id))


@router.patch(
    "/chats/{chat_id}/queue/{message_id}",
    response_model=QueuedMessage,
)
async def update_queued_message(
    chat_id: UUID,
    message_id: UUID,
    update: QueueMessageContent,
    _chat: Chat = Depends(ensure_chat_access),
    current_user: User = Depends(get_current_user),
    queue_service: QueueService = Depends(get_queue_service),
) -> QueuedMessage:
    result = await queue_service.update_message(
        str(chat_id),
        str(message_id),
        QueuedMessageEdit(content=update.content, device_ids=current_user.device_ids),
    )
    if result is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Queued message not found",
        )
    return result


@router.delete(
    "/chats/{chat_id}/queue/{message_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_queued_message(
    chat_id: UUID,
    message_id: UUID,
    _chat: Chat = Depends(ensure_chat_access),
    queue_service: QueueService = Depends(get_queue_service),
) -> None:
    found = await queue_service.delete_message(str(chat_id), str(message_id))
    if not found:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Queued message not found",
        )


@router.post(
    "/chats/{chat_id}/queue/{message_id}/send-now",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def send_now_queued_message(
    chat_id: UUID,
    message_id: UUID,
    _chat: Chat = Depends(ensure_chat_access),
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
    queue_service: QueueService = Depends(get_queue_service),
) -> None:
    await chat_service.send_queued_now(
        chat_id, message_id, current_user.device_ids, queue_service
    )
