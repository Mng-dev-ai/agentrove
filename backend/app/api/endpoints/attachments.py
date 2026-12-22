from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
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
from app.models.schemas.chat import (
    MediaUrlOut,
    VideoChunkWritten,
    VideoUploadCreate,
    VideoUploadCreated,
)
from app.services.attachment import AttachmentService
from app.services.exceptions import StorageException
from app.services.video_upload import VIDEO_CHUNK_SIZE, VideoUploadService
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


@router.get("/media/{attachment_id}")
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


@router.post(
    "/attachments/uploads",
    response_model=VideoUploadCreated,
    status_code=status.HTTP_201_CREATED,
)
async def create_video_upload(
    upload: VideoUploadCreate,
    current_user: User = Depends(get_current_user),
) -> VideoUploadCreated:
    return VideoUploadCreated(
        upload_id=VideoUploadService(str(current_user.id)).create(
            upload.filename, upload.size
        ),
        chunk_size=VIDEO_CHUNK_SIZE,
    )


@router.put("/attachments/uploads/{upload_id}", response_model=VideoChunkWritten)
async def write_video_chunk(
    upload_id: str,
    request: Request,
    offset: int = Query(..., ge=0),
    size: int = Query(...),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> VideoChunkWritten:
    uploads = VideoUploadService(str(current_user.id))
    await db.close()
    data = bytearray()
    async for piece in request.stream():
        data += piece
        if len(data) > VIDEO_CHUNK_SIZE:
            raise StorageException(
                f"Chunk exceeds {VIDEO_CHUNK_SIZE} bytes", status_code=413
            )
    return VideoChunkWritten(
        complete=uploads.write_chunk(upload_id, offset, size, data)
    )


@router.delete(
    "/attachments/uploads/{upload_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def delete_video_upload(
    upload_id: str, current_user: User = Depends(get_current_user)
) -> None:
    VideoUploadService(str(current_user.id)).delete(upload_id)
