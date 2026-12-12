import asyncio
import base64
import os
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from httpx import AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.models.db_models.chat import Chat
from app.models.db_models.user import User
from app.models.db_models.workspace import Workspace
from app.services.exceptions import SandboxException
from app.services.sandbox_providers.docker_provider import (
    DOCKER_READ_OUTSIDE_SCRIPT,
    DOCKER_SANDBOX_CONTAINER_PREFIX,
    DockerConfig,
    LocalDockerProvider,
)
from app.services.sandbox_providers.host_provider import os as host_os
from tests.conftest import LoginClient, UserFactory
from tests.helpers import create_authenticated_workspace, create_chat_row
from tests.test_sandbox import FakeDocker, FakeDockerContainer, install_fake_docker

pytestmark = pytest.mark.anyio

CAP = 8
DOCKER_SANDBOX_ID = "outside-box"
MODEL_ID = "opencode:google-vertex/claude-sonnet-4-6@default"


@dataclass
class StreamMessage:
    stream: int
    data: bytes


class ScriptedExec:
    def __init__(
        self, chunks: list[bytes], exit_code: int | None, stream: int = 1
    ) -> None:
        self.chunks = chunks
        self.exit_code = exit_code
        self.stream = stream
        self.reads = 0
        self.closed = False

    def start(self) -> "ScriptedExec":
        return self

    async def read_out(self) -> StreamMessage | None:
        if self.reads == len(self.chunks):
            return None
        self.reads += 1
        return StreamMessage(self.stream, self.chunks[self.reads - 1])

    async def close(self) -> None:
        self.closed = True

    async def inspect(self) -> dict[str, Any]:
        return {} if self.exit_code is None else {"ExitCode": self.exit_code}


class ScriptedContainer(FakeDockerContainer):
    def __init__(self, exec_obj: ScriptedExec) -> None:
        super().__init__({}, None, {})
        self.exec_obj = exec_obj

    async def exec(self, cmd: list[str], user: str = "user") -> ScriptedExec:
        self.execs.append(cmd)
        return self.exec_obj


async def host_chat(
    db_session: AsyncSession, create_user: UserFactory, login: LoginClient
) -> tuple[dict[str, str], User, Workspace, Chat]:
    headers, user, workspace = await create_authenticated_workspace(
        db_session, create_user, login
    )
    chat = await create_chat_row(db_session, user, workspace)
    return headers, user, workspace, chat


async def get_outside_file(
    client: AsyncClient, headers: dict[str, str], chat_id: object, path: str
) -> Response:
    return await client.get(
        f"/api/v1/chat/chats/{chat_id}/outside-file",
        params={"path": path},
        headers=headers,
    )


async def docker_chat(
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    exec_obj: ScriptedExec,
) -> tuple[dict[str, str], Chat, ScriptedContainer]:
    headers, user, workspace, chat = await host_chat(db_session, create_user, login)
    workspace.sandbox_provider = "docker"
    workspace.sandbox_id = DOCKER_SANDBOX_ID
    await db_session.commit()
    docker = FakeDocker()
    container = ScriptedContainer(exec_obj)
    docker.containers.by_name[
        f"{DOCKER_SANDBOX_CONTAINER_PREFIX}{DOCKER_SANDBOX_ID}"
    ] = container
    install_fake_docker(monkeypatch, docker)
    return headers, chat, container


def scripted_docker_provider(
    monkeypatch: pytest.MonkeyPatch, exec_obj: ScriptedExec
) -> LocalDockerProvider:
    docker = FakeDocker()
    docker.containers.by_name[
        f"{DOCKER_SANDBOX_CONTAINER_PREFIX}{DOCKER_SANDBOX_ID}"
    ] = ScriptedContainer(exec_obj)
    install_fake_docker(monkeypatch, docker)
    return LocalDockerProvider(DockerConfig())


def run_docker_script(path: str, cap: int) -> int:
    return subprocess.run(
        [sys.executable, "-I", "-c", DOCKER_READ_OUTSIDE_SCRIPT, path, str(cap)],
        capture_output=True,
        timeout=5,
    ).returncode


