from typing import Any, Literal

from agentrove_mcp.core import _session, mcp


@mcp.tool()
async def list_workspaces() -> dict[str, Any]:
    """List the available AgentRove workspaces.

    Returns each workspace's id and name. Pass a workspace id as `workspace_id` to
    send_message to create a new chat in that workspace; otherwise the most recently
    active workspace is used.
    """
    client, _ = _session()
    workspaces = await client.list_workspaces()
    return {"workspaces": [{"id": w["id"], "name": w["name"]} for w in workspaces]}


@mcp.tool()
async def list_models(
    agent_kind: Literal["antigravity", "claude", "codex", "copilot", "grok", "opencode"]
    | None = None,
) -> dict[str, Any]:
    """List available AI models, optionally filtered by agent_kind.

    Each entry has model_id, name, agent_kind and thinking_modes — the reasoning-effort
    tiers the model accepts for send_message's thinking_mode, ordered lowest to highest
    (empty when the model has no reasoning dial). An explicit tier the model doesn't
    support fails the turn, so pick thinking_mode from these.
    Pass a model_id as `model_id` to send_message to use it; otherwise the first enabled
    model, Claude first, is used. An instance can expose many models, so filter by
    agent_kind to narrow the list.
    """
    client, _ = _session()
    models = await client.list_models(agent_kind)
    return {
        "models": [
            {
                "model_id": m["model_id"],
                "name": m["name"],
                "agent_kind": m["agent_kind"],
                "thinking_modes": m.get("thinking_modes", []),
            }
            for m in models
        ]
    }
