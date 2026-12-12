from typing import Any, Literal

from agentrove_mcp.core import _session, mcp
from client import AgentroveClient, AgentroveError, ChatBusyError


async def _require_delegate(
    client: AgentroveClient, current_chat_id: str | None, chat_id: str
) -> None:
    chat = await client.get_chat(chat_id)
    channel_id = chat.get("channel_id")
    parent_chat_id = (
        chat.get("parent_chat_id")
        if channel_id is None
        else (await client.get_channel(channel_id))["parent_chat_id"]
    )
    if current_chat_id is None or parent_chat_id != current_chat_id:
        raise AgentroveError(
            f"Chat {chat_id} is not a sub-thread of this chat or a member of a "
            "channel linked to it."
        )


@mcp.tool()
async def send_message(
    prompt: str,
    chat_id: str | None = None,
    parent_chat_id: str | None = None,
    title: str | None = None,
    workspace_id: str | None = None,
    model_id: str | None = None,
    thinking_mode: str | None = None,
    worktree: bool = False,
    base_branch: str | None = None,
    fast_mode: bool = False,
    persona: str | None = None,
    when_busy: Literal["queue", "steer"] | None = None,
) -> dict[str, Any]:
    """Send a prompt to AgentRove and start the agent turn.

    Omit chat_id to create a new chat first (auto-resolving the workspace and the first
    enabled model, Claude first, unless given, titled from `title` or the prompt) and
    send the prompt to it; pass chat_id to continue an existing chat. Set parent_chat_id
    (when creating) to make the new chat a sub-thread of that parent — it inherits the
    parent's workspace, and the parent must be a top-level chat (sub-threads can't nest).

    Per-turn options: thinking_mode sets reasoning effort (a tier the chosen model
    doesn't support fails the turn; pick one from list_models' thinking_modes);
    worktree=true runs the turn in an isolated git worktree (its own branch); fast_mode=true enables Codex's fast mode (ignored by
    non-Codex agents); persona selects a custom persona by name (defaults to the
    standard persona).
    base_branch: start the worktree from this branch instead of current HEAD; only used with worktree=true.

    Follow-up turns (chat_id given) inherit the chat's previous model_id, thinking_mode
    (unless the model lacks that tier) and persona when you omit them — pass a value
    only to change it for this turn.

    when_busy decides what happens if the chat already has a turn running (by default
    the call fails): "queue" adds the prompt to the chat's queue, which runs it as the
    next turn once the current one finishes; "steer" injects it into the running turn
    when the agent supports it and the per-turn options match that turn, otherwise it
    interrupts the running turn and starts this prompt next. A queued or steered prompt
    returns status "queued" or "steering" with queued_message_id instead of message_id.

    When the target is a sub-thread, AgentRove notifies this (parent) chat when the
    sub-thread's turn finishes (completed, failed or interrupted). If you are still
    mid-turn, the notice is injected into your running turn when your agent supports
    it; otherwise a new turn starts in this chat afterwards. So you don't need to
    poll, and can end your turn.

    AgentRove also notifies this chat, once per blocking request, when a sub-thread
    blocks mid-turn on a permission request or a question; read the request with
    get_pending_requests and answer it with respond_to_request.

    Returns immediately with chat_id and the streaming message_id. To read the reply
    yourself, poll get_messages and watch that message's stream_status flip from
    "in_progress" to "completed". The turn uses the model's full-execution permission
    mode (e.g. bypassPermissions for Claude, full-access for Codex), but the agent can
    still stop to ask a question or request a permission.
    """
    client, _ = _session()
    if chat_id is not None:
        # The backend inherits effort and persona; the model is needed here
        # to pick its permission mode.
        chat = await client.get_chat(chat_id)
        model_id = model_id or chat.get("last_model_id")
    model = await client.resolve_model(model_id)
    resolved_model = model["model_id"]
    permission_mode = model["unattended_permission_mode"]
    if chat_id is None:
        resolved_workspace = await client.resolve_workspace_id(workspace_id)
        chat_title = (title or prompt[:60]).strip() or "New chat"
        chat = await client.create_chat(
            chat_title,
            resolved_workspace,
            resolved_model,
            parent_chat_id=parent_chat_id,
        )
        chat_id = chat["id"]
    try:
        sent = await client.send_message(
            chat_id,
            prompt,
            resolved_model,
            permission_mode=permission_mode,
            thinking_mode=thinking_mode,
            worktree=worktree,
            base_branch=base_branch,
            fast_mode=fast_mode,
            persona=persona,
            report_to_parent=bool(chat.get("parent_chat_id")),
        )
    except ChatBusyError:
        if when_busy is None:
            raise
        queued = await client.queue_message(
            chat_id,
            prompt,
            resolved_model,
            permission_mode=permission_mode,
            send_now=when_busy == "steer",
            thinking_mode=thinking_mode,
            worktree=worktree,
            base_branch=base_branch,
            fast_mode=fast_mode,
            persona=persona,
            report_to_parent=bool(chat.get("parent_chat_id")),
        )
        steering = when_busy == "steer" and not queued["send_now_failed"]
        return {
            "chat_id": chat_id,
            "queued_message_id": queued["id"],
            "status": "steering" if steering else "queued",
        }
    return {
        "chat_id": chat_id,
        "message_id": sent["message_id"],
        "status": "in_progress",
    }


