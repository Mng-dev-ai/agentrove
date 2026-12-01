import asyncio
import json
import time
from typing import Any
from uuid import UUID

import httpx
import pytest
from sqlalchemy import select

from app.constants import (
    REDIS_KEY_USER_CHATS_LIVE,
    REDIS_KEY_USER_STREAMS_LIVE,
)
from app.db.session import SessionLocal
from app.models.db_models.chat import Chat
from app.models.db_models.workspace import Workspace
from app.services.channels import engine as channel_engine_module
from app.services.acp import client as acp_client_module
from tests.conftest import FakeAgentHandle
from tests.fake_acp_agent import (
    ELICITATION_REQUESTED_SCHEMA,
    MARKER_ELICITATION,
)
from tests.helpers import (
    EndpointCache,
    advertised_names,
    wait_for_channel_activity,
    wait_for_published_envelope,
)

pytestmark = pytest.mark.anyio


@pytest.mark.parametrize(
    "resolution,expected_response",
    [
        ("answer", {"action": "accept", "content": {"question_0": "Red"}}),
        ("stop", {"action": "cancel"}),
    ],
)
async def test_channel_member_question_waits_for_the_owner(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    resolution: str,
    expected_response: dict[str, Any],
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 0.1)
    headers, workspace = auth_workspace
    channel = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [{"model_id": "sonnet", "display_name": "alice"}],
        },
        headers=headers,
    )
    assert channel.status_code == 201, channel.text
    channel_id = channel.json()["id"]
    [member] = channel.json()["members"]
    posted = await client.post(
        f"/api/v1/channels/{channel_id}/messages",
        data={"content": f"{MARKER_ELICITATION} choose"},
        headers=headers,
    )
    assert posted.status_code == 201, posted.text

    activity = await wait_for_channel_activity(
        client, headers, channel_id, lambda activity: activity["elicitations"]
    )
    [pending] = activity["elicitations"]
    request_id = pending["request"]["request_id"]
    assert pending == {
        "member_id": member["id"],
        "chat_id": member["chat_id"],
        "request": {
            "request_id": request_id,
            "message": "Choose a color",
            "tool_call_id": "tool-elicitation",
            "requested_schema": ELICITATION_REQUESTED_SCHEMA,
        },
    }
    assert activity["waiting_member_ids"] == [member["id"]]
    snapshot = await client.get(f"/api/v1/channels/{channel_id}", headers=headers)
    assert snapshot.json()["activity"]["elicitations"] == [pending]
    assert fake_agent.events_of("elicitation_response") == []

    respond_path = f"/api/v1/chat/chats/{member['chat_id']}/elicitation"
    unknown = await client.post(
        f"{respond_path}/elicit-99/respond",
        json={"request_id": "elicit-99", "action": "decline", "content": None},
        headers=headers,
    )
    assert unknown.status_code == 404
    if resolution == "answer":
        response = await client.post(
            f"{respond_path}/{request_id}/respond",
            json={
                "request_id": request_id,
                "action": "accept",
                "content": {"question_0": "Red"},
            },
            headers=headers,
        )
        assert response.status_code == 200, response.text
    else:
        stopped = await client.post(
            f"/api/v1/channels/{channel_id}/stop", headers=headers
        )
        assert stopped.status_code == 204, stopped.text

    activity = await wait_for_channel_activity(
        client, headers, channel_id, lambda activity: not activity["member_ids"]
    )
    assert activity["elicitations"] == []
    assert activity["waiting_member_ids"] == []
    assert [
        event["response"] for event in fake_agent.events_of("elicitation_response")
    ] == [expected_response]
    await client.delete(f"/api/v1/channels/{channel_id}", headers=headers)


