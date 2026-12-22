import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
import pytest_asyncio
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import AsyncSession

import tests.bootstrap
from app.api.endpoints import auth as auth_endpoint
from app.core.config import get_settings
from app.core.security import get_password_hash
from app.db.base_class import Base
from app.db.session import SessionLocal, engine
from app.main import create_application
from app.models.db_models.user import User, UserSettings
from app.models.db_models.workspace import Workspace
from app.services import chat_events as chat_events_module
from app.services import push as push_module
from app.services.browser import registry as browser_registry_module
from app.services.browser.process import ChromiumInstaller
from app.services.browser.registry import browser_registry
from app.services.email import email_service
from app.services.push import PushService
from app.services.sandbox_providers import SandboxProviderType
from app.services.sandbox_providers.docker_provider import LocalDockerProvider
from app.services.sandbox_providers.host_provider import LocalHostProvider
from app.services.sandbox_providers.registry import sandbox_provider_registry
from app.services.queue import QueueService
from app.services.session_registry import (
    TASK_CANCEL_TIMEOUT_SECONDS,
    session_registry,
)
from app.services.slash_commands import slash_command_store
from app.services.streaming.runtime import ChatStreamRuntime
from app.utils import cache as cache_module
from tests.fake_acp_agent import TITLE_PROMPT_PREFIX
from tests.helpers import (
    EndpointCache,
    PublishedEvents,
    create_authenticated_workspace,
)

TEST_DIR = tests.bootstrap.TEST_DIR
FAKE_BROWSER_SCRIPT = Path(__file__).resolve().parent / "fake_browser_worker.py"
FAKE_AGENT_SCRIPT = Path(__file__).resolve().parent / "fake_acp_agent.py"
BINARY_NAMES = [
    "antigravity",
    "claude-agent-acp",
    "codex-acp",
    "copilot",
    "grok",
    "opencode",
]


@dataclass
class EmailCapture:
    disposable: bool = False
    verification: list[dict[str, str | None]] = field(default_factory=list)
    password_reset: list[dict[str, str | None]] = field(default_factory=list)

    async def is_disposable_email(self, _email: str) -> bool:
        return self.disposable

    async def send_verification_email(
        self, email: str, verification_token: str, user_name: str | None = None
    ) -> bool:
        self.verification.append(
            {"email": email, "token": verification_token, "user_name": user_name}
        )
        return True

    async def send_password_reset_email(
        self, email: str, reset_token: str, user_name: str | None = None
    ) -> bool:
        self.password_reset.append(
            {"email": email, "token": reset_token, "user_name": user_name}
        )
        return True


class SettingsOverride:
    def __init__(self) -> None:
        self.settings = get_settings()
        self.original = {
            "REGISTRATION_OPEN": self.settings.REGISTRATION_OPEN,
            "REQUIRE_EMAIL_VERIFICATION": self.settings.REQUIRE_EMAIL_VERIFICATION,
            "BLOCK_DISPOSABLE_EMAILS": self.settings.BLOCK_DISPOSABLE_EMAILS,
        }

    def __call__(self, **values: bool) -> None:
        for key, value in values.items():
            setattr(self.settings, key, value)

    def restore(self) -> None:
        for key, value in self.original.items():
            setattr(self.settings, key, value)


class UserFactory:
    def __init__(self, db_session: AsyncSession) -> None:
        self.db_session = db_session

    async def __call__(
        self,
        *,
        email: str = "user@example.com",
        username: str = "testuser",
        password: str = "password123",
        is_active: bool = True,
        is_verified: bool = True,
    ) -> User:
        user = User(
            email=email,
            username=username,
            hashed_password=get_password_hash(password),
            is_active=is_active,
            is_verified=is_verified,
            is_superuser=False,
        )
        self.db_session.add(user)
        await self.db_session.flush()
        self.db_session.add(
            UserSettings(
                user_id=user.id,
                github_personal_access_token=None,
            )
        )
        await self.db_session.commit()
        await self.db_session.refresh(user)
        return user


class LoginClient:
    def __init__(self, client: httpx.AsyncClient) -> None:
        self.client = client

    async def __call__(
        self,
        *,
        email: str = "user@example.com",
        password: str = "password123",
    ) -> dict[str, str]:
        response = await self.client.post(
            "/api/v1/auth/jwt/login",
            data={"username": email, "password": password},
        )
        assert response.status_code == 200
        return response.json()


