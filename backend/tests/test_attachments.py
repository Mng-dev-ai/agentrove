from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

import tests.bootstrap
from app.catalog import MODELS
from app.core import security
from app.core.config import get_settings
from app.models.db_models.channel import (
    Channel,
    ChannelMessage,
    ChannelMessageAttachment,
)
from app.models.db_models.chat import Chat, Message, MessageAttachment
from app.models.db_models.enums import AttachmentType, MessageRole, MessageStreamStatus
from app.models.db_models.user import User
from app.models.db_models.workspace import Workspace
from app.services import storage as storage_module
from app.services.sandbox_providers.base import SandboxProvider

from tests.conftest import EmailCapture, LoginClient, UserFactory
from tests.helpers import (
    FakeProviderFactory,
    FakeSandboxProvider,
    create_authenticated_workspace,
    create_chat_row,
    pair_device,
)


pytestmark = pytest.mark.anyio


async def create_attachment_row(
    db_session: AsyncSession,
    user: User,
    workspace: Workspace,
    *,
    file_path: str,
    filename: str = "notes.txt",
) -> MessageAttachment:
    chat = await create_chat_row(db_session, user, workspace)

    message = Message(
        chat_id=chat.id,
        content_text="See attachment",
        content_render={"events": [{"type": "user_text", "text": "See attachment"}]},
        role=MessageRole.USER,
        stream_status=MessageStreamStatus.COMPLETED,
    )
    db_session.add(message)
    await db_session.flush()

    attachment = MessageAttachment(
        message_id=message.id,
        file_url="/api/v1/attachments/pending/preview",
        file_path=file_path,
        file_type=AttachmentType.PDF,
        filename=filename,
    )
    db_session.add(attachment)
    await db_session.commit()
    await db_session.refresh(attachment)
    return attachment


def storage_path(*parts: str) -> Path:
    return tests.bootstrap.TEST_DIR.joinpath("storage", *parts)


async def test_attachment_preview_and_download_serve_owned_file(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    file_path = storage_path("attachments", str(user.id), "notes.txt")
    file_path.parent.mkdir(parents=True, exist_ok=True)
    file_path.write_text("attachment body", encoding="utf-8")
    attachment = await create_attachment_row(
        db_session,
        user,
        workspace,
        file_path=str(file_path.relative_to(storage_path())),
    )

    preview_response = await client.get(
        f"/api/v1/attachments/{attachment.id}/preview", headers=headers
    )
    download_response = await client.get(
        f"/api/v1/attachments/{attachment.id}/download", headers=headers
    )

    assert preview_response.status_code == 200
    assert preview_response.text == "attachment body"
    assert preview_response.headers["cache-control"] == "private, max-age=3600"
    assert preview_response.headers["content-disposition"].startswith("inline;")
    assert download_response.status_code == 200
    assert download_response.text == "attachment body"
    assert download_response.headers["content-disposition"].startswith("attachment;")


async def test_attachment_preview_rejects_other_user(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    owner_headers, owner, workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="attachment-owner@example.com",
        username="attachmentowner",
    )
    other_headers, _other_user, _other_workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="attachment-other@example.com",
        username="attachmentother",
    )
    file_path = storage_path("attachments", str(owner.id), "private.txt")
    file_path.parent.mkdir(parents=True, exist_ok=True)
    file_path.write_text("private attachment", encoding="utf-8")
    attachment = await create_attachment_row(
        db_session,
        owner,
        workspace,
        file_path=str(file_path.relative_to(storage_path())),
        filename="private.txt",
    )

    owner_response = await client.get(
        f"/api/v1/attachments/{attachment.id}/preview", headers=owner_headers
    )
    other_response = await client.get(
        f"/api/v1/attachments/{attachment.id}/preview", headers=other_headers
    )

    assert owner_response.status_code == 200
    assert other_response.status_code == 403
    assert other_response.json()["detail"] == "Access denied"


