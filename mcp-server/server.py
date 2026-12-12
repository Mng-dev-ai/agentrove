from agentrove_mcp import (  # noqa: F401
    workspaces,
    current_chat,
    browser,
    notifications,
    memories,
    chats,
    personas,
    delegation,
    channels,
    automations,
)
from agentrove_mcp.core import HttpEndpoint as HttpEndpoint
from agentrove_mcp.core import mcp

if __name__ == "__main__":
    mcp.run()
