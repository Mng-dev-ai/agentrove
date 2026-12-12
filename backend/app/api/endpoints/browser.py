from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, status

from app.core.deps import get_chat_service
from app.core.security import get_current_user
from app.models.db_models.user import User
from app.models.schemas.browser import BROWSER_CONTROL_ACTIONS, BrowserActionRequest
from app.services.browser.control import BrowserError
from app.services.browser.registry import browser_registry
from app.services.chat import ChatService
from app.services.chat_events import ChatEventPublisher
from app.services.exceptions import ChatException
from app.services.sandbox_providers import SandboxProviderType

router = APIRouter()


@router.post("/browser")
async def browser_action(
    request: BrowserActionRequest = Body(),
    current_user: User = Depends(get_current_user),
    chat_service: ChatService = Depends(get_chat_service),
) -> dict[str, Any]:
    if current_user.agent_chat_id is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Browser tools need an Agentrove chat session.",
        )
    try:
        chat = await chat_service.get_chat(
            current_user.agent_chat_id, current_user, include_channel=True
        )
    except ChatException:
        chat = None
    # get_chat eager-loads the workspace but doesn't check that it is live.
    if (
        chat is None
        or chat.workspace is None
        or chat.workspace.deleted_at is not None
        or chat.workspace.user_id != current_user.id
    ):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Chat not found or access denied",
        )
    if request.action in BROWSER_CONTROL_ACTIONS:
        await ChatEventPublisher.publish_pane_requested(
            current_user.id, chat.id, chat.channel_id
        )
    try:
        sandbox = browser_registry.sandbox(
            chat.sandbox_id,
            SandboxProviderType(chat.sandbox_provider),
            chat.workspace.workspace_path,
        )
        result = await sandbox.agent_action(chat.title, str(chat.id), request)
    except BrowserError as error:
        return {"error": error.body()}
    return {"result": result}