async def test_attachment_preview_returns_404_for_missing_file(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_attachment_row(
        db_session,
        user,
        workspace,
        file_path=f"attachments/{user.id}/missing.txt",
        filename="missing.txt",
    )

    response = await client.get(
        f"/api/v1/attachments/{attachment.id}/preview", headers=headers
    )

    assert response.status_code == 404
    assert response.json()["detail"] == "File not found"


async def test_temp_attachment_preview_allows_only_current_user_temp_dir(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    temp_file = storage_path("temp", str(user.id), "draft.txt")
    temp_file.parent.mkdir(parents=True, exist_ok=True)
    temp_file.write_text("draft attachment", encoding="utf-8")
    other_temp_file = storage_path("temp", "other-user", "draft.txt")
    other_temp_file.parent.mkdir(parents=True, exist_ok=True)
    other_temp_file.write_text("other draft", encoding="utf-8")

    preview_response = await client.get(
        "/api/v1/attachments/temp/preview",
        params={"path": str(temp_file.relative_to(storage_path()))},
        headers=headers,
    )
    other_response = await client.get(
        "/api/v1/attachments/temp/preview",
        params={"path": str(other_temp_file.relative_to(storage_path()))},
        headers=headers,
    )
    traversal_response = await client.get(
        "/api/v1/attachments/temp/preview",
        params={"path": f"temp/{user.id}/../other-user/draft.txt"},
        headers=headers,
    )

    assert preview_response.status_code == 200
    assert preview_response.text == "draft attachment"
    assert preview_response.headers["content-disposition"].startswith("inline;")
    assert other_response.status_code == 403
    assert traversal_response.status_code == 403


async def test_temp_attachment_preview_returns_404_for_missing_file(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )

    response = await client.get(
        "/api/v1/attachments/temp/preview",
        params={"path": f"temp/{user.id}/missing.txt"},
        headers=headers,
    )

    assert response.status_code == 404
    assert response.json()["detail"] == "File not found"


async def test_attachment_download_returns_404_for_unknown_attachment(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, _user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )

    response = await client.get(
        f"/api/v1/attachments/{uuid4()}/download", headers=headers
    )

    assert response.status_code == 404
    assert response.json()["detail"] == "Attachment not found"


async def test_attachment_preview_rejects_path_escaping_storage_dir(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_attachment_row(
        db_session,
        user,
        workspace,
        file_path="../outside-storage.txt",
        filename="outside-storage.txt",
    )

    response = await client.get(
        f"/api/v1/attachments/{attachment.id}/preview", headers=headers
    )

    assert response.status_code == 403
    assert response.json()["detail"] == "Access denied"


CODEX_MODEL_ID = next(
    model_id for model_id, info in MODELS.items() if info.agent_kind.value == "codex"
)


@pytest.fixture
def sandbox_provider(monkeypatch: pytest.MonkeyPatch) -> FakeSandboxProvider:
    provider = FakeSandboxProvider()
    monkeypatch.setattr(
        SandboxProvider, "create_provider", FakeProviderFactory(provider)
    )
    return provider


@pytest.mark.parametrize(
    ("filename", "content", "content_type", "file_type", "copied_to_sandbox"),
    [
        ("doc.pdf", b"%PDF-1.4 fake", "application/pdf", "pdf", True),
        ("pic.png", b"\x89PNG fake", "image/png", "image", False),
    ],
    ids=["pdf-needs-sandbox-copy", "image-read-inline"],
)
async def test_queue_message_upload_stores_previewable_file(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    sandbox_provider: FakeSandboxProvider,
    filename: str,
    content: bytes,
    content_type: str,
    file_type: str,
    copied_to_sandbox: bool,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)

    response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue",
        data={"content": "Look at this", "model_id": CODEX_MODEL_ID},
        files={"attached_files": (filename, content, content_type)},
        headers=headers,
    )
    queue_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )
    [stored] = queue_response.json()[0]["attachments"]
    preview_response = await client.get(stored["file_url"], headers=headers)

    assert response.status_code == 201
    assert stored["filename"] == filename
    assert stored["file_type"] == file_type
    assert preview_response.status_code == 200
    assert preview_response.content == content
    # Codex reads images inline; anything else must also exist in the sandbox
    # because the agent opens it from the workspace.
    if copied_to_sandbox:
        [(sandbox_id, path, written)] = sandbox_provider.writes
        assert sandbox_id == workspace.sandbox_id
        assert path.endswith(".pdf")
        assert written == content
    else:
        assert sandbox_provider.writes == []


@pytest.mark.parametrize(
    ("filename", "content", "content_type", "detail"),
    [
        (
            "virus.exe",
            b"MZ",
            "application/octet-stream",
            "Invalid file type: application/octet-stream",
        ),
        (
            "huge.png",
            b"0" * 17,
            "image/png",
            "File too large: 17 bytes exceeds 16 bytes",
        ),
    ],
    ids=["invalid-type", "oversized"],
)
async def test_queue_message_upload_rejects_invalid_file_without_queueing(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    sandbox_provider: FakeSandboxProvider,
    filename: str,
    content: bytes,
    content_type: str,
    detail: str,
) -> None:
    monkeypatch.setattr(storage_module.settings, "MAX_UPLOAD_SIZE", 16)
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)

    response = await client.post(
        f"/api/v1/chat/chats/{chat.id}/queue",
        data={"content": "Bad file", "model_id": CODEX_MODEL_ID},
        files={"attached_files": (filename, content, content_type)},
        headers=headers,
    )
    queue_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/queue", headers=headers
    )

    assert response.status_code == 400
    assert response.json()["detail"] == detail
    assert queue_response.json() == []
    assert sandbox_provider.writes == []


