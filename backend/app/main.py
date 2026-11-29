import logging
import sys
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Response, status
from fastapi.staticfiles import StaticFiles
from starlette.routing import Route
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware
from sqlalchemy import text

from app.api.docs import custom_openapi
from app.api.endpoints import (
    ai_model,
    attachments,
    auth,
    automations,
    chat,
    channels,
    github,
    inbox,
    instance,
    memories,
    push,
    sandbox,
    workspace,
)
from app.api.endpoints import settings as settings_router
from app.api.endpoints import websocket
from app.core.config import get_settings
from app.core.middleware import McpAuthMiddleware, setup_middleware
from app.db.session import SessionLocal, engine
from app.services.agent import MCP_SERVER_PATH, AgentService
from app.services.channels.service import channel_service
from app.services.channels.engine import channel_engine
from app.services.maintenance import MaintenanceService
from app.services.session_registry import session_registry
from app.services.streaming.recovery import DeadStreamRecovery
from app.services.streaming.runtime import ChatStreamRuntime
from app.services.subthread_wake import subthread_wake
from app.services.terminal import terminal_session_registry
from app.utils.cache import cache_connection

# mcp-server/ ships beside app/ in the API image and desktop bundle as plain
# modules (server.py imports `client`), not as an installed package.
sys.path.append(str(MCP_SERVER_PATH.parent))
from server import HttpEndpoint  # noqa: E402

try:
    from prometheus_fastapi_instrumentator import Instrumentator

    _instrumentator_available = True
except ImportError:
    _instrumentator_available = False

logger = logging.getLogger(__name__)
settings = get_settings()
mcp_endpoint = HttpEndpoint(AgentService.loopback_api_url())


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    if settings.DESKTOP_MODE:
        print(f"[launch] lifespan_start {time.time_ns() // 1_000_000}", flush=True)
    await DeadStreamRecovery.reconcile_orphaned_messages(SessionLocal)
    await channel_service.recover()
    await subthread_wake.recover()
    maintenance_service = MaintenanceService()
    await maintenance_service.start()
    try:
        async with mcp_endpoint.run():
            if settings.DESKTOP_MODE:
                print(
                    f"[launch] lifespan_ready {time.time_ns() // 1_000_000}", flush=True
                )
            yield
    finally:
        await channel_engine.shutdown()
        await maintenance_service.stop()
        await subthread_wake.shutdown()
        await ChatStreamRuntime.stop_background_chats()
        await session_registry.terminate_all()
        # Host-provider shells keep running after exit unless PTYs/tmux die.
        await terminal_session_registry.terminate_all()
        await engine.dispose()


async def _check_database_ready() -> tuple[bool, str | None]:
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        return True, None
    except Exception as exc:
        logger.warning("Readiness database check failed: %s", exc)
        return False, str(exc)


async def _check_redis_ready() -> tuple[bool, str | None]:
    try:
        async with cache_connection() as cache:
            pong = await cache.ping()
        if pong:
            return True, None
        return False, "Redis ping returned false"
    except Exception as exc:
        logger.warning("Readiness Redis check failed: %s", exc)
        return False, str(exc)


