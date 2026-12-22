from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import (
    get_current_user,
    get_user_from_token,
    media_token_strategy,
)
from app.core.deps import get_attachment_service
from app.db.session import get_db
from app.models.db_models.user import User
from app.models.schemas.chat import MediaUrlOut
from app.services.attachment import AttachmentService
from app.utils.attachment_urls import AttachmentURL

router = APIRouter()


@router.get("/attachments/temp/preview")
async def preview_temp_attachment(
    path: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    attachment_service: AttachmentService = Depends(get_attachment_service),
) -> FileResponse:
    response = await attachment_service.get_temp_preview(path, current_user.id)
    # Body streams after return while yield deps stay open — release DB first.
    await db.close()
    return response


@router.get("/attachments/{attachment_id}/preview")
async def preview_attachment(
    attachment_id: UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    attachment_service: AttachmentService = Depends(get_attachment_service),
) -> FileResponse:
    response = await attachment_service.get_preview(attachment_id, current_user.id, db)
    # Release before the body streams — see preview_temp_attachment.
    await db.close()
    return response


@router.get("/attachments/{attachment_id}/download")
async def download_attachment(
    attachment_id: UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    attachment_service: AttachmentService = Depends(get_attachment_service),
) -> FileResponse:
    response = await attachment_service.get_download(attachment_id, current_user.id, db)
    # Release before the body streams — see preview_temp_attachment.
    await db.close()
    return response


@router.post("/attachments/{attachment_id}/media-url", response_model=MediaUrlOut)
async def create_media_url(
    attachment_id: UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    attachment_service: AttachmentService = Depends(get_attachment_service),
) -> MediaUrlOut:
    await attachment_service.get_preview(attachment_id, current_user.id, db)
    token = await media_token_strategy(attachment_id, db).write_session_token(
        current_user, current_user.device_ids
    )
    return MediaUrlOut(url=AttachmentURL.build_media_url(attachment_id, token))


def _omit_referrer(request: Request) -> None:
    request.state.referrer_policy = "no-referrer"


@router.get("/media/{attachment_id}", dependencies=[Depends(_omit_referrer)])
async def serve_media(
    attachment_id: UUID,
    token: str = "",
    db: AsyncSession = Depends(get_db),
    attachment_service: AttachmentService = Depends(get_attachment_service),
) -> FileResponse:
    user = await get_user_from_token(token, db, media_token_strategy(attachment_id, db))
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials",
        )
    response = await attachment_service.get_preview(attachment_id, user.id, db)
    response.headers["Content-Security-Policy"] = "sandbox"
    # Release before the body streams — see preview_temp_attachment.
    await db.close()
    return response