async def test_host_chat_reads_text_and_binary_outside_the_workspace(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    tmp_path: Path,
) -> None:
    headers, _, workspace, chat = await host_chat(db_session, create_user, login)
    notes = tmp_path / "notes.md"
    notes.write_text("# Notes\n")
    image = tmp_path / "pixel.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n\x00\xff")
    assert not str(notes).startswith(workspace.workspace_path)

    text = await get_outside_file(client, headers, chat.id, str(notes))
    binary = await get_outside_file(client, headers, chat.id, str(image))

    assert text.status_code == 200, text.text
    assert text.json() == {
        "path": str(notes),
        "content": "# Notes\n",
        "type": "file",
        "is_binary": False,
    }
    assert binary.status_code == 200, binary.text
    assert binary.json()["is_binary"] is True
    assert base64.b64decode(binary.json()["content"]) == image.read_bytes()


async def test_host_fifo_is_refused_without_waiting_for_a_writer(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    tmp_path: Path,
) -> None:
    headers, _, _, chat = await host_chat(db_session, create_user, login)
    fifo = tmp_path / "pipe.md"
    os.mkfifo(fifo)

    response = await asyncio.wait_for(
        get_outside_file(client, headers, chat.id, str(fifo)), 2
    )

    assert response.status_code == 422, response.text


@pytest.mark.parametrize("path", ["directory", "/dev/zero"])
async def test_host_directory_and_device_are_not_regular_files(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    tmp_path: Path,
    path: str,
) -> None:
    headers, _, _, chat = await host_chat(db_session, create_user, login)
    target = path if path.startswith("/") else str(tmp_path)

    response = await get_outside_file(client, headers, chat.id, target)

    assert response.status_code == 422, response.text