@mcp.tool()
async def render_ui(title: str, html: str) -> dict[str, Any]:
    """Render an interactive UI widget (calculator, form, chart, simulation, ...) in the chat.

    `html` is a self-contained HTML fragment with inline <style> and <script> only. It
    runs in an isolated sandbox: no network, CDNs, fetch, cookies, localStorage, or
    parent-document access; images and fonts must be data: or blob: URLs. The host
    styles plain button/input/select elements and provides the CSS variables
    --color-text-primary, --color-background-secondary, --color-border-tertiary,
    --font-sans and --border-radius-md. Keep calculations, filters and other local
    interactions inside the widget. On an explicit user action, call
    window.agentrove.sendMessage(text) to put text in the user's composer — it is not
    sent until the user presses Send, so never call it on load. Form submit handlers
    must call preventDefault(); form actions are blocked. Do not implement the MCP Apps
    handshake yourself; the host supplies it. The widget is rendered from this call's
    arguments once the call completes (it does not stream), so the result carries
    nothing to act on. Returns {"rendered": true, "title": title}.
    """
    return {"rendered": True, "title": title}


@mcp.tool()
async def stop_chat(chat_id: str) -> dict[str, Any]:
    """Stop the in-progress agent turn in a chat, e.g. a sub-thread started with send_message.

    Cancels the running turn and waits briefly for it to unwind, so a follow-up
    send_message to the same chat can start right away. The partial reply is kept with
    stream_status "interrupted" (see get_messages). Stopping an idle chat is a no-op. The
    chat this server runs inside (get_current_chat) can't be stopped — that would cancel
    the turn making this call. Returns {"stopped": true}.
    """
    client, current_chat_id = _session()
    if chat_id == current_chat_id:
        raise AgentroveError("Cannot stop the current chat from within its own turn.")
    await client.stop_chat(chat_id)
    return {"stopped": True}


@mcp.tool()
async def get_pending_requests(chat_id: str) -> dict[str, Any]:
    """List the permission requests and questions a delegated chat's running turn is blocked on.

    Returns {"permissions": [{request_id, tool_name, tool_input, options: [{option_id,
    name, kind}]}], "questions": [{request_id, message, requested_schema}]}. Both lists
    are empty when nothing is pending or the chat has no running turn. Answer each one
    with respond_to_request. chat_id must be a sub-thread of the current chat, or a
    member's chat_id of a channel created with parent_chat_id set to the current chat.
    """
    client, current_chat_id = _session()
    await _require_delegate(client, current_chat_id, chat_id)
    status = await client.get_chat_status(chat_id)
    return {
        "permissions": [
            {
                "request_id": p["request_id"],
                "tool_name": p["tool_name"],
                "tool_input": p["tool_input"],
                "options": [
                    {"option_id": o["option_id"], "name": o["name"], "kind": o["kind"]}
                    for o in p["options"]
                ],
            }
            for p in status["pending_permissions"]
        ],
        "questions": [
            {
                "request_id": q["request_id"],
                "message": q["message"],
                "requested_schema": q["requested_schema"],
            }
            for q in status["pending_elicitations"]
        ],
    }


@mcp.tool()
async def respond_to_request(
    chat_id: str,
    request_id: str,
    option_id: str | None = None,
    action: Literal["accept", "decline", "cancel"] | None = None,
    content: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Answer a permission request or question listed by get_pending_requests.

    Pass exactly one of option_id or action. A permission is answered with option_id,
    which must be one of the option_ids get_pending_requests listed for that request;
    an empty string denies it. A question is answered with action ("accept", "decline"
    or "cancel") and, when accepting, content: an object matching the question's
    requested_schema. The chat's turn resumes as soon as the request is answered.
    chat_id must be a sub-thread of the current chat, or a member's chat_id of a
    channel created with parent_chat_id set to the current chat.

    Returns {"answered": true}, or {"answered": false, "detail": ...} when the request
    was already answered or is no longer pending, or the chat was not found.
    """
    client, current_chat_id = _session()
    await _require_delegate(client, current_chat_id, chat_id)
    if option_id is not None and action is None:
        detail = await client.respond_to_permission(chat_id, request_id, option_id)
    elif action is not None and option_id is None:
        detail = await client.respond_to_elicitation(
            chat_id, request_id, action, content
        )
    else:
        raise AgentroveError(
            "Pass option_id to answer a permission request or action to answer a question."
        )
    if detail is None:
        return {"answered": True}
    return {"answered": False, "detail": detail}


@mcp.tool()
async def get_messages(
    chat_id: str,
    limit: int = 20,
    cursor: str | None = None,
) -> dict[str, Any]:
    """Read messages from an AgentRove chat; cursor pagination reaches the full history.

    Each call returns up to `limit` messages (1-100) with role, content_text and
    stream_status, ordered oldest-to-newest within the page. The first call (no cursor)
    returns the MOST RECENT messages; pass the returned next_cursor to fetch the
    preceding, older page. Repeat while has_more is true to read the entire chat —
    no part of the history is unreachable.

    Also returns context_usage — {tokens_used, context_window, percentage} for the
    chat's agent session (null until the first turn completes). A high percentage
    means follow-ups in this chat run with little headroom; prefer a fresh chat or
    sub-thread with a distilled handoff instead of continuing a nearly-full one.

    A channel member's chat is readable only when its channel was created with
    parent_chat_id set to the current chat; read other channels with
    get_channel_messages.
    """
    client, _ = _session()
    page = await client.get_messages(chat_id, limit=limit, cursor=cursor)
    context_usage = await client.get_context_usage(chat_id)
    # Backend is newest-first; reverse for chronological readability.
    messages = [
        {
            "id": m["id"],
            "role": m["role"],
            "content": m["content_text"],
            "stream_status": m.get("stream_status"),
            "created_at": m["created_at"],
        }
        for m in reversed(page["items"])
    ]
    return {
        "messages": messages,
        "next_cursor": page["next_cursor"],
        "has_more": page["has_more"],
        "context_usage": context_usage,
    }
