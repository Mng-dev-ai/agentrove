import tomllib
from collections.abc import Callable
from pathlib import Path

import pytest
from httpx import AsyncClient

from app.catalog import MODELS, OPENCODE_PROVIDER_LABELS
from app.models.types import AgentKind
from app.services.acp.adapters import (
    AGENT_ADAPTERS,
    PERSONAS_SUPPORTED_AGENTS,
    THINKING_MODE_ORDER,
    UNATTENDED_PERMISSION_MODE,
)

from tests.conftest import LoginClient, UserFactory


pytestmark = pytest.mark.anyio


@pytest.fixture
async def auth_headers(
    create_user: UserFactory,
    login: LoginClient,
) -> dict[str, str]:
    await create_user(email="models-user@example.com", username="modelsuser")
    tokens = await login(email="models-user@example.com")
    return {"Authorization": f"Bearer {tokens['access_token']}"}


async def test_list_models_exposes_registry_with_ordered_thinking_modes(
    client: AsyncClient,
    auth_headers: dict[str, str],
) -> None:
    response = await client.get("/api/v1/models/", headers=auth_headers)

    assert response.status_code == 200
    by_id = {item["model_id"]: item for item in response.json()}
    assert by_id.keys() == MODELS.keys()
    for model_id, item in by_id.items():
        info = MODELS[model_id]
        assert item["agent_kind"] == info.agent_kind.value
        assert item["legacy"] is info.legacy
        # The picker renders effort tiers in list order, so they must come
        # back low-to-high regardless of how the registry declares them.
        assert set(item["thinking_modes"]) == set(info.effort_levels)
        assert item["thinking_modes"] == sorted(
            item["thinking_modes"], key=THINKING_MODE_ORDER.index
        )


async def test_list_models_exposes_agent_capabilities(
    client: AsyncClient,
    auth_headers: dict[str, str],
) -> None:
    response = await client.get("/api/v1/models/", headers=auth_headers)

    assert response.status_code == 200
    body = response.json()
    assert {item["model_id"] for item in body} == MODELS.keys()
    for item in body:
        kind = MODELS[item["model_id"]].agent_kind
        adapter = AGENT_ADAPTERS[kind]
        assert item["supports_persona"] is (kind in PERSONAS_SUPPORTED_AGENTS)
        assert item["supports_fast_mode"] is (adapter.fast_mode_config_id is not None)
        assert item["supports_usage_updates"] is adapter.supports_usage_updates
        assert item["unattended_permission_mode"] == UNATTENDED_PERMISSION_MODE[kind]
        assert item["accepts_default_thinking_mode"] is adapter.accepts_thinking_mode(
            item["model_id"], "default"
        )
    by_id = {item["model_id"]: item for item in body}
    assert by_id["opencode:opencode/gpt-5-nano"]["accepts_default_thinking_mode"]
    assert not by_id["sonnet"]["accepts_default_thinking_mode"]


async def test_list_models_filters_by_agent_kind(
    client: AsyncClient,
    auth_headers: dict[str, str],
) -> None:
    response = await client.get(
        f"/api/v1/models/?agent_kind={AgentKind.CODEX.value}",
        headers=auth_headers,
    )

    assert response.status_code == 200
    body = response.json()
    assert body
    assert {item["model_id"] for item in body} == {
        model_id
        for model_id, info in MODELS.items()
        if info.agent_kind == AgentKind.CODEX
    }


async def test_list_models_rejects_invalid_agent_kind(
    client: AsyncClient,
    auth_headers: dict[str, str],
) -> None:
    response = await client.get(
        "/api/v1/models/?agent_kind=invalid",
        headers=auth_headers,
    )

    assert response.status_code == 400
    assert response.json()["detail"] == "Invalid agent_kind: invalid"


@pytest.mark.parametrize(
    ("disabled", "is_disabled"),
    [
        (
            ["copilot", "opencode:openrouter"],
            lambda mid: (
                MODELS[mid].agent_kind == AgentKind.COPILOT
                or mid.startswith("opencode:openrouter/")
            ),
        ),
        (["opencode:opencode"], lambda mid: mid.startswith("opencode:opencode/")),
        (["opencode"], lambda mid: MODELS[mid].agent_kind == AgentKind.OPENCODE),
    ],
)
async def test_list_models_flags_disabled_providers(
    client: AsyncClient,
    auth_headers: dict[str, str],
    disabled: list[str],
    is_disabled: Callable[[str], bool],
) -> None:
    await client.patch(
        "/api/v1/settings/",
        json={"disabled_providers": disabled},
        headers=auth_headers,
    )

    response = await client.get("/api/v1/models/", headers=auth_headers)

    body = response.json()
    assert [item["model_id"] for item in body] == list(MODELS)
    for item in body:
        assert item["enabled"] is not is_disabled(item["model_id"])


def test_opencode_provider_labels_follow_the_overrides() -> None:
    overrides_path = (
        Path(__file__).resolve().parents[2] / "scripts/opencode_catalog_overrides.toml"
    )
    overrides = tomllib.loads(overrides_path.read_text())

    assert list(OPENCODE_PROVIDER_LABELS.items()) == [
        (f"opencode:{provider}", label)
        for provider, label in overrides["providers"].items()
    ]