async def test_host_read_is_capped_at_max_upload_size(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, _, _, chat = await host_chat(db_session, create_user, login)
    monkeypatch.setattr(get_settings(), "MAX_UPLOAD_SIZE", CAP)
    at_cap = tmp_path / "at-cap.txt"
    at_cap.write_bytes(b"a" * CAP)
    over_cap = tmp_path / "over-cap.txt"
    over_cap.write_bytes(b"a" * (CAP + 1))

    assert (await get_outside_file(client, headers, chat.id, str(at_cap))).json()[
        "content"
    ] == "a" * CAP
    over = await get_outside_file(client, headers, chat.id, str(over_cap))
    assert over.status_code == 413, over.text

    real_fstat = host_os.fstat

    def understated_fstat(fd: int) -> os.stat_result:
        st = real_fstat(fd)
        return os.stat_result((*st[:6], min(st.st_size, CAP), *st[7:]))

    monkeypatch.setattr(host_os, "fstat", understated_fstat)
    grown = await get_outside_file(client, headers, chat.id, str(over_cap))
    assert grown.status_code == 413, grown.text


@pytest.mark.parametrize(
    ("path", "status"),
    [("/nonexistent/agentrove/notes.md", 404), ("notes.md", 400), ("/tmp/a\0b", 400)],
)
async def test_bad_outside_paths_are_refused(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    path: str,
    status: int,
) -> None:
    headers, _, _, chat = await host_chat(db_session, create_user, login)

    response = await get_outside_file(client, headers, chat.id, path)

    assert response.status_code == status, response.text


async def test_outside_file_access_follows_chat_membership(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    tmp_path: Path,
) -> None:
    headers, _, workspace, chat = await host_chat(db_session, create_user, login)
    other_headers, _, _ = await create_authenticated_workspace(
        db_session, create_user, login, email="other@example.com", username="other"
    )
    notes = tmp_path / "notes.md"
    notes.write_text("notes")
    created = await client.post(
        "/api/v1/channels",
        json={
            "name": "Review",
            "workspace_id": str(workspace.id),
            "members": [{"model_id": MODEL_ID}],
        },
        headers=headers,
    )
    assert created.status_code == 201, created.text

    foreign = await get_outside_file(client, other_headers, chat.id, str(notes))
    anchor = await get_outside_file(
        client, headers, created.json()["anchor_chat_id"], str(notes)
    )

    assert foreign.status_code == 404, foreign.text
    assert anchor.status_code == 200, anchor.text


async def test_docker_chat_reads_in_its_container_not_on_the_host(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    notes = tmp_path / "notes.md"
    notes.write_text("host copy")
    headers, chat, container = await docker_chat(
        db_session,
        create_user,
        login,
        monkeypatch,
        ScriptedExec([b"container copy"], exit_code=0),
    )
    real_open = host_os.open

    def guarded_open(path: Any, *args: Any, **kwargs: Any) -> int:
        assert str(path) != str(notes), "read the host path"
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(host_os, "open", guarded_open)

    response = await get_outside_file(client, headers, chat.id, str(notes))

    assert response.status_code == 200, response.text
    assert response.json()["content"] == "container copy"
    assert container.execs == [
        [
            "/usr/bin/python3",
            "-I",
            "-c",
            DOCKER_READ_OUTSIDE_SCRIPT,
            str(notes),
            str(get_settings().MAX_UPLOAD_SIZE),
        ]
    ]


async def test_docker_stdout_past_the_cap_stops_reading(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(get_settings(), "MAX_UPLOAD_SIZE", CAP)
    exec_obj = ScriptedExec([b"abcd"] * 1000, exit_code=None)
    headers, chat, _ = await docker_chat(
        db_session, create_user, login, monkeypatch, exec_obj
    )

    response = await get_outside_file(client, headers, chat.id, "/dev/urandom")

    assert response.status_code == 413, response.text
    assert exec_obj.reads == 3
    assert exec_obj.closed


async def test_docker_read_script_refuses_before_reading_too_much(
    tmp_path: Path,
) -> None:
    fifo = tmp_path / "pipe"
    os.mkfifo(fifo)
    oversize = tmp_path / "oversize.txt"
    oversize.write_bytes(b"a" * (CAP + 1))

    assert run_docker_script(str(tmp_path / "missing.md"), CAP) == 3
    assert run_docker_script(str(fifo), CAP) == 5
    assert run_docker_script(str(tmp_path), CAP) == 5
    assert run_docker_script(str(oversize), CAP) == 6
    # procfs reports size 0 for content longer than the cap.
    assert run_docker_script("/proc/self/status", CAP) == 6


async def test_docker_container_without_python_asks_for_recreate(
    client: AsyncClient,
    db_session: AsyncSession,
    create_user: UserFactory,
    login: LoginClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers, chat, _ = await docker_chat(
        db_session, create_user, login, monkeypatch, ScriptedExec([], exit_code=127)
    )

    response = await get_outside_file(client, headers, chat.id, "/tmp/notes.md")

    assert response.status_code == 409, response.text


async def test_docker_workspace_file_past_the_cap_stops_reading(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "app.services.sandbox_providers.docker_provider.DOCKER_READ_FILE_MAX_BYTES",
        CAP,
    )
    exec_obj = ScriptedExec([b"abcd"] * 1000, exit_code=None)
    provider = scripted_docker_provider(monkeypatch, exec_obj)

    with pytest.raises(SandboxException, match="larger than"):
        await provider.read_file(DOCKER_SANDBOX_ID, "big.bin")

    assert exec_obj.reads == 3
    assert exec_obj.closed


async def test_docker_read_keeps_only_the_capped_stderr(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "app.services.sandbox_providers.docker_provider.DOCKER_READ_STDERR_MAX_BYTES",
        CAP,
    )
    exec_obj = ScriptedExec([b"abcd"] * 1000, exit_code=1, stream=2)
    provider = scripted_docker_provider(monkeypatch, exec_obj)

    with pytest.raises(SandboxException) as exc_info:
        await provider.read_file(DOCKER_SANDBOX_ID, "notes.md")

    assert str(exc_info.value) == "Cannot read notes.md: abcdabcd"
    assert exec_obj.reads == 1000
