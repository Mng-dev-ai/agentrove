from app.catalog import antigravity, claude, codex, copilot, cursor, grok, opencode
from app.catalog.model_info import ModelInfo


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
    cursor.MODELS,
    grok.MODELS,
    antigravity.MODELS,
    opencode.MODELS,
)
