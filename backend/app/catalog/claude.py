from app.catalog.model_info import ModelInfo
from app.models.types import AgentKind

MODELS: dict[str, ModelInfo] = {
    "sonnet": ModelInfo(
        "Sonnet",
        AgentKind.CLAUDE,
        1_000_000,
        effort_levels=("low", "medium", "high", "max"),
    ),
    "claude-sonnet-5-6": ModelInfo(
        "Sonnet 5.6",
        AgentKind.CLAUDE,
        1_000_000,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "claude-sonnet-5-5": ModelInfo(
        "Sonnet 5.5",
        AgentKind.CLAUDE,
        1_000_000,
        legacy=True,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "haiku": ModelInfo("Haiku", AgentKind.CLAUDE, 200_000),
    "claude-haiku-5-5": ModelInfo(
        "Haiku 5.5",
        AgentKind.CLAUDE,
        1_000_000,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "claude-fable-5-2": ModelInfo(
        "Fable 5.2",
        AgentKind.CLAUDE,
        1_000_000,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "claude-fable-5-1": ModelInfo(
        "Fable 5.1",
        AgentKind.CLAUDE,
        1_000_000,
        legacy=True,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "claude-fable-5": ModelInfo(
        "Fable 5",
        AgentKind.CLAUDE,
        1_000_000,
        legacy=True,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "claude-opus-5-6": ModelInfo(
        "Opus 5.6",
        AgentKind.CLAUDE,
        1_000_000,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "claude-opus-5-5": ModelInfo(
        "Opus 5.5",
        AgentKind.CLAUDE,
        1_000_000,
        legacy=True,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
    "claude-opus-5": ModelInfo(
        "Opus 5",
        AgentKind.CLAUDE,
        1_000_000,
        legacy=True,
        effort_levels=("low", "medium", "high", "xhigh", "max"),
    ),
}