@dataclass
class FakeBrowserWorker:
    log_path: Path
    gate_path: Path
    written: list[tuple[str, str, bytes]] = field(default_factory=list)

    async def write_tmp_file(self, sandbox_id: str, name: str, content: bytes) -> None:
        self.written.append((sandbox_id, name, content))

    def entries(self) -> list[dict[str, Any]]:
        if not self.log_path.exists():
            return []
        return [json.loads(line) for line in self.log_path.read_text().splitlines()]

    def ops(self, op: str) -> list[dict[str, Any]]:
        return [entry for entry in self.entries() if entry.get("op") == op]

    def release(self) -> None:
        self.gate_path.touch()


class FakeApns:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.status_code = 200
        self.reason = ""
        self.network_error = False

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.network_error:
            raise httpx.ConnectError("unreachable", request=request)
        if self.status_code == 200:
            return httpx.Response(200)
        return httpx.Response(self.status_code, json={"reason": self.reason})

    def client(self, **_kwargs: Any) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handle))


@pytest.fixture(scope="session")
def anyio_backend() -> str:
    return "asyncio"


async def create_schema() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


@pytest.fixture(scope="session", autouse=True)
def schema() -> None:
    asyncio.run(create_schema())


@pytest_asyncio.fixture(autouse=True)
async def database(schema: None) -> None:
    async with engine.begin() as conn:
        for table in reversed(Base.metadata.sorted_tables):
            await conn.execute(table.delete())


def clear_runtime_state() -> None:
    ChatStreamRuntime._background_task_chat_ids.clear()
    ChatStreamRuntime._starting_chat_ids.clear()
    ChatStreamRuntime._completed_turn_chat_ids.clear()
    ChatStreamRuntime._active_runtimes.clear()
    QueueService._locks.clear()
    session_registry._sessions.clear()
    session_registry._mcp_sessions.clear()
    session_registry._pending_cancels.clear()


@pytest.fixture(autouse=True)
async def close_sandbox_providers(anyio_backend: str) -> AsyncIterator[None]:
    # Providers are bound to this test's event loop and may be a monkeypatched
    # fake, so none may be served to the next test.
    yield
    await sandbox_provider_registry.close_all()


@pytest.fixture(autouse=True)
async def terminate_agent_sessions(anyio_backend: str) -> AsyncIterator[None]:
    # Agent processes are bound to this test's event loop; don't leak them.
    clear_runtime_state()
    yield
    await session_registry.terminate_all()
    # terminate_all stops waiting at its deadline; let cancelled turns finish
    # their recovery writes on this test's loop.
    running = [t for t in ChatStreamRuntime._background_task_chat_ids if not t.done()]
    if running:
        await asyncio.wait(running, timeout=TASK_CANCEL_TIMEOUT_SECONDS)
    await slash_command_store.reset()
    clear_runtime_state()


@pytest.fixture(autouse=True)
def endpoint_cache(monkeypatch: pytest.MonkeyPatch) -> EndpointCache:
    cache = EndpointCache()
    monkeypatch.setattr(cache_module, "_open_cache_store", cache.connect)
    return cache


@pytest.fixture
def published(monkeypatch: pytest.MonkeyPatch) -> PublishedEvents:
    recorder = PublishedEvents()
    monkeypatch.setattr(chat_events_module, "cache_connection", recorder.connection)
    return recorder


@pytest.fixture
def app() -> Iterator[FastAPI]:
    auth_endpoint.limiter.enabled = False
    TEST_DIR.joinpath("storage").mkdir(exist_ok=True)
    application = create_application()
    yield application
    application.dependency_overrides.clear()


@pytest_asyncio.fixture
async def client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    transport = httpx.ASGITransport(app=app, client=("testclient", 50000))
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as test_client:
        yield test_client


@pytest_asyncio.fixture
async def db_session() -> AsyncIterator[AsyncSession]:
    async with SessionLocal() as session:
        yield session


@pytest.fixture
def email_capture(monkeypatch: pytest.MonkeyPatch) -> EmailCapture:
    capture = EmailCapture()
    monkeypatch.setattr(
        email_service, "is_disposable_email", capture.is_disposable_email
    )
    monkeypatch.setattr(
        email_service, "send_verification_email", capture.send_verification_email
    )
    monkeypatch.setattr(
        email_service, "send_password_reset_email", capture.send_password_reset_email
    )
    return capture


@pytest.fixture
def settings_override() -> Iterator[SettingsOverride]:
    override = SettingsOverride()
    yield override
    override.restore()


@pytest_asyncio.fixture
async def create_user(db_session: AsyncSession) -> UserFactory:
    return UserFactory(db_session)


