from typing import Annotated, Any

from pydantic import Field

from agentrove_mcp.channels import ChannelMember, _resolve_members
from agentrove_mcp.core import _session, mcp
from client import AgentroveError


def _automation_summary(a: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": a["id"],
        "name": a["name"],
        "prompt": a["prompt"],
        "cron_expression": a["cron_expression"],
        "timezone": a["timezone"],
        "enabled": a["enabled"],
        "model_id": a["model_id"],
        "workspace_id": a["workspace_id"],
        "channel_members": a.get("channel_members"),
        "chat_id": a.get("chat_id"),
        "channel_id": a.get("channel_id"),
        "target_title": a.get("target_title"),
        "thinking_mode": a["thinking_mode"],
        "worktree": a["worktree"],
        "persona": a["selected_persona_name"],
        "next_run_at": a["next_run_at"],
        "last_run_at": a["last_run_at"],
    }


@mcp.tool()
async def list_automations() -> dict[str, Any]:
    """List your scheduled automations.

    Each automation runs its prompt on a cron schedule, starting a new unattended chat
    every time it fires — or, when channel_members is set, a new channel with those
    members, or, when chat_id or channel_id is set, posting into that existing chat or
    channel (target_title is its current name, null when it is gone). A one-time
    automation has cron_expression null and runs once at next_run_at. Returns id,
    name, cron_expression, timezone, enabled, model_id, workspace_id, channel_members,
    chat_id, channel_id, target_title and the next_run_at / last_run_at timestamps.
    Use an id with update_automation, delete_automation or run_automation.
    """
    client, _ = _session()
    automations = await client.list_automations()
    return {"automations": [_automation_summary(a) for a in automations]}


@mcp.tool()
async def create_automation(
    name: str,
    prompt: str,
    cron_expression: str | None = None,
    run_at: str | None = None,
    timezone: str = "UTC",
    workspace_id: str | None = None,
    model_id: str | None = None,
    thinking_mode: str | None = None,
    worktree: bool = False,
    persona: str | None = None,
    enabled: bool = True,
    channel_members: Annotated[list[ChannelMember], Field(min_length=1)] | None = None,
    chat_id: str | None = None,
    channel_id: str | None = None,
) -> dict[str, Any]:
    """Create a scheduled automation that runs a prompt on a cron schedule or once.

    Each time the schedule fires, AgentRove starts a new unattended chat and sends the
    prompt using the model's full-execution permission mode (e.g. bypassPermissions for
    Claude, full-access for Codex). Pass exactly one of cron_expression and run_at.
    cron_expression is a standard 5-field cron string evaluated in `timezone` (an IANA
    name like "America/New_York"). run_at is an ISO 8601 time that must be in the
    future: with an offset it is that instant, without one it is wall-clock time in
    `timezone`. A one-time automation runs once and is then deleted; if its run fails
    to start it stays, paused. Omit model_id to use the first enabled model, Claude
    first, and workspace_id to use the most recently active workspace. Per-run
    options (thinking_mode, worktree, persona) match send_message. Set
    enabled=false to create it paused.

    Pass channel_members (as in create_channel) to start a new channel instead of a
    chat: each run creates a channel named after the automation with those members in
    the workspace and posts the prompt into it as you, so the members start working.
    worktree applies to the channel; model_id, thinking_mode and persona are not used.

    Pass chat_id or channel_id instead to post each run's prompt into that existing
    chat or channel, headed "[Automation: <name>]". An existing chat runs it with the
    chat's own model, permission mode, thinking mode and persona in its current
    working directory; channel members reply with their own settings. workspace_id
    defaults to the target's workspace, and model_id, thinking_mode, worktree and
    persona are not used. Pass at most one of chat_id, channel_id and
    channel_members.

    Returns the created automation, including its id and next_run_at.
    """
    if (cron_expression is None) == (run_at is None):
        raise AgentroveError("Pass exactly one of cron_expression and run_at.")
    if sum(map(bool, (chat_id, channel_id, channel_members))) > 1:
        raise AgentroveError(
            "Pass at most one of chat_id, channel_id and channel_members."
        )
    client, _ = _session()
    if chat_id and (workspace_id is None or model_id is None):
        chat = await client.get_chat(chat_id)
        workspace_id = workspace_id or chat["workspace_id"]
        # The snapshot model is never run; without one the backend explains why.
        model_id = model_id or chat["last_model_id"]
    elif channel_id and workspace_id is None:
        channel = await client.get_channel(channel_id)
        workspace_id = channel["workspace_id"]
    model = await client.resolve_model(model_id)
    resolved_workspace = await client.resolve_workspace_id(workspace_id)
    body: dict[str, Any] = {
        "name": name,
        "prompt": prompt,
        "timezone": timezone,
        "workspace_id": resolved_workspace,
        "model_id": model["model_id"],
        "permission_mode": model["unattended_permission_mode"],
        "worktree": worktree,
        "enabled": enabled,
    }
    if cron_expression is not None:
        body["cron_expression"] = cron_expression
    if run_at is not None:
        body["run_at"] = run_at
    if thinking_mode:
        body["thinking_mode"] = thinking_mode
    if persona:
        body["selected_persona_name"] = persona
    if channel_members:
        body["channel_members"] = await _resolve_members(client, channel_members)
    if chat_id:
        body["chat_id"] = chat_id
    if channel_id:
        body["channel_id"] = channel_id
    automation = await client.create_automation(body)
    return {"automation": _automation_summary(automation)}


