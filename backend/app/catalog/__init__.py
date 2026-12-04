from app.catalog import antigravity, claude, codex, copilot, grok, opencode
from app.catalog.model_info import ModelInfo
from app.models.types import AgentKind


def merge_models(*catalogs: dict[str, ModelInfo]) -> dict[str, ModelInfo]:
    models: dict[str, ModelInfo] = {}
    for catalog in catalogs:
        duplicates = models.keys() & catalog.keys()
        if duplicates:
            raise ValueError(f"Duplicate model ids: {sorted(duplicates)}")
        models.update(catalog)
    return models


MODELS: dict[str, ModelInfo] = merge_models(
    claude.MODELS,
    codex.MODELS,
    copilot.MODELS,
    grok.MODELS,
    antigravity.MODELS,
    opencode.MODELS,
)


def provider_key(model_id: str, info: ModelInfo) -> str:
    if info.agent_kind == AgentKind.OPENCODE:
        return model_id.split("/", 1)[0]
    return str(info.agent_kind.value)


# The generator appends " (<provider label>)" to every OpenCode display name.
OPENCODE_PROVIDER_LABELS: dict[str, str] = {
    provider_key(mid, info): info.display_name.rsplit(" (", 1)[1].removesuffix(")")
    for mid, info in opencode.MODELS.items()
}
