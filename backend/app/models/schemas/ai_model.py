from pydantic import BaseModel

from app.models.types import AgentKind, PermissionMode


class AIModelResponse(BaseModel):
    model_id: str
    name: str
    agent_kind: AgentKind
    context_window: int | None = None
    # Available to saved selections, but hidden from ordinary model choices.
    legacy: bool = False
    # Effort tiers low→high; empty means no dial (thinking_mode ignored).
    thinking_modes: list[str] = []
    # thinking_mode "default" is accepted: it sends no effort, so the provider's
    # own default applies. Says nothing when thinking_modes is empty.
    accepts_default_thinking_mode: bool = False
    # The agent CLI implements ACP session/fork, so its chats can be forked.
    supports_fork: bool = False
    supports_persona: bool = False
    supports_fast_mode: bool = False
    supports_usage_updates: bool = False
    # Mode the MCP server gives the chats, members and automations it creates.
    unattended_permission_mode: PermissionMode
    # False when the user turned off this model's agent kind or OpenCode provider.
    enabled: bool = True
    # The agent kind, or "opencode:<provider>" for OpenCode models.
    provider: str
    provider_label: str | None = None
