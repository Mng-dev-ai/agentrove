from typing import Any

from agentrove_mcp.core import _session, mcp


@mcp.tool()
async def list_personas() -> dict[str, Any]:
    """List custom personas available for send_message's `persona` argument.

    Returns each persona's name and system prompt content. Pass a name as `persona` to
    send_message; if none are defined or `persona` is omitted, the standard "Default"
    persona is used.
    """
    client, _ = _session()
    personas = await client.list_personas()
    return {
        "personas": [{"name": p["name"], "content": p["content"]} for p in personas]
    }


@mcp.tool()
async def get_persona(name: str) -> dict[str, Any]:
    """Get a persona's name and system prompt content.

    `name` must match an existing persona (see list_personas). Returns name and content
    so you can inspect or copy a persona before updating it or using it with send_message.
    """
    client, _ = _session()
    persona = await client.get_persona(name)
    return {"persona": {"name": persona["name"], "content": persona["content"]}}


@mcp.tool()
async def create_persona(name: str, content: str) -> dict[str, Any]:
    """Create a custom persona usable as send_message's `persona` argument.

    `name` is the unique label you'll pass as `persona` (it must not match an existing
    persona); `content` is the system prompt that shapes the agent's behavior for turns
    using this persona. Returns the created persona's name.
    """
    client, _ = _session()
    persona = await client.create_persona(name, content)
    return {"persona": {"name": persona["name"]}}


@mcp.tool()
async def update_persona(name: str, content: str) -> dict[str, Any]:
    """Replace an existing persona's system prompt.

    `name` must match an existing persona (see list_personas); `content` fully replaces
    its current system prompt. Chats already streaming keep the prompt they started with;
    new turns pick up the updated one. Returns the updated persona's name.
    """
    client, _ = _session()
    persona = await client.update_persona(name, content)
    return {"persona": {"name": persona["name"]}}


@mcp.tool()
async def delete_persona(name: str) -> dict[str, Any]:
    """Delete a custom persona permanently.

    `name` must match an existing persona (see list_personas). Chats that used it keep
    their history, but new turns can no longer select it. Returns {"deleted": true}.
    """
    client, _ = _session()
    await client.delete_persona(name)
    return {"deleted": True}
