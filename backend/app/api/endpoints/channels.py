import logging
from uuid import UUID

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Response,
    UploadFile,
)

from app.core.deps import get_attached_uploads, get_channel_queue_service
from app.core.security import get_current_user
from app.models.db_models.user import User
from app.models.schemas.channel import (
    ChannelCreate,
    ChannelMemberActivity,
    ChannelMemberCreate,
    ChannelMemberUpdate,
    ChannelUpdate,
    ChannelMessageRead,
    ChannelPermissionRequest,
    ChannelRead,
)
from app.models.schemas.chat import AttachedUpload, Message as MessageSchema
from app.models.schemas.queue import (
    QueueAddResponse,
    QueuedChannelMessage,
    QueuedMessageEdit,
    QueueMessageContent,
)
from app.services.channels.service import channel_service
from app.services.channels.engine import channel_engine
from app.services.queue import ChannelQueueService

logger = logging.getLogger(__name__)
router = APIRouter()


@router.post("", response_model=ChannelRead, status_code=201)
async def create_channel(
    data: ChannelCreate, user: User = Depends(get_current_user)
) -> ChannelRead:
    channel = await channel_service.create(user, data)
    return channel_service.read(channel)


@router.get("", response_model=list[ChannelRead])
async def list_channels(
    workspace_id: UUID | None = None, user: User = Depends(get_current_user)
) -> list[ChannelRead]:
    return [
        channel_service.read(channel)
        for channel in await channel_service.list_channels(user, workspace_id)
    ]


@router.get("/{channel_id}", response_model=ChannelRead)
async def get_channel(
    channel_id: UUID, user: User = Depends(get_current_user)
) -> ChannelRead:
    return channel_service.read(await channel_service.get(channel_id, user))


@router.post("/{channel_id}/viewed", status_code=204)
async def mark_channel_viewed(
    channel_id: UUID, user: User = Depends(get_current_user)
) -> Response:
    await channel_service.mark_viewed(await channel_service.get(channel_id, user))
    return Response(status_code=204)


@router.get("/{channel_id}/messages", response_model=list[ChannelMessageRead])
async def list_messages(
    channel_id: UUID,
    after_seq: int = Query(0, ge=0),
    before_seq: int | None = Query(None, ge=1),
    limit: int | None = Query(None, ge=1, le=100),
    user: User = Depends(get_current_user),
) -> list[ChannelMessageRead]:
    channel = await channel_service.get(channel_id, user)
    return [
        ChannelMessageRead.model_validate(message)
        for message in await channel_service.messages(
            channel, after_seq, before_seq, limit
        )
    ]


@router.get(
    "/{channel_id}/messages/{message_id}/activity", response_model=MessageSchema
)
async def message_activity(
    channel_id: UUID, message_id: UUID, user: User = Depends(get_current_user)
) -> MessageSchema:
    channel = await channel_service.get(channel_id, user)
    return await channel_service.activity(channel, message_id)


@router.get("/{channel_id}/members/{member_id}/turn", response_model=MessageSchema)
async def member_turn(
    channel_id: UUID, member_id: UUID, user: User = Depends(get_current_user)
) -> MessageSchema:
    channel = await channel_service.get(channel_id, user)
    return await channel_service.member_turn(channel, member_id)


@router.post(
    "/{channel_id}/messages", response_model=ChannelMessageRead, status_code=201
)
async def post_message(
    channel_id: UUID,
    content: str = Form(..., min_length=1, max_length=100000),
    attached_files: list[UploadFile] | None = File(None),
    attached_uploads: list[AttachedUpload] = Depends(get_attached_uploads),
    report_to_parent: bool = Form(False),
    generate_title: bool = Form(False),
    user: User = Depends(get_current_user),
) -> ChannelMessageRead:
    channel = await channel_service.get(channel_id, user)
    if report_to_parent and channel.parent_chat_id is None:
        raise HTTPException(400, "report_to_parent requires a linked channel")
    if report_to_parent and user.agent_chat_id != channel.parent_chat_id:
        raise HTTPException(
            403, "Only the channel's parent chat can set report_to_parent"
        )
    attachments = await channel_service.save_attachments(
        channel, attached_files, attached_uploads
    )
    response: ChannelMessageRead = ChannelMessageRead.model_validate(
        await channel_engine.post(
            channel,
            content,
            attachments,
            user.device_ids,
            report_to_parent=report_to_parent,
        )
    )
    if generate_title:
        channel_service.generate_name(channel, content)
    return response


@router.post("/{channel_id}/queue", response_model=QueueAddResponse, status_code=201)
async def queue_message(
    channel_id: UUID,
    content: str = Form(..., min_length=1, max_length=100000),
    send_now: bool = Form(False),
    attached_files: list[UploadFile] | None = File(None),
    attached_uploads: list[AttachedUpload] = Depends(get_attached_uploads),
    user: User = Depends(get_current_user),
    queue_service: ChannelQueueService = Depends(get_channel_queue_service),
) -> QueueAddResponse:
    channel = await channel_service.get(channel_id, user)
    attachments = await channel_service.save_attachments(
        channel, attached_files, attached_uploads
    )
    response = await queue_service.add_message(
        str(channel_id),
        QueuedMessageEdit(content=content, device_ids=user.device_ids),
        [dict(item) for item in attachments] or None,
    )
    if send_now:
        try:
            await channel_engine.send_queued_now(
                channel, queue_service, response.id, user.device_ids
            )
        except Exception:
            response.send_now_failed = True
            logger.exception(
                "Failed to send newly queued message %s for channel %s",
                response.id,
                channel_id,
            )
    else:
        # The channel may have gone idle before the message landed in the queue.
        await channel_engine.dispatch_queued(channel)
    return response


