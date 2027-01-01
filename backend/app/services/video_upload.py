import logging
import os
import re
import shutil
import stat
import time
from pathlib import Path
from typing import Any
from uuid import uuid4

from app.core.config import get_settings
from app.services.exceptions import StorageException

settings = get_settings()

logger = logging.getLogger(__name__)

VIDEO_CHUNK_SIZE = 8 * 1024 * 1024
UPLOAD_ID_RE = re.compile(r"[0-9a-f-]{36}\.(mp4|m4v|mov|webm)")
VIDEO_EXTENSIONS = frozenset({".mp4", ".m4v", ".mov", ".webm"})
STALE_UPLOAD_SECONDS = 86400.0


def video_extension(filename: str) -> str | None:
    extension = os.path.splitext(filename)[1].lower()
    return extension if extension in VIDEO_EXTENSIONS else None


def require_free_space(needed: int) -> None:
    free = shutil.disk_usage(settings.STORAGE_PATH).free
    if free - needed < settings.MIN_FREE_DISK_SPACE:
        raise StorageException(
            "Not enough free disk space for this video", status_code=507
        )


class VideoUploadService:
    def __init__(self, user_id: str) -> None:
        self._folder = Path(settings.STORAGE_PATH) / "temp" / user_id / "uploads"

    def upload_path(self, upload_id: str) -> Path:
        if UPLOAD_ID_RE.fullmatch(upload_id) is None:
            raise StorageException("Video upload not found", status_code=404)
        return self._folder / upload_id

    def _part_path(self, upload_id: str) -> Path:
        final = self.upload_path(upload_id)
        return final.with_name(f"{final.name}.part")

    @staticmethod
    def _require_allowed_size(size: int) -> None:
        if size > settings.MAX_VIDEO_SIZE:
            raise StorageException(
                f"Video too large: {size} bytes exceeds {settings.MAX_VIDEO_SIZE} bytes",
                status_code=413,
            )

    def create(self, filename: str, size: int) -> str:
        extension = video_extension(filename)
        if extension is None:
            raise StorageException(f"Invalid video type: {filename}")
        self._require_allowed_size(size)
        require_free_space(2 * size)
        upload_id = f"{uuid4()}{extension}"
        self._folder.mkdir(parents=True, exist_ok=True)
        self._part_path(upload_id).touch()
        return upload_id

    def write_chunk(
        self, upload_id: str, offset: int, size: int, data: bytes | bytearray
    ) -> bool:
        # One uvicorn worker and no await: nothing runs between the checks and the
        # write, so a late chunk can't touch a finished file. An agent's video is
        # written from a thread, but its id never leaves save_agent_video.
        final = self.upload_path(upload_id)
        part = self._part_path(upload_id)
        end = offset + len(data)
        if final.exists():
            if data and end == size == final.stat().st_size:
                with final.open("rb") as file:
                    file.seek(offset)
                    if file.read() == data:
                        return True
            raise StorageException("Upload is already complete", status_code=409)
        self._require_allowed_size(size)
        if not data or end > size:
            raise StorageException("Chunk is empty or goes past the video's size")
        if not part.exists():
            raise StorageException("Video upload not found", status_code=404)
        stored_size = part.stat().st_size
        if offset > stored_size or stored_size > size:
            raise StorageException(
                f"Chunk doesn't fit the {stored_size} bytes stored so far",
                status_code=409,
            )
        require_free_space(2 * size - offset)
        with part.open("r+b") as file:
            file.seek(offset)
            file.write(data)
        if end < size:
            return False
        os.link(part, final)
        part.unlink()
        return True

    def delete(self, upload_id: str) -> None:
        self._part_path(upload_id).unlink(missing_ok=True)
        self.upload_path(upload_id).unlink(missing_ok=True)

    @staticmethod
    async def delete_stale_uploads() -> dict[str, Any]:
        # temp/ is where attachments live for good; only uploads/ holds leftovers.
        storage = Path(settings.STORAGE_PATH).resolve()
        cutoff = time.time() - STALE_UPLOAD_SECONDS
        deleted = 0
        for path in storage.glob("temp/*/uploads/*"):
            if path.parent.resolve() != path.parent:
                continue
            try:
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode) or info.st_mtime >= cutoff:
                    continue
                path.unlink()
            except OSError:
                logger.exception("Failed to delete stale upload %s", path)
                continue
            deleted += 1
        return {"deleted": deleted}
