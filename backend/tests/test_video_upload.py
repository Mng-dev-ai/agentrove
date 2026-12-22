import asyncio
import json
import os
import sys
import time
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import httpx
import pytest
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

import tests.bootstrap
from app.api.endpoints import attachments as attachments_endpoint
from app.constants import REDIS_KEY_USER_CHATS_LIVE, REDIS_KEY_USER_STREAMS_LIVE
from app.core.security import create_mcp_access_token
from app.models.db_models.channel import ChannelMember
from app.models.db_models.user import User
from app.models.db_models.workspace import Workspace
from app.services import video_upload as video_upload_module
from app.services.channels import engine as channel_engine_module
from app.services.channels.engine import channel_engine
from app.services.exceptions import ChatException, SandboxException
from app.services.maintenance import MaintenanceJob, MaintenanceService
from app.services.sandbox_providers.host_provider import LocalHostProvider
from app.services.streaming.scaffold import TurnScaffold
from app.services.video_upload import STALE_UPLOAD_SECONDS, VideoUploadService
from tests.conftest import FakeAgentHandle, LoginClient, UserFactory
from tests.fake_acp_agent import MARKER_CANCEL
from tests.helpers import (
    EndpointCache,
    create_authenticated_workspace,
    create_chat,
    send_message,
    wait_for_latest_assistant,
    wait_for_message,
    wait_for_published_envelope,
)

pytestmark = pytest.mark.anyio

UPLOADS = "/api/v1/attachments/uploads"
MODEL_ID = "sonnet"
STORAGE = tests.bootstrap.TEST_DIR / "storage"
VIDEO = b"first-chunk|second-chunk|third"
M4V_RESPONSE_SCRIPT = """\
import mimetypes
mimetypes.knownfiles = []
from pathlib import Path
from app.services.attachment import AttachmentService
response = AttachmentService._build_file_response(Path("a.m4v"), None, inline=True)
print(response.media_type)
"""


@dataclass
class Disk:
    free: int = 2**50


@dataclass
class VideoClient:
    client: httpx.AsyncClient
    headers: dict[str, str]
    workspace: Workspace

    async def create(
        self, filename: str = "clip.mp4", size: int = len(VIDEO)
    ) -> httpx.Response:
        return await self.client.post(
            UPLOADS, json={"filename": filename, "size": size}, headers=self.headers
        )

    async def put(
        self, upload_id: str, offset: int, data: bytes, size: int = len(VIDEO)
    ) -> httpx.Response:
        return await self.client.put(
            f"{UPLOADS}/{upload_id}",
            params={"offset": offset, "size": size},
            content=data,
            headers=self.headers,
        )

    async def delete(self, upload_id: str) -> httpx.Response:
        return await self.client.delete(f"{UPLOADS}/{upload_id}", headers=self.headers)

    async def new_upload(self, filename: str = "clip.mp4") -> str:
        created = await self.create(filename)
        assert created.status_code == 201, created.text
        upload_id: str = created.json()["upload_id"]
        return upload_id

    async def upload(self, filename: str = "clip.mp4") -> str:
        upload_id = await self.new_upload(filename)
        for start, end in ((0, 12), (12, 25), (25, len(VIDEO))):
            written = await self.put(upload_id, start, VIDEO[start:end])
            assert written.status_code == 200, written.text
            assert written.json() == {"complete": end == len(VIDEO)}
        return upload_id

    async def new_chat(self) -> str:
        chat = await create_chat(
            self.client, self.headers, self.workspace, model_id=MODEL_ID
        )
        chat_id: str = chat["id"]
        return chat_id

    async def new_channel(self) -> str:
        created = await self.client.post(
            "/api/v1/channels",
            json={
                "name": "Review",
                "workspace_id": str(self.workspace.id),
                "members": [{"model_id": MODEL_ID}],
            },
            headers=self.headers,
        )
        assert created.status_code == 201, created.text
        channel_id: str = created.json()["id"]
        return channel_id

    async def send(
        self, route: str, target_id: str, upload_id: str | None
    ) -> httpx.Response:
        path, data = {
            "chat": ("/api/v1/chat/chat", {"chat_id": target_id, "prompt": "Watch"}),
            "chat_queue": (f"/api/v1/chat/chats/{target_id}/queue", {}),
            "channel": (f"/api/v1/channels/{target_id}/messages", {}),
            "channel_queue": (f"/api/v1/channels/{target_id}/queue", {}),
        }[route]
        data = {"content": "Watch", "model_id": MODEL_ID, **data}
        if upload_id is not None:
            data["attached_uploads"] = json.dumps(
                [{"upload_id": upload_id, "filename": "clip.mp4"}]
            )
        return await self.client.post(path, data=data, headers=self.headers)

    async def get(self, path: str) -> Any:
        response = await self.client.get(f"/api/v1{path}", headers=self.headers)
        assert response.status_code == 200, response.text
        return response.json()

    async def user_messages(self, chat_id: str) -> list[dict[str, Any]]:
        items = (await self.get(f"/chat/chats/{chat_id}/messages"))["items"]
        return [item for item in items if item["role"] == "user"]

    def sandbox_files(self) -> dict[str, bytes]:
        folder = Path(self.workspace.workspace_path) / ".agentrove-attachments"
        return {
            path.name: path.read_bytes()
            for path in folder.glob("*")
            if path.name != ".gitignore"
        }