@router.get("/{channel_id}/queue", response_model=list[QueuedChannelMessage])
async def get_queue(
    channel_id: UUID,
    user: User = Depends(get_current_user),
    queue_service: ChannelQueueService = Depends(get_channel_queue_service),
) -> list[QueuedChannelMessage]:
    await channel_service.get(channel_id, user)
    return await queue_service.get_queue(str(channel_id))


@router.patch("/{channel_id}/queue/{message_id}", response_model=QueuedChannelMessage)
async def update_queued_message(
    channel_id: UUID,
    message_id: UUID,
    update: QueueMessageContent,
    user: User = Depends(get_current_user),
    queue_service: ChannelQueueService = Depends(get_channel_queue_service),
) -> QueuedChannelMessage:
    await channel_service.get(channel_id, user)
    result = await queue_service.update_message(
        str(channel_id),
        str(message_id),
        QueuedMessageEdit(content=update.content, device_ids=user.device_ids),
    )
    if result is None:
        raise HTTPException(404, "Queued message not found")
    return result


@router.delete("/{channel_id}/queue/{message_id}", status_code=204)
async def delete_queued_message(
    channel_id: UUID,
    message_id: UUID,
    user: User = Depends(get_current_user),
    queue_service: ChannelQueueService = Depends(get_channel_queue_service),
) -> Response:
    await channel_service.get(channel_id, user)
    if await queue_service.delete_message(str(channel_id), str(message_id)) is None:
        raise HTTPException(404, "Queued message not found")
    return Response(status_code=204)


@router.post("/{channel_id}/queue/{message_id}/send-now", status_code=204)
async def send_queued_message_now(
    channel_id: UUID,
    message_id: UUID,
    user: User = Depends(get_current_user),
    queue_service: ChannelQueueService = Depends(get_channel_queue_service),
) -> Response:
    channel = await channel_service.get(channel_id, user)
    await channel_engine.send_queued_now(
        channel, queue_service, message_id, user.device_ids
    )
    return Response(status_code=204)


@router.post("/{channel_id}/stop", status_code=204)
async def stop_channel(
    channel_id: UUID, user: User = Depends(get_current_user)
) -> Response:
    channel = await channel_service.get(channel_id, user)
    await channel_engine.stop(
        channel,
        by_parent=channel.parent_chat_id is not None
        and user.agent_chat_id == channel.parent_chat_id,
    )
    return Response(status_code=204)


@router.delete("/{channel_id}", status_code=204)
async def delete_channel(
    channel_id: UUID, user: User = Depends(get_current_user)
) -> Response:
    await channel_service.delete(await channel_service.get(channel_id, user))
    return Response(status_code=204)


@router.patch("/{channel_id}", response_model=ChannelRead)
async def rename_channel(
    channel_id: UUID, data: ChannelUpdate, user: User = Depends(get_current_user)
) -> ChannelRead:
    channel = await channel_service.get(channel_id, user)
    return channel_service.read(await channel_service.update(channel, data))


@router.post("/{channel_id}/members", response_model=ChannelRead, status_code=201)
async def add_channel_member(
    channel_id: UUID, data: ChannelMemberCreate, user: User = Depends(get_current_user)
) -> ChannelRead:
    channel = await channel_service.get(channel_id, user)
    return channel_service.read(await channel_service.add_member(channel, data))


@router.patch("/{channel_id}/members/{member_id}", response_model=ChannelRead)
async def update_channel_member(
    channel_id: UUID,
    member_id: UUID,
    data: ChannelMemberUpdate,
    user: User = Depends(get_current_user),
) -> ChannelRead:
    channel = await channel_service.get(channel_id, user)
    return channel_service.read(
        await channel_service.update_member(channel, member_id, data)
    )


@router.delete("/{channel_id}/members/{member_id}", response_model=ChannelRead)
async def remove_channel_member(
    channel_id: UUID, member_id: UUID, user: User = Depends(get_current_user)
) -> ChannelRead:
    channel = await channel_service.get(channel_id, user)
    return channel_service.read(await channel_service.remove_member(channel, member_id))


@router.get("/{channel_id}/permissions", response_model=list[ChannelPermissionRequest])
async def pending_permissions(
    channel_id: UUID, user: User = Depends(get_current_user)
) -> list[ChannelPermissionRequest]:
    channel = await channel_service.get(channel_id, user)
    return list(channel_engine.state(channel).permissions.values())


@router.get("/{channel_id}/member-activity", response_model=ChannelMemberActivity)
async def member_activity(
    channel_id: UUID, user: User = Depends(get_current_user)
) -> ChannelMemberActivity:
    channel = await channel_service.get(channel_id, user)
    return channel_engine.state(channel).member_activity()
