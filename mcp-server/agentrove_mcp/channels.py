from typing import Annotated, Any

from pydantic import BaseModel, Field, StringConstraints, field_validator

from agentrove_mcp.core import _session, mcp
from client import AgentroveClient, AgentroveError

BROADCAST_MENTIONS = {"all", "everyone"}


class ChannelMember(BaseModel):
    model_id: str
    display_name: (
        Annotated[
            str,
            StringConstraints(
                strip_whitespace=True, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$"
            ),
        ]
        | None
    ) = None
    persona: str | None = None
    thinking_mode: str | None = None

    @field_validator("display_name")
    @classmethod
    def unreserved_display_name(cls, value: str | None) -> str | None:
        if value is not None and value.lower() in BROADCAST_MENTIONS:
            raise ValueError(
                f"Display name '{value}' is reserved for @{value} mentions"
            )
        return value


def _channel_summary(channel: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": channel["id"],
        "name": channel["name"],
        "workspace_id": channel["workspace_id"],
        "worktree": channel["worktree"],
        "branch": channel["branch"],
        "parent_chat_id": channel["parent_chat_id"],
        "instructions": channel["instructions"],
        "created_at": channel["created_at"],
        "updated_at": channel["updated_at"],
        "members": [
            {
                "id": member["id"],
                "chat_id": member["chat_id"],
                "display_name": member["display_name"],
                "model_id": member["model_id"],
                "persona": member["persona"],
                "thinking_mode": member["thinking_mode"],
            }
            for member in channel["members"]
        ],
    }


async def _resolve_members(
    client: AgentroveClient, members: list[ChannelMember]
) -> list[dict[str, Any]]:
    resolved_members = []
    for member in members:
        model = await client.resolve_model(member.model_id)
        resolved_members.append(
            {
                **member.model_dump(exclude_none=True),
                "model_id": model["model_id"],
                "permission_mode": model["unattended_permission_mode"],
            }
        )
    return resolved_members


@mcp.tool()
async def list_channels(workspace_id: str | None = None) -> dict[str, Any]:
    """List multi-agent channels, optionally filtered by workspace_id.

    Returns channel settings and members, including each member's chat_id. Use a
    channel's id with post_channel_message to continue its discussion and with
    get_channel_messages to read replies. Omit workspace_id to list channels across
    all workspaces.
    """
    client, _ = _session()
    channels = await client.list_channels(workspace_id)
    return {"channels": [_channel_summary(channel) for channel in channels]}


@mcp.tool()
async def create_channel(
    name: str,
    members: Annotated[list[ChannelMember], Field(min_length=1)],
    workspace_id: str | None = None,
    worktree: bool = False,
    branch: str | None = None,
    parent_chat_id: str | None = None,
    instructions: str | None = None,
) -> dict[str, Any]:
    """Create a multi-agent channel for a discussion or debate.

    Supply at least one member, each with a model_id from list_models and optional
    display_name, persona (a name from list_personas), and thinking_mode (as in
    send_message). Display names must match [A-Za-z0-9][A-Za-z0-9._-]{0,31} and
    cannot be "all" or "everyone", which mention every member.
    Members run unattended with their model's full-execution permission mode.
    Omit workspace_id to use the most recently active workspace. Set worktree=true
    for an isolated git worktree. branch selects the checkout or worktree base branch.

    Set parent_chat_id to this chat's id (get_current_chat) to link the channel to it:
    the channel then lives in the parent's workspace (workspace_id is ignored), is
    deleted with the parent, and AgentRove notifies this chat about the rounds you
    start with post_channel_message, so you can end your turn instead of polling. The
    parent must be a top-level chat, not a sub-thread or a channel member.

    By default members are told to post one short, chat-style message per round.
    instructions replaces that reply-style guidance in each member's introduction, e.g.
    to ask for long structured replies such as review findings; members still reply
    `PASS` when they have nothing to add.

    Returns the channel summary, including its id and each member's chat_id. Creating
    the channel does not start the discussion: call post_channel_message with its id.
    Members reply asynchronously; read the discussion with get_channel_messages.
    """
    client, _ = _session()
    if parent_chat_id is None:
        resolved_workspace = await client.resolve_workspace_id(workspace_id)
    else:
        resolved_workspace = (await client.get_chat(parent_chat_id))["workspace_id"]
    body: dict[str, Any] = {
        "name": name,
        "members": await _resolve_members(client, members),
        "workspace_id": resolved_workspace,
        "worktree": worktree,
        "branch": branch,
        "parent_chat_id": parent_chat_id,
        "instructions": instructions,
    }
    channel = await client.create_channel(body)
    return {"channel": _channel_summary(channel)}