@mcp.tool()
async def update_automation(
    automation_id: str,
    name: str | None = None,
    prompt: str | None = None,
    cron_expression: str | None = None,
    run_at: str | None = None,
    timezone: str | None = None,
    workspace_id: str | None = None,
    model_id: str | None = None,
    thinking_mode: str | None = None,
    worktree: bool | None = None,
    persona: str | None = None,
    enabled: bool | None = None,
    channel_members: list[ChannelMember] | None = None,
    chat_id: str | None = None,
    channel_id: str | None = None,
) -> dict[str, Any]:
    """Update an existing automation; only the arguments you pass are changed.

    Pass model_id to switch models (its permission mode is updated to match), enabled to
    pause/resume, or cron_expression/timezone to reschedule (next_run_at is recomputed).
    Pass run_at (as in create_automation) to make it a one-time automation at that
    time, or cron_expression to make a one-time automation recurring; not both. A
    paused one-time automation whose time has passed needs a new run_at to resume.
    Pass channel_members to start a new channel with those members per run (see
    create_automation) or to replace its members, or an empty list to go back to
    starting a new chat per run (it then needs a valid model_id). Pass chat_id or
    channel_id to post each run into that existing chat or channel instead (see
    create_automation), or "" to clear it and go back to starting a new chat per run.
    Setting any of these targets replaces the current one.
    Returns the updated automation.
    """
    if cron_expression is not None and run_at is not None:
        raise AgentroveError("Pass only one of cron_expression and run_at.")
    if sum(map(bool, (chat_id, channel_id, channel_members))) > 1:
        raise AgentroveError(
            "Pass at most one of chat_id, channel_id and channel_members."
        )
    client, _ = _session()
    body: dict[str, Any] = {}
    if name is not None:
        body["name"] = name
    if prompt is not None:
        body["prompt"] = prompt
    if cron_expression is not None:
        body["cron_expression"] = cron_expression
    if run_at is not None:
        body["run_at"] = run_at
    if timezone is not None:
        body["timezone"] = timezone
    if workspace_id is not None:
        body["workspace_id"] = workspace_id
    if model_id is not None:
        model = await client.resolve_model(model_id)
        body["model_id"] = model["model_id"]
        body["permission_mode"] = model["unattended_permission_mode"]
    if thinking_mode is not None:
        body["thinking_mode"] = thinking_mode
    if worktree is not None:
        body["worktree"] = worktree
    if persona is not None:
        body["selected_persona_name"] = persona
    if enabled is not None:
        body["enabled"] = enabled
    if channel_members is not None:
        body["channel_members"] = (
            await _resolve_members(client, channel_members) if channel_members else None
        )
    if chat_id is not None:
        body["chat_id"] = chat_id or None
    if channel_id is not None:
        body["channel_id"] = channel_id or None
    # One target at a time: setting one clears the other two.
    if channel_members:
        body.update(chat_id=None, channel_id=None)
    if chat_id:
        body.update(channel_id=None, channel_members=None)
    if channel_id:
        body.update(chat_id=None, channel_members=None)
    automation = await client.update_automation(automation_id, body)
    return {"automation": _automation_summary(automation)}


@mcp.tool()
async def delete_automation(automation_id: str) -> dict[str, Any]:
    """Delete a scheduled automation permanently. Returns {"deleted": true}."""
    client, _ = _session()
    await client.delete_automation(automation_id)
    return {"deleted": True}


@mcp.tool()
async def run_automation(automation_id: str) -> dict[str, Any]:
    """Trigger an automation immediately, without waiting for its schedule.

    Starts a new unattended chat with the automation's prompt right now; the regular
    cron schedule (next_run_at) is unaffected. Running a one-time automation consumes
    it: it is deleted once the run is delivered, and a paused one cannot be run.
    Returns the chat_id of the new chat — poll get_messages on it to read the reply.
    For a new-channel target (channel_members) it creates the channel and posts the
    prompt instead, and returns the new channel_id — read the members' replies with
    get_channel_messages.

    For an existing chat or channel target it returns that chat_id or channel_id. An
    existing chat runs the prompt with its own model and settings; channel members
    reply with their own settings. status is "started" when the turn began now,
    "queued" when the prompt waits behind the current turn or round or behind items
    already queued there, and "already_pending" when this automation's previous
    prompt is still waiting in that queue (nothing new was added).
    """
    client, _ = _session()
    result = await client.run_automation(automation_id)
    status = result.get("status", "started")
    if result.get("channel_id"):
        return {"channel_id": result["channel_id"], "status": status}
    return {"chat_id": result["chat_id"], "status": status}
