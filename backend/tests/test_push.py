import asyncio
from datetime import datetime, timezone
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import get_password_hash
from app.db.session import SessionLocal, begin_immediate
from app.models.db_models.push import PushDevice
from app.models.db_models.user import User, UserSettings
from app.models.db_models.workspace import Workspace
from app.services.push import PushService

from tests.conftest import (
    EmailCapture,
    FakeAgentHandle,
    FakeApns,
    LoginClient,
    UserFactory,
)
from tests.fake_acp_agent import (
    MARKER_ASK_USER_QUESTION,
    MARKER_CRASH_MID_PROMPT,
    MARKER_ELICITATION,
    MARKER_EXIT_PLAN_MODE,
    MARKER_PERMISSION,
)
from tests.helpers import (
    DEVICE_TOKEN,
    RACE_WINDOW_SECONDS,
    create_authenticated_workspace,
    create_chat,
    create_chat_row,
    deliveries,
    post_message,
    read_message_events,
    register_device,
    send_message,
    wait_for_message,
    wait_for_message_event,
)

pytestmark = pytest.mark.anyio

CHANNEL_ID = UUID(int=1)

PERMISSIONS = {"perm:perm", "perm:plan"}

QUESTIONS = {"perm:ask", "ask:elicit", "ask:chat-elicit"}

COMPLETIONS = {"c:complete", f"{CHANNEL_ID}:complete"}

INBOX = "inbox"

EVERY_EVENT = PERMISSIONS | QUESTIONS | COMPLETIONS | {INBOX}

SUB_THREAD_EVENTS = {
    "perm:perm",
    "perm:plan",
    "perm:ask",
    "ask:chat-elicit",
    "c:complete",
}


async def test_push_device_follows_the_latest_account_and_unregister_is_scoped(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    apns: FakeApns,
) -> None:
    first_headers, first, first_ws = await create_authenticated_workspace(
        db_session, create_user, login
    )
    second_headers, second, _ws = await create_authenticated_workspace(
        db_session, create_user, login, email="s@example.com", username="second"
    )
    chat = await create_chat_row(db_session, first, first_ws)
    await register_device(client, first_headers)
    await post_message(client, first_headers, chat.id)
    assert len(await deliveries(db_session)) == 1

    await register_device(client, second_headers, sandbox=False)

    assert await deliveries(db_session) == []
    device = await db_session.scalar(
        select(PushDevice).execution_options(populate_existing=True)
    )
    assert device is not None
    assert (device.user_id, device.sandbox) == (second.id, False)
    stale = await client.delete(
        f"/api/v1/push/devices/{DEVICE_TOKEN}", headers=first_headers
    )
    assert stale.status_code == 204
    assert await db_session.scalar(select(PushDevice.user_id)) == second.id
    removed = await client.delete(
        f"/api/v1/push/devices/{DEVICE_TOKEN}", headers=second_headers
    )
    assert removed.status_code == 204
    assert await db_session.scalar(select(PushDevice.id)) is None


async def pair_phone(client: AsyncClient, headers: dict[str, str], token: str) -> str:
    pairing = await client.post("/api/v1/auth/pairing", headers=headers)
    paired = (
        await client.post(
            "/api/v1/auth/pair",
            json={"secret": pairing.json()["secret"], "device_name": "Phone"},
        )
    ).json()
    await register_device(
        client, {"Authorization": f"Bearer {paired['access_token']}"}, token
    )
    return str(paired["device_id"])