async def test_attach_file_to_in_progress_turn(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    sandbox_provider: FakeSandboxProvider,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    other_headers, _other_user, _other_workspace = await create_authenticated_workspace(
        db_session,
        create_user,
        login,
        email="attach-turn-other@example.com",
        username="attachturnother",
    )
    chat = await create_chat_row(db_session, user, workspace)
    url = f"/api/v1/chat/chats/{chat.id}/attachments"
    upload = {"file": ("shot.png", b"\x89PNG turn", "image/png")}

    idle_response = await client.post(url, files=upload, headers=headers)

    message = Message(
        chat_id=chat.id,
        content_text="",
        content_render={"events": []},
        role=MessageRole.ASSISTANT,
        stream_status=MessageStreamStatus.IN_PROGRESS,
    )
    db_session.add(message)
    await db_session.commit()

    other_response = await client.post(url, files=upload, headers=other_headers)
    response = await client.post(url, files=upload, headers=headers)
    attachment = response.json()
    preview_response = await client.get(attachment["file_url"], headers=headers)
    messages_response = await client.get(
        f"/api/v1/chat/chats/{chat.id}/messages", headers=headers
    )

    assert idle_response.status_code == 409
    assert other_response.status_code == 404
    assert response.status_code == 201
    assert attachment["message_id"] == str(message.id)
    assert attachment["filename"] == "shot.png"
    assert attachment["file_type"] == "image"
    assert preview_response.status_code == 200
    assert preview_response.content == b"\x89PNG turn"
    [message_item] = messages_response.json()["items"]
    assert [a["id"] for a in message_item["attachments"]] == [attachment["id"]]
    assert sandbox_provider.writes == []


async def test_instance_advertises_the_upload_limits_save_file_enforces(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    sandbox_provider: FakeSandboxProvider,
) -> None:
    monkeypatch.setattr(storage_module.settings, "MAX_UPLOAD_SIZE", 16)
    monkeypatch.setattr(
        storage_module.settings,
        "ALLOWED_FILE_TYPES",
        ["image/png", "application/pdf", "text/plain"],
    )
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)

    limits = (await client.get("/api/v1/instance")).json()
    uploads = {
        name: await client.post(
            f"/api/v1/chat/chats/{chat.id}/queue",
            data={"content": name, "model_id": CODEX_MODEL_ID},
            files={"attached_files": (name, content, content_type)},
            headers=headers,
        )
        for name, content, content_type in [
            ("at-limit.png", b"0" * limits["max_upload_size"], "image/png"),
            ("over.png", b"0" * (limits["max_upload_size"] + 1), "image/png"),
            ("unhandled.txt", b"text", "text/plain"),
            ("unlisted.jpg", b"jpeg", "image/jpeg"),
        ]
    }

    assert limits["max_upload_size"] == 16
    assert limits["allowed_file_types"] == ["image/png", "application/pdf"]
    assert uploads["at-limit.png"].status_code == 201
    assert uploads["over.png"].json()["detail"] == (
        "File too large: 17 bytes exceeds 16 bytes"
    )
    assert uploads["unhandled.txt"].json()["detail"] == "Invalid file type: text/plain"
    assert uploads["unlisted.jpg"].json()["detail"] == "Invalid file type: image/jpeg"