async def test_unanswered_channel_member_question_is_declined_on_timeout(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 0.1)
    monkeypatch.setattr(acp_client_module, "CHANNEL_ELICITATION_TIMEOUT_SECONDS", 0)
    headers, workspace = auth_workspace
    channel = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [{"model_id": "sonnet", "display_name": "alice"}],
        },
        headers=headers,
    )
    assert channel.status_code == 201, channel.text
    channel_id = channel.json()["id"]
    posted = await client.post(
        f"/api/v1/channels/{channel_id}/messages",
        data={"content": f"{MARKER_ELICITATION} choose"},
        headers=headers,
    )
    assert posted.status_code == 201, posted.text

    deadline = time.monotonic() + 10
    while not fake_agent.events_of("elicitation_response"):
        assert time.monotonic() < deadline
        await asyncio.sleep(0.05)
    assert fake_agent.events_of("elicitation_response")[0]["response"] == {
        "action": "decline"
    }
    activity = await wait_for_channel_activity(
        client, headers, channel_id, lambda activity: not activity["member_ids"]
    )
    assert activity["elicitations"] == []
    assert activity["waiting_member_ids"] == []
    await client.delete(f"/api/v1/channels/{channel_id}", headers=headers)


async def test_channel_member_turn_is_published_on_the_users_live_feed(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 0.1)
    headers, workspace = auth_workspace
    channel = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [{"model_id": "sonnet", "display_name": "alice"}],
        },
        headers=headers,
    )
    assert channel.status_code == 201, channel.text
    channel_id = channel.json()["id"]
    [member] = channel.json()["members"]
    pubsub = endpoint_cache.store.pubsub()
    live_key = REDIS_KEY_USER_STREAMS_LIVE.format(user_id=workspace.user_id)
    await pubsub.subscribe(live_key)
    posted = await client.post(
        f"/api/v1/channels/{channel_id}/messages",
        data={"content": "look into it"},
        headers=headers,
    )
    assert posted.status_code == 201, posted.text

    envelopes: list[dict[str, Any]] = []
    deadline = time.monotonic() + 10
    while not envelopes or envelopes[-1]["kind"] not in (
        "complete",
        "cancelled",
        "error",
    ):
        assert time.monotonic() < deadline, envelopes
        published = await pubsub.get_message(timeout=0.25)
        if published is None:
            continue
        envelope = json.loads(published["data"])
        if envelope.get("chatId") == member["chat_id"]:
            envelopes.append(envelope)
    await pubsub.unsubscribe(live_key)
    await wait_for_channel_activity(
        client, headers, channel_id, lambda activity: not activity["member_ids"]
    )

    async with SessionLocal() as db:
        last_event_seq = await db.scalar(
            select(Chat.last_event_seq).where(Chat.id == UUID(member["chat_id"]))
        )
    seqs = [envelope["seq"] for envelope in envelopes]
    assert envelopes[0]["kind"] == "stream_started"
    assert seqs == list(range(seqs[0], last_event_seq + 1))
    assert {"assistant_thinking", "tool_started", "assistant_text"} <= {
        envelope["kind"] for envelope in envelopes
    }
    await client.delete(f"/api/v1/channels/{channel_id}", headers=headers)


async def test_channel_member_turn_stores_commands_and_notifies_the_owner(
    client: httpx.AsyncClient,
    auth_workspace: tuple[dict[str, str], Workspace],
    fake_agent: FakeAgentHandle,
    monkeypatch: pytest.MonkeyPatch,
    endpoint_cache: EndpointCache,
) -> None:
    monkeypatch.setattr(channel_engine_module, "DEBOUNCE_SECONDS", 0.1)
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "commands_before_new_session")
    headers, workspace = auth_workspace
    channel = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [{"model_id": "sonnet", "display_name": "alice"}],
        },
        headers=headers,
    )
    assert channel.status_code == 201, channel.text
    channel_id = channel.json()["id"]
    live = REDIS_KEY_USER_CHATS_LIVE.format(user_id=workspace.user_id)
    pubsub = endpoint_cache.store.pubsub()
    await pubsub.subscribe(live)

    posted = await client.post(
        f"/api/v1/channels/{channel_id}/messages",
        data={"content": "hello"},
        headers=headers,
    )

    assert posted.status_code == 201, posted.text
    event = await wait_for_published_envelope(pubsub, "slash_commands_updated")
    await pubsub.unsubscribe(live)
    assert event["workspace_id"] == str(workspace.id)
    assert await advertised_names(client, headers, workspace.id) == [
        "/review",
        "/compact",
    ]
    await wait_for_channel_activity(
        client, headers, channel_id, lambda activity: not activity["member_ids"]
    )
    await client.delete(f"/api/v1/channels/{channel_id}", headers=headers)