async def test_revoking_a_paired_device_removes_only_its_push_registration(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    apns: FakeApns,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    lost_id = await pair_phone(client, headers, "aa")
    await pair_phone(client, headers, "bb")
    await post_message(client, headers, chat.id, "Queued")
    assert len(await deliveries(db_session)) == 2

    revoked = await client.delete(f"/api/v1/auth/devices/{lost_id}", headers=headers)

    assert revoked.status_code == 204
    assert (await db_session.scalars(select(PushDevice.token))).all() == ["bb"]
    await post_message(client, headers, chat.id, "After")
    assert await PushService().send_due() == {"sent": 2}
    assert {request.url.path for request in apns.requests} == {"/3/device/bb"}
    assert len(await deliveries(db_session)) == 2


async def test_password_reset_removes_every_push_registration(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    apns: FakeApns,
    email_capture: EmailCapture,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    await register_device(client, headers)
    await pair_phone(client, headers, "aa")
    await post_message(client, headers, chat.id, "Queued")
    assert len(await deliveries(db_session)) == 2
    await client.post("/api/v1/auth/forgot-password", json={"email": user.email})
    [sent] = email_capture.password_reset

    reset = await client.post(
        "/api/v1/auth/reset-password",
        json={"token": sent["token"], "password": "newpassword123"},
    )

    assert reset.status_code == 200
    assert (await db_session.scalars(select(PushDevice.id))).all() == []
    tokens = await login(email=user.email, password="newpassword123")
    await post_message(
        client, {"Authorization": f"Bearer {tokens['access_token']}"}, chat.id
    )
    assert await deliveries(db_session) == []
    assert await PushService().send_due() == {}
    assert apns.requests == []


async def test_registration_served_after_a_password_reset_is_rejected(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    email_capture: EmailCapture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    await client.post("/api/v1/auth/forgot-password", json={"email": user.email})
    [sent] = email_capture.password_reset
    register_device_after_auth = PushService.register_device

    async def reset_then_register(*args: Any) -> bool:
        reset = await client.post(
            "/api/v1/auth/reset-password",
            json={"token": sent["token"], "password": "newpassword123"},
        )
        assert reset.status_code == 200
        return await register_device_after_auth(*args)

    monkeypatch.setattr(PushService, "register_device", reset_then_register)

    late = await client.post(
        "/api/v1/push/devices",
        json={"token": DEVICE_TOKEN, "sandbox": True},
        headers=headers,
    )

    assert late.status_code == 401
    assert await db_session.scalar(select(PushDevice.id)) is None


async def test_registration_waits_for_a_password_reset_committing_under_it(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> None:
    headers, user, _workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    async with SessionLocal() as writer:
        await begin_immediate(writer)
        await writer.execute(
            update(User)
            .where(User.id == user.id)
            .values(hashed_password=get_password_hash("newpassword123"))
        )
        registering = asyncio.create_task(
            client.post(
                "/api/v1/push/devices",
                json={"token": DEVICE_TOKEN, "sandbox": True},
                headers=headers,
            )
        )
        await asyncio.sleep(RACE_WINDOW_SECONDS)
        await writer.commit()
    response = await registering

    assert response.status_code == 401
    assert await db_session.scalar(select(PushDevice.id)) is None


async def test_disabled_notifications_suppress_queued_and_new_pushes(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    apns: FakeApns,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    await register_device(client, headers)
    await post_message(client, headers, chat.id, "Queued")
    await db_session.execute(
        update(UserSettings)
        .where(UserSettings.user_id == user.id)
        .values(notifications_enabled=False)
    )
    await db_session.commit()

    assert await PushService().send_due() == {"sent": 0}
    await post_message(client, headers, chat.id, "Suppressed")

    assert apns.requests == []
    [delivery] = await deliveries(db_session)
    assert delivery.title == "Queued"
    assert delivery.finished_at is not None


async def enqueue_every_event(user_id: UUID, *, sub_thread: bool) -> None:
    push = PushService()
    for request_id, tool_name in [
        ("perm", "Bash"),
        ("plan", "ExitPlanMode"),
        ("ask", "AskUserQuestion"),
    ]:
        await push.notify_permission(
            user_id=user_id,
            path="/chat/c",
            request_id=request_id,
            tool_name=tool_name,
            notice=PushService.permission_notice(tool_name),
            sub_thread=sub_thread,
        )
    await push.notify_question(
        user_id=user_id,
        path="/channels/x",
        request_id="elicit",
        title="#x",
        body="?",
        sub_thread=False,
    )
    await push.notify_question(
        user_id=user_id,
        path="/chat/c",
        request_id="chat-elicit",
        title="Question for you",
        body="Which branch?",
        sub_thread=sub_thread,
    )
    await push.notify_completion(
        user_id=user_id,
        chat_id="c",
        message_id="m",
        notice=PushService.completion_notice(failed=False, reply="Done"),
        sub_thread=sub_thread,
    )
    await push.notify_channel_completion(
        user_id=user_id,
        channel_id=CHANNEL_ID,
        message_id=uuid4(),
        title="#x",
        body="Done",
    )


@pytest.mark.parametrize(
    ("setting", "sub_thread", "suppressed"),
    [
        (None, True, set()),
        ("notify_permission_requests", False, PERMISSIONS),
        ("notify_questions", False, QUESTIONS),
        ("notify_completions", False, COMPLETIONS),
        ("notify_inbox_messages", True, {INBOX}),
        ("notifications_enabled", True, EVERY_EVENT),
        ("notify_sub_threads", True, SUB_THREAD_EVENTS),
        ("notify_sub_threads", False, set()),
    ],
    ids=[
        "all-on",
        "permissions-off",
        "questions-off",
        "completions-off",
        "inbox-off",
        "master-off",
        "sub-threads-off",
        "sub-threads-off-top-level",
    ],
)
async def test_per_event_settings_gate_push_enqueue(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    apns: FakeApns,
    setting: str | None,
    sub_thread: bool,
    suppressed: set[str],
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    await register_device(client, headers)
    if setting is not None:
        await db_session.execute(
            update(UserSettings)
            .where(UserSettings.user_id == user.id)
            .values({setting: False})
        )
        await db_session.commit()

    await enqueue_every_event(user.id, sub_thread=sub_thread)
    inbox = (await post_message(client, headers, chat.id)).json()

    queued = {
        delivery.collapse_id: delivery for delivery in await deliveries(db_session)
    }
    assert set(queued) == {
        f"inbox:{inbox['id']}" if key == INBOX else key
        for key in EVERY_EVENT - suppressed
    }
    if "perm:ask" in queued:
        assert queued["perm:ask"].title == "Question for you"


@pytest.mark.parametrize(
    ("status_code", "reason", "network_error", "outcome"),
    [
        (410, "Unregistered", False, "device-removed"),
        (400, "BadDeviceToken", False, "device-removed"),
        (503, "", False, "retry"),
        (0, "", True, "retry"),
        (400, "PayloadTooLarge", False, "dropped"),
    ],
    ids=["gone", "bad-token", "server-error", "network-error", "rejected"],
)
async def test_apns_failures_remove_dead_tokens_or_retry_transient_errors(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    apns: FakeApns,
    status_code: int,
    reason: str,
    network_error: bool,
    outcome: str,
) -> None:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    await register_device(client, headers)
    await post_message(client, headers, chat.id)
    apns.status_code, apns.reason = status_code, reason
    apns.network_error = network_error

    assert await PushService().send_due() == {"sent": 0}

    assert len(apns.requests) == 1
    device = await db_session.scalar(select(PushDevice.id))
    rows = await deliveries(db_session)
    if outcome == "device-removed":
        assert device is None
        assert rows == []
        return
    assert device is not None
    [delivery] = rows
    assert delivery.attempts == 1
    if outcome == "retry":
        assert delivery.finished_at is None
        assert delivery.next_attempt_at > datetime.now(timezone.utc)
    else:
        assert delivery.finished_at is not None
    assert await PushService().send_due() == {}
    assert len(apns.requests) == 1


@pytest.mark.parametrize(
    ("model_id", "prompt", "permission_mode", "asked", "terminal"),
    [
        (
            "sonnet",
            f"{MARKER_PERMISSION} edit it",
            "default",
            ("permission_request", "Permission needed", {"option_id": "reject-once"}),
            ("complete", "Task completed"),
        ),
        (
            "grok:grok-4.5",
            f"{MARKER_ASK_USER_QUESTION} choose",
            "default",
            ("permission_request", "Question for you", {"option_id": "Red"}),
            ("complete", "Task completed"),
        ),
        (
            "sonnet",
            f"{MARKER_EXIT_PLAN_MODE} plan it",
            "plan",
            (
                "permission_request",
                "Plan ready for approval",
                {"option_id": "exit-plan-auto"},
            ),
            ("complete", "Task completed"),
        ),
        (
            "sonnet",
            f"{MARKER_ELICITATION} choose",
            "default",
            ("elicitation_request", "Question for you", None),
            ("complete", "Task completed"),
        ),
        (
            "sonnet",
            f"{MARKER_CRASH_MID_PROMPT} do work",
            "default",
            None,
            ("error", "Task failed"),
        ),
    ],
    ids=["permission", "ask-user-question", "exit-plan-mode", "elicitation", "failed"],
)
async def test_chat_envelopes_carry_the_pushed_notification(
    client: AsyncClient,
    db_session: AsyncSession,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    apns: FakeApns,
    model_id: str,
    prompt: str,
    permission_mode: str,
    asked: tuple[str, str, dict[str, str] | None] | None,
    terminal: tuple[str, str],
) -> None:
    headers, workspace = auth_workspace
    await register_device(client, headers)
    chat = await create_chat(client, headers, workspace, model_id=model_id)
    sent = await send_message(
        client,
        headers,
        chat_id=chat["id"],
        model_id=model_id,
        prompt=prompt,
        permission_mode=permission_mode,
    )
    message_id = sent.json()["message_id"]
    notices: dict[str, dict[str, str]] = {}
    if asked is not None:
        kind, title, answer = asked
        event = await wait_for_message_event(message_id, kind)
        payload = event["render_payload"]
        notices["request"] = payload["notification"]
        assert payload["notification"]["title"] == title
        if answer is None:
            answered = await client.post(
                f"/api/v1/chat/chats/{chat['id']}/elicitation/"
                f"{payload['request_id']}/respond",
                json={
                    "request_id": payload["request_id"],
                    "action": "decline",
                    "content": None,
                },
                headers=headers,
            )
        else:
            answered = await client.post(
                f"/api/v1/chat/chats/{chat['id']}/permissions/"
                f"{payload['request_id']}/respond",
                data=answer,
                headers=headers,
            )
        assert answered.status_code == 200, answered.text
    await wait_for_message(client, headers, chat_id=chat["id"], message_id=message_id)
    terminal_kind, terminal_title = terminal
    [terminal_event] = [
        event
        for event in await read_message_events(message_id)
        if event["event_type"] == terminal_kind
    ]
    notices["complete"] = terminal_event["render_payload"]["notification"]
    assert notices["complete"]["title"] == terminal_title

    pushed = {
        "complete" if delivery.collapse_id.endswith(":complete") else "request": {
            "title": delivery.title,
            "body": delivery.body,
        }
        for delivery in await deliveries(db_session)
    }
    assert pushed == notices