def create_application() -> FastAPI:
    application = FastAPI(
        title=settings.PROJECT_NAME,
        version=settings.VERSION,
        docs_url=(
            None
            if settings.ENVIRONMENT == "production"
            else f"{settings.API_V1_STR}/docs"
        ),
        openapi_url=(
            None
            if settings.ENVIRONMENT == "production"
            else f"{settings.API_V1_STR}/openapi.json"
        ),
        lifespan=lifespan,
    )

    try:
        application.mount("/static", StaticFiles(directory="static"), name="static")
    except RuntimeError as e:
        logger.debug("Static files directory not found, skipping mount: %s", e)

    try:
        storage_path = Path(settings.STORAGE_PATH)
        storage_path.mkdir(exist_ok=True)
    except OSError as e:
        logger.warning(
            "Failed to create storage directory at %s: %s", settings.STORAGE_PATH, e
        )

    _mount_admin(application)

    setup_middleware(application)

    application.include_router(
        auth.router, prefix=f"{settings.API_V1_STR}/auth", tags=["Authentication"]
    )
    application.include_router(
        channels.router, prefix=f"{settings.API_V1_STR}/channels", tags=["Channels"]
    )
    application.include_router(
        chat.router, prefix=f"{settings.API_V1_STR}/chat", tags=["Chat"]
    )
    application.include_router(
        sandbox.router, prefix=f"{settings.API_V1_STR}/sandbox", tags=["Sandbox"]
    )
    application.include_router(
        websocket.router, prefix=f"{settings.API_V1_STR}/ws", tags=["WebSocket"]
    )
    application.include_router(
        settings_router.router,
        prefix=f"{settings.API_V1_STR}/settings",
        tags=["Settings"],
    )
    application.include_router(
        attachments.router,
        prefix=f"{settings.API_V1_STR}",
        tags=["Attachments"],
    )
    application.include_router(
        ai_model.router,
        prefix=f"{settings.API_V1_STR}/models",
        tags=["Models"],
    )
    application.include_router(
        workspace.router,
        prefix=f"{settings.API_V1_STR}/workspaces",
        tags=["Workspaces"],
    )
    application.include_router(
        github.router,
        prefix=f"{settings.API_V1_STR}/github",
        tags=["GitHub"],
    )
    application.include_router(
        automations.router,
        prefix=f"{settings.API_V1_STR}/automations",
        tags=["Automations"],
    )
    application.include_router(
        inbox.router,
        prefix=f"{settings.API_V1_STR}/inbox",
        tags=["Inbox"],
    )
    application.include_router(
        memories.router,
        prefix=f"{settings.API_V1_STR}/memories",
        tags=["Memories"],
    )
    application.include_router(
        push.router,
        prefix=f"{settings.API_V1_STR}/push",
        tags=["Push"],
    )
    application.include_router(
        instance.router,
        prefix=settings.API_V1_STR,
        tags=["Instance"],
    )
    application.router.routes.append(
        Route(f"{settings.API_V1_STR}/mcp", McpAuthMiddleware(mcp_endpoint))
    )
    application.openapi = partial(custom_openapi, application)

    application.add_api_route("/health", health_check, methods=["GET"])
    application.add_api_route(f"{settings.API_V1_STR}/readyz", readyz, methods=["GET"])

    return application


async def health_check() -> dict[str, str]:
    return {"status": "healthy"}


async def readyz(response: Response) -> dict[str, Any]:
    db_ok, db_error = await _check_database_ready()

    checks: dict[str, dict[str, str | bool]] = {
        "database": {"ok": db_ok},
    }
    if db_error:
        checks["database"]["error"] = db_error

    all_ok = db_ok

    if not settings.DESKTOP_MODE:
        redis_ok, redis_error = await _check_redis_ready()
        checks["redis"] = {"ok": redis_ok}
        if redis_error:
            checks["redis"]["error"] = redis_error
        all_ok = all_ok and redis_ok

    if all_ok:
        return {"status": "ready", "checks": checks}

    response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {"status": "not_ready", "checks": checks}


def _mount_admin(application: FastAPI) -> None:
    if settings.DESKTOP_MODE:
        return
    from app.admin.config import create_admin
    from app.admin.views import (
        ChatAdmin,
        MessageAdmin,
        MessageAttachmentAdmin,
        UserAdmin,
        UserSettingsAdmin,
    )

    admin = create_admin(application, engine, SessionLocal)
    admin.add_view(UserAdmin)
    admin.add_view(ChatAdmin)
    admin.add_view(MessageAdmin)
    admin.add_view(MessageAttachmentAdmin)
    admin.add_view(UserSettingsAdmin)


app = create_application()
if not settings.DESKTOP_MODE and _instrumentator_available:
    Instrumentator().instrument(app).expose(app)

if not settings.DISABLE_PROXY_HEADERS:
    app = ProxyHeadersMiddleware(app, trusted_hosts=settings.TRUSTED_PROXY_HOSTS)