@pytest.mark.parametrize(
    ("filename", "preflight_type"),
    [
        ("doc.pdf", "application/pdf"),
        (
            "sheet.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
    ],
    ids=["pdf", "xlsx"],
)
@pytest.mark.parametrize("browser_type", ["", "application/octet-stream"])
async def test_untyped_document_is_stored_only_under_the_type_preflight_assigns(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    sandbox_provider: FakeSandboxProvider,
    filename: str,
    preflight_type: str,
    browser_type: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)

    as_sent_by_browser, as_sent_after_preflight = [
        await client.post(
            f"/api/v1/chat/chats/{chat.id}/queue",
            data={"content": "Document", "model_id": CODEX_MODEL_ID},
            files={"attached_files": (filename, b"document", content_type)},
            headers=headers,
        )
        for content_type in (browser_type, preflight_type)
    ]

    assert as_sent_by_browser.status_code == 400
    assert as_sent_by_browser.json()["detail"].startswith("Invalid file type")
    assert as_sent_after_preflight.status_code == 201


async def create_stored_attachment(
    db_session: AsyncSession, user: User, workspace: Workspace
) -> MessageAttachment:
    file_path = storage_path("attachments", str(user.id), "clip.mp4")
    file_path.parent.mkdir(parents=True, exist_ok=True)
    file_path.write_bytes(b"media body")
    return await create_attachment_row(
        db_session,
        user,
        workspace,
        file_path=str(file_path.relative_to(storage_path())),
        filename="clip.mp4",
    )


async def create_media_url(
    client: AsyncClient, attachment_id: UUID, headers: dict[str, str]
) -> str:
    response = await client.post(
        f"/api/v1/attachments/{attachment_id}/media-url", headers=headers
    )
    assert response.status_code == 200, response.text
    url: str = response.json()["url"]
    assert url.startswith(f"/api/v1/media/{attachment_id}?token=")
    return url


async def test_media_url_serves_the_file_and_ranges_without_a_header(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_stored_attachment(db_session, user, workspace)

    url = await create_media_url(client, attachment.id, headers)
    full = await client.get(url)
    partial = await client.get(url, headers={"Range": "bytes=2-4"})

    assert full.status_code == 200
    assert full.content == b"media body"
    assert full.headers["content-disposition"].startswith("inline;")
    assert partial.status_code == 206
    assert partial.content == b"dia"
    assert partial.headers["content-range"] == "bytes 2-4/10"


@pytest.mark.parametrize("case", ["missing", "expired", "other_attachment", "access"])
async def test_media_route_rejects_other_tokens(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_stored_attachment(db_session, user, workspace)
    other = await create_stored_attachment(db_session, user, workspace)
    if case == "expired":
        monkeypatch.setattr(security, "MEDIA_TOKEN_LIFETIME_SECONDS", -1)
    minted_for = other if case == "other_attachment" else attachment
    minted = (await create_media_url(client, minted_for.id, headers)).split("token=")[1]
    params = {
        "missing": {},
        "expired": {"token": minted},
        "other_attachment": {"token": minted},
        "access": {"token": headers["Authorization"].removeprefix("Bearer ")},
    }[case]

    response = await client.get(f"/api/v1/media/{attachment.id}", params=params)

    assert response.status_code == 401


async def test_media_token_is_not_a_bearer_token(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_stored_attachment(db_session, user, workspace)
    url = await create_media_url(client, attachment.id, headers)

    response = await client.get(
        "/api/v1/auth/me",
        headers={"Authorization": f"Bearer {url.split('token=')[1]}"},
    )

    assert response.status_code == 401


@pytest.mark.parametrize("event", ["unpaired", "password_changed", "deactivated"])
async def test_media_url_stops_working_when_access_is_revoked(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    email_capture: EmailCapture,
    event: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_stored_attachment(db_session, user, workspace)
    minting_headers = headers
    if event == "unpaired":
        paired = (await pair_device(client, headers)).json()
        minting_headers = {"Authorization": f"Bearer {paired['access_token']}"}
    url = await create_media_url(client, attachment.id, minting_headers)
    assert (await client.get(url)).status_code == 200

    if event == "unpaired":
        response = await client.delete(
            f"/api/v1/auth/devices/{paired['device_id']}", headers=headers
        )
        assert response.status_code == 204
    elif event == "password_changed":
        await client.post("/api/v1/auth/forgot-password", json={"email": user.email})
        [sent] = email_capture.password_reset
        response = await client.post(
            "/api/v1/auth/reset-password",
            json={"token": sent["token"], "password": "newpassword123"},
        )
        assert response.status_code == 200
    else:
        await db_session.execute(
            update(User).where(User.id == user.id).values(is_active=False)
        )
        await db_session.commit()

    assert (await client.get(url)).status_code == 401


@pytest.mark.parametrize("deleted", ["chat", "message", "chat_row"])
async def test_deleted_chat_attachment_is_not_served(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    sandbox_provider: FakeSandboxProvider,
    deleted: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_stored_attachment(db_session, user, workspace)
    message = await db_session.get_one(Message, attachment.message_id)
    url = await create_media_url(client, attachment.id, headers)
    paths = [
        url,
        f"/api/v1/attachments/{attachment.id}/preview",
        f"/api/v1/attachments/{attachment.id}/download",
    ]
    for path in paths:
        assert (await client.get(path, headers=headers)).status_code == 200

    if deleted == "chat":
        response = await client.delete(
            f"/api/v1/chat/chats/{message.chat_id}", headers=headers
        )
        assert response.status_code == 204
    else:
        target = (
            update(Message).where(Message.id == message.id)
            if deleted == "message"
            else update(Chat).where(Chat.id == message.chat_id)
        )
        await db_session.execute(target.values(deleted_at=datetime.now(timezone.utc)))
        await db_session.commit()

    for path in paths:
        assert (await client.get(path, headers=headers)).status_code == 404, path


async def test_media_response_headers_protect_the_token_and_session(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    attachment = await create_stored_attachment(db_session, user, workspace)
    url = await create_media_url(client, attachment.id, headers)

    full = await client.get(url)
    partial = await client.get(url, headers={"Range": "bytes=0-1"})
    unauthorized = await client.get(f"/api/v1/media/{attachment.id}?token=bad")
    malformed = await client.get(url.replace("/media/", "/media/not-a-uuid-", 1))
    head = await client.head(url)
    post = await client.post(url)
    redirect = await client.get(url.replace("?", "/?", 1))
    unmatched = await client.get(url.replace("?", "/extra?", 1))

    assert (full.status_code, partial.status_code) == (200, 206)
    for response in (full, partial):
        assert response.headers["content-security-policy"] == "sandbox"
        assert response.headers["referrer-policy"] == "no-referrer"
    not_served = (unauthorized, malformed, head, post, redirect, unmatched)
    assert [r.status_code for r in not_served] == [401, 422, 405, 405, 307, 404]
    assert [r.headers["referrer-policy"] for r in not_served] == ["no-referrer"] * 6


async def test_other_routes_keep_the_default_referrer_policy(
    client: AsyncClient,
) -> None:
    response = await client.get("/api/v1/instance")

    assert response.headers["referrer-policy"] == get_settings().REFERRER_POLICY


async def test_channel_reply_attachment_has_a_media_url(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    stored = await create_stored_attachment(db_session, user, workspace)
    channel = Channel(name="team", user_id=user.id, workspace_id=workspace.id)
    db_session.add(channel)
    await db_session.flush()
    reply = ChannelMessage(
        channel_id=channel.id,
        seq=1,
        content="",
        status="completed",
        attachments=[
            ChannelMessageAttachment(
                file_url="/api/v1/attachments/pending/preview",
                file_path=stored.file_path,
                file_type="image",
                filename="clip.mp4",
            )
        ],
    )
    db_session.add(reply)
    await db_session.commit()

    url = await create_media_url(client, reply.attachments[0].id, headers)
    response = await client.get(url)

    assert response.status_code == 200
    assert response.content == b"media body"


async def test_media_url_creation_rejects_another_user(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    _headers, owner, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    other_headers, _other, _other_workspace = await create_authenticated_workspace(
        db_session, create_user, login, email="other@example.com", username="other"
    )
    attachment = await create_stored_attachment(db_session, owner, workspace)

    response = await client.post(
        f"/api/v1/attachments/{attachment.id}/media-url", headers=other_headers
    )

    assert response.status_code == 403