def stored_uploads(user_id: UUID) -> dict[str, bytes]:
    folder = STORAGE / "temp" / str(user_id) / "uploads"
    return {path.name: path.read_bytes() for path in folder.glob("*")}


def make_stale(path: Path, age: float = STALE_UPLOAD_SECONDS + 60) -> None:
    written = time.time() - age
    os.utime(path, (written, written))


def write_stale(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(VIDEO)
    make_stale(path)
    return path


def assert_video_split(output: dict[str, Any]) -> None:
    assert output["attachments"] == []
    [video] = output["video_attachments"]
    assert (video["file_type"], video["filename"]) == ("video", "clip.mp4")


@pytest.fixture(autouse=True)
def disk(monkeypatch: pytest.MonkeyPatch) -> Disk:
    disk = Disk()
    monkeypatch.setattr(video_upload_module.shutil, "disk_usage", lambda _path: disk)
    return disk


@pytest.fixture(autouse=True)
def idle_channels(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 600)
    yield
    for state in channel_engine.states.values():
        if state.timer is not None:
            state.timer.cancel()


@pytest.fixture
async def videos(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    tmp_path: Path,
    db_session: AsyncSession,
) -> VideoClient:
    headers, workspace = auth_workspace
    workspace.workspace_path = str(tmp_path / "workspace")
    Path(workspace.workspace_path).mkdir()
    await db_session.commit()
    return VideoClient(client, headers, workspace)


@pytest.mark.parametrize("route", ["chat", "chat_queue", "channel", "channel_queue"])
async def test_an_uploaded_video_reaches_the_sandbox_and_only_video_attachments(
    videos: VideoClient, endpoint_cache: EndpointCache, route: str
) -> None:
    upload_id = await videos.upload()
    user_id = videos.workspace.user_id
    chat_events = endpoint_cache.store.pubsub()
    await chat_events.subscribe(REDIS_KEY_USER_CHATS_LIVE.format(user_id=user_id))
    streams = endpoint_cache.store.pubsub()
    await streams.subscribe(REDIS_KEY_USER_STREAMS_LIVE.format(user_id=user_id))

    if route.startswith("chat"):
        chat_id = await videos.new_chat()
        if route == "chat":
            sent = await videos.send(route, chat_id, upload_id)
            assert sent.status_code == 200, sent.text
            assert_video_split(
                await wait_for_published_envelope(chat_events, "stream_started")
            )
        else:
            running = await send_message(
                videos.client,
                videos.headers,
                chat_id=chat_id,
                model_id=MODEL_ID,
                prompt=MARKER_CANCEL,
            )
            assert running.status_code == 200, running.text
            sent = await videos.send(route, chat_id, upload_id)
            assert sent.status_code == 201, sent.text
            [queued] = await videos.get(f"/chat/chats/{chat_id}/queue")
            assert_video_split(queued)
            send_now = await videos.client.post(
                f"/api/v1/chat/chats/{chat_id}/queue/{queued['id']}/send-now",
                headers=videos.headers,
            )
            assert send_now.status_code == 204, send_now.text
            handoff = await wait_for_published_envelope(streams, "queue_processing")
            assert_video_split(handoff["payload"])
        await wait_for_latest_assistant(videos.client, videos.headers, chat_id)
        [message] = [
            message
            for message in await videos.user_messages(chat_id)
            if message["content_text"] == "Watch"
        ]
        assert_video_split(message)
    else:
        channel_id = await videos.new_channel()
        if route == "channel":
            sent = await videos.send(route, channel_id, upload_id)
            assert sent.status_code == 201, sent.text
            assert_video_split(sent.json())
        else:
            channel_engine.states[UUID(channel_id)].paused = True
            sent = await videos.send(route, channel_id, upload_id)
            assert sent.status_code == 201, sent.text
            [queued] = await videos.get(f"/channels/{channel_id}/queue")
            assert_video_split(queued)
            send_now = await videos.client.post(
                f"/api/v1/channels/{channel_id}/queue/{queued['id']}/send-now",
                headers=videos.headers,
            )
            assert send_now.status_code < 300, send_now.text
        published = await wait_for_published_envelope(streams, "channel_message")
        assert_video_split(published["payload"]["message"])
        [message] = await videos.get(f"/channels/{channel_id}/messages")
        assert_video_split(message)

    assert videos.sandbox_files() == {upload_id: VIDEO}


async def test_repeating_a_middle_and_the_last_chunk_keeps_the_bytes_right(
    videos: VideoClient,
) -> None:
    upload_id = await videos.new_upload()
    responses = [
        await videos.put(upload_id, offset, VIDEO[offset:end])
        for offset, end in ((0, 12), (12, 25), (12, 25), (25, None), (25, None))
    ]

    assert [(r.status_code, r.json()) for r in responses] == [
        (200, {"complete": complete}) for complete in (False, False, False, True, True)
    ]
    assert stored_uploads(videos.workspace.user_id) == {upload_id: VIDEO}


async def test_a_complete_upload_refuses_other_bytes_and_earlier_chunks(
    videos: VideoClient,
) -> None:
    upload_id = await videos.upload()
    chat_id = await videos.new_chat()
    statuses = [
        (await videos.put(upload_id, 25, b"OTHER")).status_code,
        (await videos.put(upload_id, 0, VIDEO[:12])).status_code,
        (await videos.put(upload_id, len(VIDEO), b"x")).status_code,
        (await videos.put(upload_id, 25, VIDEO[25:], size=len(VIDEO) + 1)).status_code,
    ]
    sent = await videos.send("chat_queue", chat_id, upload_id)
    statuses.append((await videos.put(upload_id, 25, b"OTHER")).status_code)
    [queued] = await videos.get(f"/chat/chats/{chat_id}/queue")
    preview = await videos.client.get(
        queued["video_attachments"][0]["file_url"], headers=videos.headers
    )

    assert sent.status_code == 201, sent.text
    assert statuses == [409] * 5
    assert stored_uploads(videos.workspace.user_id) == {upload_id: VIDEO}
    assert preview.content == VIDEO


async def test_two_last_chunks_at_once_complete_one_file(videos: VideoClient) -> None:
    upload_id = await videos.new_upload()
    await videos.put(upload_id, 0, VIDEO[:25])

    responses = await asyncio.gather(
        *(videos.put(upload_id, 25, VIDEO[25:]) for _ in range(2))
    )

    assert [(r.status_code, r.json()) for r in responses] == [
        (200, {"complete": True})
    ] * 2
    assert stored_uploads(videos.workspace.user_id) == {upload_id: VIDEO}


async def test_a_gap_is_refused_and_a_late_chunk_revives_nothing(
    videos: VideoClient,
) -> None:
    upload_id = await videos.new_upload()
    await videos.put(upload_id, 0, VIDEO[:12])

    gap = await videos.put(upload_id, 13, VIDEO[13:25])
    stored = stored_uploads(videos.workspace.user_id)
    deleted = await videos.delete(upload_id)
    late = await videos.put(upload_id, 0, VIDEO[:12])

    assert gap.status_code == 409
    assert stored == {f"{upload_id}.part": VIDEO[:12]}
    assert deleted.status_code == 204
    assert late.status_code == 404
    assert stored_uploads(videos.workspace.user_id) == {}


async def test_a_chunk_without_a_token_is_refused_before_its_body_is_read(
    client: httpx.AsyncClient,
) -> None:
    read: list[bytes] = []

    async def body() -> AsyncIterator[bytes]:
        read.append(VIDEO)
        yield VIDEO

    response = await client.put(
        f"{UPLOADS}/00000000-0000-4000-8000-000000000000.mp4",
        params={"offset": 0, "size": len(VIDEO)},
        content=body(),
        headers={"Content-Type": "multipart/form-data; boundary=video"},
    )

    assert response.status_code == 401
    assert read == []


async def test_uploads_over_a_limit_or_with_another_extension_are_refused(
    videos: VideoClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(attachments_endpoint, "VIDEO_CHUNK_SIZE", 16)
    monkeypatch.setattr(video_upload_module.settings, "MAX_VIDEO_SIZE", len(VIDEO))
    upload_id = await videos.new_upload("CLIP.MOV")

    big_chunk = await videos.put(upload_id, 0, VIDEO[:17])
    big_video = await videos.create(size=len(VIDEO) + 1)
    grown_video = await videos.put(upload_id, 0, VIDEO[:12], size=len(VIDEO) + 1)
    wrong_type = await videos.create("clip.avi")

    assert [
        response.status_code
        for response in (big_chunk, big_video, grown_video, wrong_type)
    ] == [413, 413, 413, 400]
    assert stored_uploads(videos.workspace.user_id) == {f"{upload_id}.part": b""}


async def test_running_out_of_space_refuses_the_next_chunk_and_the_send(
    videos: VideoClient, disk: Disk
) -> None:
    plenty = disk.free
    chat_id = await videos.new_chat()
    upload_id = await videos.new_upload()
    await videos.put(upload_id, 0, VIDEO[:12])

    disk.free = 0
    refused_chunk = await videos.put(upload_id, 12, VIDEO[12:])
    stored = stored_uploads(videos.workspace.user_id)
    disk.free = plenty
    await videos.put(upload_id, 12, VIDEO[12:])
    disk.free = 0
    refused_send = await videos.send("chat_queue", chat_id, upload_id)
    copied = videos.sandbox_files()
    disk.free = plenty
    sent = await videos.send("chat_queue", chat_id, upload_id)

    assert refused_chunk.status_code == 507
    assert stored == {f"{upload_id}.part": VIDEO[:12]}
    assert refused_send.status_code == 507
    assert copied == {}
    assert sent.status_code == 201, sent.text
    assert videos.sandbox_files() == {upload_id: VIDEO}


async def test_attachments_stay_a_list_with_and_without_a_video(
    videos: VideoClient,
) -> None:
    upload_id = await videos.upload()
    chat_id = await videos.new_chat()
    channel_id = await videos.new_channel()

    for upload in (None, upload_id):
        sent = await videos.send("chat", chat_id, upload)
        assert sent.status_code == 200, sent.text
        await wait_for_message(
            videos.client,
            videos.headers,
            chat_id=chat_id,
            message_id=sent.json()["message_id"],
        )
        posted = await videos.send("channel", channel_id, upload)
        assert posted.status_code == 201, posted.text

    messages = [
        *reversed(await videos.user_messages(chat_id)),
        *await videos.get(f"/channels/{channel_id}/messages"),
    ]
    assert [
        (message["attachments"], len(message["video_attachments"]))
        for message in messages
    ] == [([], 0), ([], 1)] * 2


async def test_another_user_cannot_write_delete_or_send_an_upload(
    videos: VideoClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    owner_id = videos.workspace.user_id
    unfinished = await videos.new_upload()
    finished = await videos.upload()
    stored = stored_uploads(owner_id)
    headers, _, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="other@example.com",
        username="videoother",
    )
    other = VideoClient(videos.client, headers, workspace)
    chat_id = await other.new_chat()
    await other.new_upload()

    written = await other.put(unfinished, 0, VIDEO)
    for upload_id in (unfinished, finished):
        await other.delete(upload_id)
    sends = [
        await other.send("chat_queue", chat_id, upload_id)
        for upload_id in (finished, f"../../{owner_id}/uploads/{finished}")
    ]

    assert written.status_code == 404
    assert [send.status_code for send in sends] == [404, 404]
    assert await other.get(f"/chat/chats/{chat_id}/queue") == []
    assert stored_uploads(owner_id) == stored


async def test_an_agent_token_can_send_but_not_upload_or_attach_a_video(
    videos: VideoClient, db_session: AsyncSession
) -> None:
    upload_id = await videos.upload()
    chat_id = await videos.new_chat()
    channel_id = await videos.new_channel()
    user = await db_session.get_one(User, videos.workspace.user_id)
    token = create_mcp_access_token(
        str(user.id), user.hashed_password, frozenset(), None
    )
    agent = VideoClient(
        videos.client, {"Authorization": f"Bearer {token}"}, videos.workspace
    )

    refused = [
        await agent.create(),
        await agent.put(upload_id, 0, VIDEO),
        await agent.delete(upload_id),
        await agent.send("chat", chat_id, upload_id),
        await agent.send("chat_queue", chat_id, upload_id),
        await agent.send("channel", channel_id, upload_id),
    ]
    queued = await agent.send("chat_queue", chat_id, None)
    posted = await agent.send("channel", channel_id, None)

    assert [response.status_code for response in refused] == [403] * 6
    assert (queued.status_code, posted.status_code) == (201, 201)
    assert videos.sandbox_files() == {}


async def test_deleting_an_upload_keeps_the_sent_message_video(
    videos: VideoClient,
) -> None:
    upload_id = await videos.upload()
    channel_id = await videos.new_channel()
    sent = await videos.send("channel", channel_id, upload_id)
    [video] = sent.json()["video_attachments"]

    deleted = await videos.delete(upload_id)
    download = await videos.client.get(
        f"/api/v1/attachments/{video['id']}/download", headers=videos.headers
    )

    assert deleted.status_code == 204
    assert stored_uploads(videos.workspace.user_id) == {}
    assert (download.status_code, download.content) == (200, VIDEO)


async def test_a_failed_sandbox_copy_stores_no_message_and_can_be_retried(
    videos: VideoClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fail(*args: Any) -> None:
        raise SandboxException("copy failed")

    upload_id = await videos.upload()
    chat_id = await videos.new_chat()
    with monkeypatch.context() as broken:
        broken.setattr(LocalHostProvider, "copy_file", fail)
        failed = await videos.send("chat", chat_id, upload_id)
    messages = await videos.user_messages(chat_id)
    retried = await videos.send("chat", chat_id, upload_id)

    assert failed.status_code == 400
    assert messages == []
    assert retried.status_code == 200, retried.text
    await wait_for_latest_assistant(videos.client, videos.headers, chat_id)
    assert videos.sandbox_files() == {upload_id: VIDEO}


@pytest.mark.parametrize("vanishes", ["before_copy", "before_link"])
async def test_a_send_falls_back_to_the_link_when_its_upload_vanishes(
    videos: VideoClient, monkeypatch: pytest.MonkeyPatch, vanishes: str
) -> None:
    copy_file = LocalHostProvider.copy_file

    async def copy_while_another_send_finishes(*args: Any) -> None:
        monkeypatch.setattr(LocalHostProvider, "copy_file", copy_file)
        if vanishes == "before_link":
            await copy_file(*args)
        other = await videos.send("chat_queue", chat_id, upload_id)
        assert other.status_code == 201, other.text
        await videos.delete(upload_id)
        if vanishes == "before_copy":
            await copy_file(*args)

    upload_id = await videos.upload()
    chat_id = await videos.new_chat()
    monkeypatch.setattr(
        LocalHostProvider, "copy_file", copy_while_another_send_finishes
    )
    sent = await videos.send("chat_queue", chat_id, upload_id)

    assert sent.status_code == 201, sent.text
    assert len(await videos.get(f"/chat/chats/{chat_id}/queue")) == 2
    assert videos.sandbox_files() == {upload_id: VIDEO}


async def test_a_send_is_refused_when_its_upload_vanishes_without_a_link(
    videos: VideoClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    copy_file = LocalHostProvider.copy_file

    async def copy_after_delete(*args: Any) -> None:
        await videos.delete(upload_id)
        await copy_file(*args)

    upload_id = await videos.upload()
    chat_id = await videos.new_chat()
    monkeypatch.setattr(LocalHostProvider, "copy_file", copy_after_delete)
    sent = await videos.send("chat_queue", chat_id, upload_id)

    assert sent.status_code == 404
    assert sent.json()["detail"] == "Video upload not found. Attach the video again."
    assert await videos.get(f"/chat/chats/{chat_id}/queue") == []


async def test_an_unknown_upload_is_refused_before_other_files_are_saved(
    videos: VideoClient,
) -> None:
    chat_id = await videos.new_chat()
    response = await videos.client.post(
        f"/api/v1/chat/chats/{chat_id}/queue",
        data={
            "content": "Watch",
            "model_id": MODEL_ID,
            "attached_uploads": json.dumps(
                [{"upload_id": f"{uuid4()}.mp4", "filename": "clip.mp4"}]
            ),
        },
        files={"attached_files": ("memo.pdf", b"%PDF-1.4 fake", "application/pdf")},
        headers=videos.headers,
    )
    user_files = STORAGE / "temp" / str(videos.workspace.user_id)

    assert response.status_code == 404
    assert videos.sandbox_files() == {}
    assert [path for path in user_files.rglob("*") if path.is_file()] == []


async def test_a_channel_without_a_known_model_still_gets_the_sandbox_copy(
    videos: VideoClient, db_session: AsyncSession
) -> None:
    upload_id = await videos.upload()
    channel_id = await videos.new_channel()
    [member] = channel_engine.states[UUID(channel_id)].channel.members
    await db_session.execute(
        update(ChannelMember)
        .where(ChannelMember.id == member.id)
        .values(model_id="retired:model")
    )
    await db_session.commit()
    member.model_id = "retired:model"

    sent = await videos.send("channel", channel_id, upload_id)

    assert sent.status_code == 201, sent.text
    assert videos.sandbox_files() == {upload_id: VIDEO}


async def test_retrying_a_turn_that_failed_to_start_reuses_the_sandbox_copy(
    videos: VideoClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def fail(*args: Any) -> None:
        raise ChatException("checkpoint provisioning failed")

    upload_id = await videos.upload()
    chat_id = await videos.new_chat()
    with monkeypatch.context() as broken:
        broken.setattr(TurnScaffold, "create_checkpoint", fail)
        failed = await videos.send("chat", chat_id, upload_id)
    copied = videos.sandbox_files()
    retried = await videos.send("chat", chat_id, upload_id)

    assert failed.status_code == 400
    assert retried.status_code == 200, retried.text
    await wait_for_latest_assistant(videos.client, videos.headers, chat_id)
    assert copied == videos.sandbox_files() == {upload_id: VIDEO}


async def test_m4v_is_served_as_mp4_without_a_system_mime_table() -> None:
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        M4V_RESPONSE_SCRIPT,
        cwd=Path(__file__).resolve().parents[1],
        stdout=asyncio.subprocess.PIPE,
    )
    stdout, _ = await process.communicate()

    assert stdout.decode().splitlines()[-1:] == ["video/mp4"]


async def test_a_media_url_streams_a_video_until_its_chat_is_deleted(
    videos: VideoClient,
) -> None:
    chat_id = await videos.new_chat()
    sent = await videos.send("chat", chat_id, await videos.upload("clip.m4v"))
    assert sent.status_code == 200, sent.text
    await wait_for_latest_assistant(videos.client, videos.headers, chat_id)
    [message] = await videos.user_messages(chat_id)
    [video] = message["video_attachments"]
    created = await videos.client.post(
        f"/api/v1/attachments/{video['id']}/media-url", headers=videos.headers
    )
    assert created.status_code == 200, created.text
    url = created.json()["url"]

    full = await videos.client.get(url)
    part = await videos.client.get(url, headers={"Range": "bytes=6-10"})
    deleted = await videos.client.delete(
        f"/api/v1/chat/chats/{chat_id}", headers=videos.headers
    )
    gone = await videos.client.get(url)

    assert (full.status_code, full.content) == (200, VIDEO)
    assert full.headers["content-type"] == "video/mp4"
    assert (part.status_code, part.content) == (206, VIDEO[6:11])
    assert part.headers["content-range"] == f"bytes 6-10/{len(VIDEO)}"
    assert deleted.status_code == 204, deleted.text
    assert gone.status_code == 404


async def test_only_uploads_last_written_over_a_day_ago_are_deleted(
    videos: VideoClient,
) -> None:
    uploads = STORAGE / "temp" / str(videos.workspace.user_id) / "uploads"
    old = [f"{await videos.new_upload()}.part", await videos.upload()]
    recent = [f"{await videos.new_upload()}.part", await videos.upload()]
    for name in old:
        make_stale(uploads / name)
    for name in recent:
        make_stale(uploads / name, STALE_UPLOAD_SECONDS - 60)

    await VideoUploadService.delete_stale_uploads()

    assert set(stored_uploads(videos.workspace.user_id)) == set(recent)


async def test_old_files_outside_the_uploads_folders_stay(tmp_path: Path) -> None:
    user_files = STORAGE / "temp" / str(uuid4())
    outside = tmp_path / "outside"
    kept = [
        write_stale(path)
        for path in (
            user_files / "attachments" / "videos" / "clip.mp4",
            user_files / "images" / "photo.png",
            user_files / "pdfs" / "memo.pdf",
            user_files / "uploads" / "folder" / "clip.mp4",
            STORAGE / f"{uuid4()}.db",
            outside / "uploads" / "clip.mp4",
        )
    ]
    make_stale(user_files / "uploads" / "folder")
    file_link = user_files / "uploads" / "link.mp4"
    file_link.symlink_to(kept[-1])
    os.utime(file_link, (0, 0), follow_symlinks=False)
    linked_uploads = STORAGE / "temp" / str(uuid4())
    linked_uploads.mkdir()
    (linked_uploads / "uploads").symlink_to(outside / "uploads")
    linked_user = STORAGE / "temp" / str(uuid4())
    linked_user.symlink_to(outside)

    await VideoUploadService.delete_stale_uploads()

    assert [path for path in kept if not path.exists()] == []
    assert file_link.is_symlink()


async def test_queued_and_sent_videos_survive_the_cleanup(videos: VideoClient) -> None:
    user_id = videos.workspace.user_id
    uploads = STORAGE / "temp" / str(user_id) / "uploads"
    chat_id = await videos.new_chat()
    sent = await videos.send("chat", chat_id, await videos.upload())
    assert sent.status_code == 200, sent.text
    await wait_for_latest_assistant(videos.client, videos.headers, chat_id)
    running = await send_message(
        videos.client,
        videos.headers,
        chat_id=chat_id,
        model_id=MODEL_ID,
        prompt=MARKER_CANCEL,
    )
    assert running.status_code == 200, running.text
    queued = await videos.send("chat_queue", chat_id, await videos.upload())
    assert queued.status_code == 201, queued.text
    for path in uploads.iterdir():
        make_stale(path)

    await VideoUploadService.delete_stale_uploads()

    assert stored_uploads(user_id) == {}
    [item] = await videos.get(f"/chat/chats/{chat_id}/queue")
    assert_video_split(item)
    preview = await videos.client.get(
        item["video_attachments"][0]["file_url"], headers=videos.headers
    )
    assert (preview.status_code, preview.content) == (200, VIDEO)
    send_now = await videos.client.post(
        f"/api/v1/chat/chats/{chat_id}/queue/{item['id']}/send-now",
        headers=videos.headers,
    )
    assert send_now.status_code == 204, send_now.text
    await wait_for_latest_assistant(videos.client, videos.headers, chat_id)
    messages = [
        message
        for message in await videos.user_messages(chat_id)
        if message["content_text"] == "Watch"
    ]
    assert len(messages) == 2
    for message in messages:
        [video] = message["video_attachments"]
        download = await videos.client.get(
            f"/api/v1/attachments/{video['id']}/download", headers=videos.headers
        )
        assert (download.status_code, download.content) == (200, VIDEO)


async def test_an_upload_that_cannot_be_deleted_does_not_stop_the_next(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid4()
    for _ in range(2):
        write_stale(STORAGE / "temp" / str(user_id) / "uploads" / f"{uuid4()}.mp4")
    unlink = Path.unlink
    attempts: list[Path] = []

    def fail_once(path: Path, missing_ok: bool = False) -> None:
        attempts.append(path)
        if len(attempts) == 1:
            raise PermissionError("locked")
        unlink(path, missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_once)
    await VideoUploadService.delete_stale_uploads()
    left = list(stored_uploads(user_id))
    await VideoUploadService.delete_stale_uploads()

    assert left == [attempts[0].name]
    assert stored_uploads(user_id) == {}


async def test_maintenance_schedules_the_upload_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    jobs: list[MaintenanceJob] = []

    async def record(_service: MaintenanceService, job: MaintenanceJob) -> None:
        jobs.append(job)

    monkeypatch.setattr(MaintenanceService, "_run_job_loop", record)
    service = MaintenanceService()
    await service.start()
    await asyncio.sleep(0)
    await service.stop()

    assert [
        job.interval_seconds
        for job in jobs
        if job.run is VideoUploadService.delete_stale_uploads
    ] == [86400.0]
