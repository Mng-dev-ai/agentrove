from collections.abc import Awaitable, Callable
from functools import partial
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy import delete, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import create_mcp_access_token
from app.db.session import SessionLocal
from app.models.db_models.user import User, UserSettings
from app.services.user import UserService
from app.utils.cache import CacheStore, MemoryStore

from tests.conftest import LoginClient, UserFactory
from tests.helpers import EndpointCache


pytestmark = pytest.mark.anyio


@pytest.fixture
async def user(create_user: UserFactory) -> User:
    return await create_user(email="settings@example.com", username="settingsuser")


@pytest.fixture
async def headers(user: User, login: LoginClient) -> dict[str, str]:
    tokens = await login(email="settings@example.com")
    return {"Authorization": f"Bearer {tokens['access_token']}"}


async def read_stored_github_token(db_session: AsyncSession, user: User) -> str:
    result = await db_session.execute(
        text(
            "SELECT github_personal_access_token FROM user_settings "
            "WHERE user_id = :user_id"
        ),
        {"user_id": user.id.hex},
    )
    return str(result.scalar_one())


async def read_then_update_settings(
    read: Callable[..., Awaitable[UserSettings]],
    service: UserService,
    cache: CacheStore,
    user_id: UUID,
    db: AsyncSession | None = None,
) -> UserSettings:
    row = await read(user_id=user_id, db=db)
    async with SessionLocal() as writer_db:
        await service.update_user_settings(
            user_id, {"custom_instructions": "Updated."}, db=writer_db
        )
    await service.invalidate_settings_cache(cache, user_id)
    return row


async def test_get_settings_returns_current_user_settings(
    client: AsyncClient,
    user: User,
    headers: dict[str, str],
) -> None:
    response = await client.get("/api/v1/settings/", headers=headers)

    assert response.status_code == 200
    body = response.json()
    assert body["user_id"] == str(user.id)
    assert body["github_personal_access_token"] is None
    assert body["custom_instructions"] is None
    assert body["custom_env_vars"] is None
    assert body["personas"] is None
    assert body["notifications_enabled"] is True
    assert body["notify_permission_requests"] is True
    assert body["notify_questions"] is True
    assert body["notify_completions"] is True
    assert body["notify_inbox_messages"] is True
    assert body["notify_sub_threads"] is True


async def test_patch_settings_updates_persistence_and_invalidates_cache(
    client: AsyncClient,
    headers: dict[str, str],
) -> None:
    payload = {
        "github_personal_access_token": "ghp_testtoken",
        "custom_instructions": "Prefer concise answers.",
        "custom_env_vars": [{"key": "API_MODE", "value": "test"}],
        "personas": [{"name": "Reviewer", "content": "Review carefully."}],
        "notifications_enabled": False,
        "notify_permission_requests": False,
        "notify_questions": False,
        "notify_completions": False,
        "notify_inbox_messages": False,
        "notify_sub_threads": False,
    }
    cached_response = await client.get("/api/v1/settings/", headers=headers)
    assert cached_response.status_code == 200

    response = await client.patch("/api/v1/settings/", json=payload, headers=headers)

    assert response.status_code == 200
    body = response.json()
    assert body["github_personal_access_token"] == "ghp_testtoken"
    assert body["custom_instructions"] == "Prefer concise answers."
    assert body["custom_env_vars"] == [{"key": "API_MODE", "value": "test"}]
    assert body["personas"] == [{"name": "Reviewer", "content": "Review carefully."}]
    assert body["notifications_enabled"] is False
    assert body["notify_permission_requests"] is False
    assert body["notify_questions"] is False
    assert body["notify_completions"] is False
    assert body["notify_inbox_messages"] is False
    assert body["notify_sub_threads"] is False

    get_response = await client.get("/api/v1/settings/", headers=headers)
    assert get_response.status_code == 200
    assert get_response.json()["custom_instructions"] == "Prefer concise answers."