@mcp.tool()
async def post_channel_message(channel_id: str, content: str) -> dict[str, Any]:
    """Post a message as the user to a channel, triggering its members' replies.

    Members reply asynchronously; use get_channel_messages with the channel_id to
    read the discussion and members' replies.

    When the channel was created with parent_chat_id set to the current chat,
    AgentRove notifies this chat once every member is idle again (replied, passed with
    nothing to add, or gave up), and earlier when a member gives up or blocks on a
    permission request or a question. If you are still mid-turn the notice is injected
    into your running turn when your agent supports it; otherwise a new turn starts in
    this chat afterwards. So you don't need to poll, and can end your turn. Answer a
    blocked member with get_pending_requests and respond_to_request, using the
    member's chat_id.

    Returns the posted message_id, channel_id, seq and status, not the members' replies.
    """
    client, current_chat_id = _session()
    channel = await client.get_channel(channel_id)
    message = await client.post_channel_message(
        channel_id,
        content,
        report_to_parent=current_chat_id is not None
        and channel["parent_chat_id"] == current_chat_id,
    )
    return {
        "message_id": message["id"],
        "channel_id": message["channel_id"],
        "seq": message["seq"],
        "status": message["status"],
    }


@mcp.tool()
async def get_channel_messages(channel_id: str, after_seq: int = 0) -> dict[str, Any]:
    """Read a channel's conversation oldest-first, ordered by seq.

    Pass the highest seq seen as after_seq to get only newer messages. Each message
    includes its author's display name (or "user"), member_id, content and status.
    Status is "streaming" while a member is replying and content is partial, then
    "completed" when done; "cancelled" and "deleted" also occur.

    Also returns members: each member's id, chat_id, display_name and state — "running",
    "blocked" (waiting on a permission request or question; see get_pending_requests;
    detail names what it waits on), "retrying" (failed, will try again; detail has the
    error), "gave_up" (stopped retrying; detail has the reason), "unavailable" (its
    model is unknown; detail says which) or "idle". outcome says whether the member
    "replied" or "passed" (had nothing to add) in the round started by the latest user
    message; it is null when the member was not addressed, has not finished a turn
    yet, or the backend restarted since.

    Use this to follow a debate in one call instead of reading each member's chat.
    """
    client, _ = _session()
    channel = await client.get_channel(channel_id)
    messages = await client.get_channel_messages(channel_id, after_seq)
    authors = {
        member["id"]: member["display_name"]
        for member in channel["members"] + channel.get("former_members", [])
    }
    return {
        "messages": [
            {
                "id": message["id"],
                "seq": message["seq"],
                "author": (
                    "user"
                    if message["member_id"] is None
                    else authors[message["member_id"]]
                ),
                "member_id": message["member_id"],
                "content": message["content"],
                "status": message["status"],
                "created_at": message["created_at"],
            }
            for message in messages
        ],
        "members": [
            {
                "id": member["id"],
                "chat_id": member["chat_id"],
                "display_name": member["display_name"],
                **channel["member_states"][member["id"]],
            }
            for member in channel["members"]
        ],
    }


@mcp.tool()
async def stop_channel(channel_id: str) -> dict[str, Any]:
    """Stop a channel's members' in-progress replies and drop queued, undelivered messages.

    Partial replies stay with status "cancelled" in get_channel_messages. Members won't
    answer the queued messages. The channel stays open; post_channel_message resumes
    the discussion. Stopping an idle channel is a no-op. A chat cannot stop a channel
    it belongs to from within its own turn, since that would cancel the calling turn.
    Returns {"stopped": true}.
    """
    client, chat_id = _session()
    channel = await client.get_channel(channel_id)
    if any(member["chat_id"] == chat_id for member in channel["members"]):
        raise AgentroveError(
            "Cannot stop a channel this chat is a member of from within its own turn."
        )
    await client.stop_channel(channel_id)
    return {"stopped": True}
