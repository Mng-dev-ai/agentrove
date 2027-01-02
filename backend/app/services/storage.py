import asyncio
import os
from collections.abc import AsyncIterator
from pathlib import Path
from uuid import uuid4

from fastapi import UploadFile

from app.core.config import get_settings
from app.models.schemas.chat import AttachedUpload
from app.models.types import AgentKind, MessageAttachmentDict
from app.services.acp.adapters import NATIVE_FILE_TYPES
from app.services.exceptions import SandboxException, StorageException
from app.services.sandbox import SandboxService
from app.services.video_upload import (
    VIDEO_CHUNK_SIZE,
    VideoUploadService,
    require_free_space,
)
from app.utils.attachment_paths import (
    SANDBOX_ATTACHMENTS_DIR,
    sandbox_attachment_path,
)
from app.utils.attachment_urls import AttachmentURL

settings = get_settings()

DOCUMENT_STORAGE = {
    "audio/mpeg": ("audio", "audio"),
    "application/pdf": ("pdfs", "pdf"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": (
        "xlsx",
        "xlsx",
    ),
}

DOCUMENT_EXTENSIONS = {
    "audio/mpeg": ".mp3",
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
}


class StorageService:
    def __init__(self, sandbox_service: SandboxService) -> None:
        self.sandbox_service = sandbox_service

        self.storage_path = Path(settings.STORAGE_PATH)

        self.storage_path.mkdir(parents=True, exist_ok=True)
        for subdir in ["images", "pdfs", "xlsx"]:
            (self.storage_path / subdir).mkdir(exist_ok=True)

    @staticmethod
    def storage_target(content_type: str | None) -> tuple[str, str] | None:
        if content_type is None or content_type not in settings.ALLOWED_FILE_TYPES:
            return None
        if content_type.startswith("image/"):
            return "images", "image"
        return DOCUMENT_STORAGE.get(content_type)

    @staticmethod
    def allowed_file_types() -> list[str]:
        return [
            content_type
            for content_type in settings.ALLOWED_FILE_TYPES
            if StorageService.storage_target(content_type)
        ]

    @staticmethod
    def require_document_extension(
        filename: str | None, content_type: str | None
    ) -> None:
        expected = DOCUMENT_EXTENSIONS.get(content_type or "")
        if expected and os.path.splitext(filename or "")[1].lower() != expected:
            raise StorageException(
                f"Filename must end in {expected} for {content_type}"
            )

    async def save_attachments(
        self,
        files: list[UploadFile],
        uploads: list[AttachedUpload],
        agent_kind: AgentKind | None,
        sandbox_id: str | None,
        user_id: str,
    ) -> list[MessageAttachmentDict]:
        for upload in uploads:
            self._video_source(upload.upload_id, user_id)
        attachments = await asyncio.gather(
            *(self.save_file(file, agent_kind, sandbox_id, user_id) for file in files)
        )
        return [
            *attachments,
            *[
                await self._attach_upload(upload, sandbox_id, user_id)
                for upload in uploads
            ],
        ]

    async def save_agent_video(
        self,
        filename: str,
        size: int,
        pieces: AsyncIterator[bytes],
        sandbox_id: str | None,
        user_id: str,
    ) -> MessageAttachmentDict:
        uploads = VideoUploadService(user_id)
        upload_id = uploads.create(filename, size)
        try:
            written = 0
            buffer = bytearray()
            async for piece in pieces:
                buffer += piece
                if written + len(buffer) > size:
                    raise StorageException(
                        f"{filename} is longer than its declared {size} bytes"
                    )
                if len(buffer) >= VIDEO_CHUNK_SIZE:
                    await asyncio.to_thread(
                        uploads.write_chunk, upload_id, written, size, buffer
                    )
                    written += len(buffer)
                    buffer = bytearray()
            if written + len(buffer) != size:
                raise StorageException(
                    f"{filename} ended after {written + len(buffer)} "
                    f"of its declared {size} bytes"
                )
            if buffer:
                await asyncio.to_thread(
                    uploads.write_chunk, upload_id, written, size, buffer
                )
            [saved] = await self.save_attachments(
                [],
                [AttachedUpload(upload_id=upload_id, filename=filename)],
                None,
                sandbox_id,
                user_id,
            )
            return saved
        finally:
            uploads.delete(upload_id)

    async def _attach_upload(
        self, upload: AttachedUpload, sandbox_id: str | None, user_id: str
    ) -> MessageAttachmentDict:
        relative_file_path = self._video_path(upload.upload_id, user_id)
        if sandbox_id:
            source = self._video_source(upload.upload_id, user_id)
            require_free_space(source.stat().st_size)
            await self._ignore_attachments_dir(sandbox_id)
            provider = self.sandbox_service.provider
            sandbox_path = sandbox_attachment_path(relative_file_path)
            try:
                await provider.copy_file(sandbox_id, source, sandbox_path)
            except (FileNotFoundError, SandboxException):
                if source.exists():
                    raise
                source = self._video_source(upload.upload_id, user_id)
                await provider.copy_file(sandbox_id, source, sandbox_path)
        source = self._video_source(upload.upload_id, user_id)
        linked = self.storage_path / relative_file_path
        if source != linked:
            linked.parent.mkdir(parents=True, exist_ok=True)
            os.link(source, linked)
        return {
            "file_url": AttachmentURL.build_temp_preview_url(relative_file_path),
            "file_path": relative_file_path,
            "file_type": "video",
            "filename": upload.filename,
        }

    @staticmethod
    def _video_path(upload_id: str, user_id: str) -> str:
        return f"temp/{user_id}/attachments/videos/{upload_id}"

    def _video_source(self, upload_id: str, user_id: str) -> Path:
        uploaded = VideoUploadService(user_id).upload_path(upload_id)
        linked = self.storage_path / self._video_path(upload_id, user_id)
        for source in (linked, uploaded):
            if source.exists():
                return source
        raise StorageException(
            "Video upload not found. Attach the video again.", status_code=404
        )

    async def _ignore_attachments_dir(self, sandbox_id: str) -> None:
        await self.sandbox_service.provider.write_file(
            sandbox_id=sandbox_id,
            path=f"{SANDBOX_ATTACHMENTS_DIR}/.gitignore",
            content="*\n",
        )

    async def save_file(
        self,
        file: UploadFile,
        agent_kind: AgentKind | None,
        sandbox_id: str | None = None,
        user_id: str | None = None,
    ) -> MessageAttachmentDict:
        target = self.storage_target(file.content_type)
        if target is None:
            raise StorageException(f"Invalid file type: {file.content_type}")
        folder, file_type = target

        if not file.filename:
            raise StorageException("Filename is required")

        contents = await file.read()

        if len(contents) > settings.MAX_UPLOAD_SIZE:
            raise StorageException(
                f"File too large: {len(contents)} bytes exceeds {settings.MAX_UPLOAD_SIZE} bytes"
            )

        ext = os.path.splitext(file.filename)[1].lower()
        unique_filename = f"{uuid4()}{ext}"

        if not user_id:
            raise StorageException("user_id is required for temp attachments")

        relative_file_path = f"temp/{user_id}/attachments/{folder}/{unique_filename}"
        physical_file_path = self.storage_path / relative_file_path
        physical_file_path.parent.mkdir(parents=True, exist_ok=True)

        physical_file_path.write_bytes(contents)

        file_url = AttachmentURL.build_temp_preview_url(relative_file_path)

        if (
            sandbox_id
            and agent_kind is not None
            and file_type not in NATIVE_FILE_TYPES[agent_kind]
        ):
            # Fail if sandbox copy unavailable (agent reads from sandbox).
            # Skip write for inline ACP types (dead data; pollutes desktop workspaces).
            # Relative path so both providers resolve under workspace (Host rejects abs).
            try:
                await self._ignore_attachments_dir(sandbox_id)
                await self.sandbox_service.provider.write_file(
                    sandbox_id=sandbox_id,
                    path=sandbox_attachment_path(relative_file_path),
                    content=contents,
                )
            except BaseException:
                self.delete_file(relative_file_path)
                raise

        return {
            "file_url": file_url,
            "file_path": relative_file_path,
            "file_type": file_type,
            "filename": file.filename,
        }

    def delete_file(self, relative_file_path: str) -> None:
        (self.storage_path / relative_file_path).unlink()