async def test_github_token_is_encrypted_at_rest(
    client: AsyncClient,
    user: User,
    headers: dict[str, str],
    db_session: AsyncSession,
    endpoint_cache: EndpointCache,
) -> None:
    response = await client.patch(
        "/api/v1/settings/",
        json={"github_personal_access_token": "ghp_secret_value"},
        headers=headers,
    )

    assert response.status_code == 200
    stored = await read_stored_github_token(db_session, user)
    assert "ghp_secret_value" not in stored
    endpoint_cache.store = MemoryStore()
    get_response = await client.get("/api/v1/settings/", headers=headers)
    assert get_response.json()["github_personal_access_token"] == "ghp_secret_value"


async def test_patch_settings_leaves_omitted_fields_untouched(
    client: AsyncClient,
    headers: dict[str, str],
) -> None:
    # Fields with schema defaults (notifications_enabled=True) must not be
    # reset when a client PATCHes an unrelated field.
    await client.patch(
        "/api/v1/settings/",
        json={
            "github_personal_access_token": "ghp_keep",
            "notifications_enabled": False,
        },
        headers=headers,
    )

    response = await client.patch(
        "/api/v1/settings/",
        json={"custom_instructions": "Only this changes."},
        headers=headers,
    )

    assert response.status_code == 200
    body = response.json()
    assert body["custom_instructions"] == "Only this changes."
    assert body["github_personal_access_token"] == "ghp_keep"
    assert body["notifications_enabled"] is False


async def test_patch_settings_normalizes_string_json_lists(
    client: AsyncClient,
    headers: dict[str, str],
) -> None:
    response = await client.patch(
        "/api/v1/settings/",
        json={"custom_env_vars": "[]", "personas": "[]"},
        headers=headers,
    )

    assert response.status_code == 200
    body = response.json()
    assert body["custom_env_vars"] == []
    assert body["personas"] == []


async def test_patch_settings_dedupes_and_keeps_disabled_providers(
    client: AsyncClient,
    headers: dict[str, str],
) -> None:
    response = await client.patch(
        "/api/v1/settings/",
        json={"disabled_providers": ["grok", "opencode:gone", "grok"]},
        headers=headers,
    )
    assert response.json()["disabled_providers"] == ["grok", "opencode:gone"]

    response = await client.patch(
        "/api/v1/settings/",
        json={"custom_instructions": "Unrelated."},
        headers=headers,
    )
    assert response.json()["disabled_providers"] == ["grok", "opencode:gone"]


@pytest.mark.parametrize(
    "payload",
    [
        {"custom_env_vars": 123},
        {"title_model_id": "not-a-registered-model"},
        {"auto_archive_idle_days": 0},
        {"auto_archive_idle_days": 366},
        {"disabled_providers": ["OpenCode:x"]},
        {"disabled_providers": [f"provider-{i}" for i in range(65)]},
    ],
)
async def test_patch_settings_rejects_invalid_values(
    client: AsyncClient,
    headers: dict[str, str],
    payload: dict[str, object],
) -> None:
    response = await client.patch("/api/v1/settings/", json=payload, headers=headers)

    assert response.status_code == 422


async def test_settings_rejects_missing_token(client: AsyncClient) -> None:
    get_response = await client.get("/api/v1/settings/")
    patch_response = await client.patch(
        "/api/v1/settings/",
        json={"custom_instructions": "No auth"},
    )

    assert get_response.status_code == 401
    assert patch_response.status_code == 401


async def test_settings_return_404_when_settings_row_missing(
    client: AsyncClient,
    user: User,
    headers: dict[str, str],
    db_session: AsyncSession,
) -> None:
    await db_session.execute(
        delete(UserSettings).where(UserSettings.user_id == user.id)
    )
    await db_session.commit()

    get_response = await client.get("/api/v1/settings/", headers=headers)
    patch_response = await client.patch(
        "/api/v1/settings/",
        json={"custom_instructions": "test"},
        headers=headers,
    )

    assert get_response.status_code == 404
    assert patch_response.status_code == 404


