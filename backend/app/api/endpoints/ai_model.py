from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.catalog import MODELS, OPENCODE_PROVIDER_LABELS, provider_key
from app.core.deps import get_user_service
from app.core.security import get_current_user
from app.models.db_models.user import User
from app.models.schemas.ai_model import AIModelResponse
from app.models.types import AgentKind
from app.services.acp.adapters import (
    AGENT_ADAPTERS,
    PERSONAS_SUPPORTED_AGENTS,
    THINKING_MODE_ORDER,
    UNATTENDED_PERMISSION_MODE,
)
from app.services.exceptions import UserException
from app.services.user import UserService
from app.utils.cache import cache_connection

router = APIRouter()


@router.get("/", response_model=list[AIModelResponse])
async def list_models(
    current_user: User = Depends(get_current_user),
    agent_kind: str | None = Query(None, max_length=32),
    user_service: UserService = Depends(get_user_service),
) -> list[AIModelResponse]:
    kind: AgentKind | None = None
    if agent_kind:
        try:
            kind = AgentKind(agent_kind)
        except ValueError:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid agent_kind: {agent_kind}",
            )

    try:
        async with cache_connection() as cache:
            settings = await user_service.get_user_settings_response(
                current_user.id, cache=cache
            )
        disabled = set(settings.disabled_providers)
    except UserException:
        disabled = set()

    return [
        AIModelResponse(
            model_id=mid,
            name=info.display_name,
            agent_kind=info.agent_kind,
            context_window=info.context_window,
            legacy=info.legacy,
            thinking_modes=sorted(
                AGENT_ADAPTERS[info.agent_kind].valid_thinking_modes(mid),
                key=THINKING_MODE_ORDER.index,
            ),
            accepts_default_thinking_mode=(
                AGENT_ADAPTERS[info.agent_kind].accepts_thinking_mode(mid, "default")
            ),
            supports_fork=AGENT_ADAPTERS[info.agent_kind].supports_fork,
            supports_persona=info.agent_kind in PERSONAS_SUPPORTED_AGENTS,
            supports_fast_mode=(
                AGENT_ADAPTERS[info.agent_kind].fast_mode_config_id is not None
            ),
            supports_usage_updates=(
                AGENT_ADAPTERS[info.agent_kind].supports_usage_updates
            ),
            unattended_permission_mode=UNATTENDED_PERMISSION_MODE[info.agent_kind],
            enabled=info.agent_kind.value not in disabled
            and provider_key(mid, info) not in disabled,
            provider=provider_key(mid, info),
            provider_label=OPENCODE_PROVIDER_LABELS.get(provider_key(mid, info)),
        )
        for mid, info in MODELS.items()
        if kind is None or info.agent_kind == kind
    ]