@pytest_asyncio.fixture
async def login(client: httpx.AsyncClient) -> LoginClient:
    return LoginClient(client)


@pytest.fixture
def apns(monkeypatch: pytest.MonkeyPatch) -> FakeApns:
    key = ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    monkeypatch.setattr(push_module.settings, "APNS_KEY", key.decode())
    monkeypatch.setattr(push_module.settings, "APNS_KEY_ID", "KEYID")
    monkeypatch.setattr(push_module.settings, "APNS_TEAM_ID", "TEAMID")
    monkeypatch.setattr(PushService, "_provider_token", None)
    fake = FakeApns()
    monkeypatch.setattr(
        push_module,
        "httpx",
        SimpleNamespace(AsyncClient=fake.client, HTTPError=httpx.HTTPError),
    )
    return fake


def spawn_fake_browser(provider: SandboxProviderType) -> list[str]:
    return [sys.executable, str(FAKE_BROWSER_SCRIPT)]


@pytest.fixture
async def fake_browser(
    anyio_backend: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> AsyncIterator[FakeBrowserWorker]:
    fake = FakeBrowserWorker(tmp_path / "browser.jsonl", tmp_path / "browser.gate")
    monkeypatch.setenv("FAKE_BROWSER_LOG", str(fake.log_path))
    monkeypatch.setenv("FAKE_BROWSER_GATE", str(fake.gate_path))
    monkeypatch.setattr(browser_registry_module, "spawn_command", spawn_fake_browser)
    monkeypatch.setattr(LocalDockerProvider, "write_tmp_file", fake.write_tmp_file)
    # Docker workspaces' fake worker runs on the host too.
    monkeypatch.setattr(
        LocalDockerProvider, "spawn_process", LocalHostProvider.spawn_process
    )
    # terminate_all closes the installer for good, as at backend shutdown.
    monkeypatch.setattr(browser_registry, "_installer", ChromiumInstaller())
    yield fake
    await browser_registry.terminate_all()


@pytest.fixture(scope="session")
def acp_bin_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    # PATH wrappers so LocalHostProvider.spawn_process resolves to the fake agent.
    bin_dir = tmp_path_factory.mktemp("acp-fake-bin")
    launcher = (
        f"#!{sys.executable}\n"
        "import runpy\n"
        f"runpy.run_path({str(FAKE_AGENT_SCRIPT)!r}, run_name='__main__')\n"
    )
    for name in BINARY_NAMES:
        target = bin_dir / name
        target.write_text(launcher)
        target.chmod(0o755)
    return bin_dir


class FakeAgentHandle:
    def __init__(self, log_path: Path) -> None:
        self.log_path = log_path

    def events(self) -> list[dict[str, Any]]:
        if not self.log_path.exists():
            return []
        return [
            json.loads(line)
            for line in self.log_path.read_text().splitlines()
            if line.strip()
        ]

    def events_of(self, event: str) -> list[dict[str, Any]]:
        return [e for e in self.events() if e.get("event") == event]

    def main_turn_prompts(self) -> list[dict[str, Any]]:
        # Filter background title-gen prompts out of the fake agent log.
        return [
            e
            for e in self.events_of("prompt")
            if not e["text"].startswith(TITLE_PROMPT_PREFIX)
        ]


@pytest.fixture
def pin_ambient_settings() -> Iterator[None]:
    # Pin web-mode baseline — shell/.env may export real desktop settings.
    settings = get_settings()
    original = settings.DESKTOP_MODE
    settings.DESKTOP_MODE = False
    try:
        yield
    finally:
        settings.DESKTOP_MODE = original


@pytest.fixture
def fake_agent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    acp_bin_dir: Path,
    pin_ambient_settings: None,
) -> FakeAgentHandle:
    log_path = tmp_path / "fake-acp.jsonl"
    monkeypatch.setenv("FAKE_ACP_LOG", str(log_path))
    monkeypatch.setenv("FAKE_ACP_SCENARIO", "normal")
    monkeypatch.setenv(
        "PATH", str(acp_bin_dir) + os.pathsep + os.environ.get("PATH", "")
    )
    return FakeAgentHandle(log_path=log_path)


@pytest_asyncio.fixture
async def auth_workspace(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
) -> tuple[dict[str, str], Workspace]:
    headers, _user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    # Spawn cwd must exist (agent + best-effort git checkpoint probe).
    Path(workspace.workspace_path).mkdir(parents=True, exist_ok=True)
    return headers, workspace