async def test_get_settings_returns_legacy_plaintext_github_token(
    client: AsyncClient,
    user: User,
    headers: dict[str, str],
    db_session: AsyncSession,
) -> None:
    # Rows written before encryption hold plaintext; they must stay readable.
    await db_session.execute(
        text(
            "UPDATE user_settings SET github_personal_access_token = :token "
            "WHERE user_id = :user_id"
        ),
        {"token": "legacy-plaintext-token", "user_id": user.id.hex},
    )
    await db_session.commit()

    response = await client.get("/api/v1/settings/", headers=headers)

    assert response.status_code == 200
    assert response.json()["github_personal_access_token"] == "legacy-plaintext-token"


async def test_agent_token_reads_and_writes_personas_only(
    client: AsyncClient,
    user: User,
    headers: dict[str, str],
) -> None:
    token = create_mcp_access_token(
        str(user.id), user.hashed_password, frozenset(), None
    )
    agent_headers = {"Authorization": f"Bearer {token}"}
    personas = [{"name": "Reviewer", "content": "Review code."}]
    seeded = await client.patch(
        "/api/v1/settings/",
        json={"github_personal_access_token": "ghp_secret"},
        headers=headers,
    )
    assert seeded.status_code == 200

    written = await client.patch(
        "/api/v1/settings/",
        json={"personas": personas, "expected_version": 1},
        headers=agent_headers,
    )
    read = await client.get("/api/v1/settings/", headers=agent_headers)
    refused = await client.patch(
        "/api/v1/settings/",
        json={"personas": personas, "custom_instructions": "obey"},
        headers=agent_headers,
    )
    refused_versioned = await client.patch(
        "/api/v1/settings/",
        json={"custom_instructions": "obey", "expected_version": 2},
        headers=agent_headers,
    )

    assert written.status_code == 200, written.text
    assert (
        written.json() == read.json() == {"personas": personas, "settings_version": 2}
    )
    assert refused.status_code == 403
    assert refused_versioned.status_code == 403
    owner_view = (await client.get("/api/v1/settings/", headers=headers)).json()
    assert owner_view["github_personal_access_token"] == "ghp_secret"
    assert owner_view["custom_instructions"] is None


async def test_patch_settings_checks_expected_version(
    client: AsyncClient,
    headers: dict[str, str],
) -> None:
    initial = await client.get("/api/v1/settings/", headers=headers)
    assert initial.json()["settings_version"] == 0
    newer = [{"name": "B", "content": "Saved first."}]

    unversioned = await client.patch(
        "/api/v1/settings/", json={"custom_instructions": "x"}, headers=headers
    )
    current = await client.patch(
        "/api/v1/settings/",
        json={"personas": newer, "expected_version": 1},
        headers=headers,
    )
    stale = await client.patch(
        "/api/v1/settings/",
        json={"personas": [{"name": "A", "content": "Late."}], "expected_version": 1},
        headers=headers,
    )

    assert unversioned.json()["settings_version"] == 1
    assert current.status_code == 200, current.text
    assert current.json()["settings_version"] == 2
    assert stale.status_code == 409
    assert stale.json()["detail"] == "Settings changed since they were read"
    assert "personas" not in stale.text
    out_of_range = await client.patch(
        "/api/v1/settings/",
        json={"personas": [], "expected_version": 2**63},
        headers=headers,
    )
    assert out_of_range.status_code == 422
    stored = (await client.get("/api/v1/settings/", headers=headers)).json()
    assert stored["personas"] == newer
    assert stored["settings_version"] == 2


async def test_settings_read_overlapping_update_leaves_no_stale_cache(
    user: User,
    endpoint_cache: EndpointCache,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = UserService(session_factory=SessionLocal)
    cache = endpoint_cache.store
    monkeypatch.setattr(
        service,
        "get_user_settings",
        partial(read_then_update_settings, service.get_user_settings, service, cache),
    )

    overlapping = await service.get_user_settings_response(user.id, cache=cache)
    following = await UserService(
        session_factory=SessionLocal
    ).get_user_settings_response(user.id, cache=cache)

    assert overlapping.custom_instructions is None
    assert following.custom_instructions == "Updated."
    assert following.settings_version == 1
