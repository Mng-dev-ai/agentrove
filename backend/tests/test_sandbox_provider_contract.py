import asyncio
import base64
import fcntl
import hashlib
import io
import os
import signal
import tempfile
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path

import aiodocker
import pytest
from aiodocker.exceptions import DockerError
from aiodocker.utils import mktar_from_dockerfile
from fastapi import UploadFile
from starlette.datastructures import Headers

from app.constants import SANDBOX_GIT_ASKPASS_PATH, SANDBOX_HOME_DIR
from app.core.config import get_settings
from app.models.types import AgentKind
from app.services.exceptions import SandboxException
from app.services.sandbox import SandboxService
from app.services.sandbox_providers.base import SandboxProvider
from app.services.sandbox_providers.docker_provider import (
    DOCKER_SANDBOX_CONTAINER_PREFIX,
    DockerConfig,
    LocalDockerProvider,
)
from app.services.sandbox_providers.host_provider import LocalHostProvider
from app.services.sandbox_providers.registry import sandbox_provider_registry
from app.services.sandbox_providers.types import SandboxProviderType
from app.services.storage import StorageService
from app.utils.attachment_paths import sandbox_attachment_path

pytestmark = pytest.mark.anyio

REPO_ROOT = Path(__file__).resolve().parents[2]
ASKPASS_SCRIPT = "backend/app/services/sandbox_providers/git-askpass.sh"
TEST_DOCKERFILE = b"""\
FROM debian:bookworm-slim
RUN apt-get update \\
    && apt-get install -y --no-install-recommends git \\
    && rm -rf /var/lib/apt/lists/* \\
    && useradd -m -s /bin/bash -u 1000 user \\
    && install -d -o user -g user /home/user/workspace
"""
TEST_IMAGE = (
    f"agentrove-test-sandbox:{hashlib.sha256(TEST_DOCKERFILE).hexdigest()[:12]}"
)
TEST_IMAGE_LOCK = Path(tempfile.gettempdir()) / "agentrove-test-sandbox.lock"


@dataclass
class Sandbox:
    provider: SandboxProvider
    sandbox_id: str

    async def run(self, command: str) -> str:
        result = await self.provider.execute_command(self.sandbox_id, command)
        assert result.exit_code == 0, result.stdout + result.stderr
        return result.stdout

    async def seed(self, files: dict[str, str]) -> None:
        for path, content in files.items():
            await self.provider.write_file(self.sandbox_id, path, content)

    async def listing(self) -> list[tuple[str, str]]:
        files = await self.provider.list_files(self.sandbox_id)
        return sorted((f.path, f.type) for f in files)


async def ensure_test_image(docker: aiodocker.Docker) -> None:
    # xdist workers share the daemon: only one builds, the rest find the tag.
    with TEST_IMAGE_LOCK.open("w") as lock:
        await asyncio.to_thread(fcntl.flock, lock, fcntl.LOCK_EX)
        try:
            await docker.images.inspect(TEST_IMAGE)
            return
        except DockerError as e:
            if e.status != 404:
                raise
        await docker.images.build(
            fileobj=mktar_from_dockerfile(io.BytesIO(TEST_DOCKERFILE)),
            encoding="gzip",
            tag=TEST_IMAGE,
        )
        await docker.images.inspect(TEST_IMAGE)


async def open_docker_sandbox() -> AsyncIterator[Sandbox]:
    try:
        docker = aiodocker.Docker()
    except ValueError:
        pytest.skip("no Docker daemon reachable")
    try:
        try:
            await docker.version()
        except DockerError as e:
            # aiodocker reports a failed connection as status 900.
            if e.status != 900:
                raise
            pytest.skip("no Docker daemon reachable")
        await ensure_test_image(docker)
        # The default bridge always exists, so nothing is left behind.
        provider = LocalDockerProvider(DockerConfig(image=TEST_IMAGE, network="bridge"))
        sandbox_id = await provider.create_sandbox()
        try:
            yield Sandbox(provider, sandbox_id)
        finally:
            await provider.cleanup()
            await docker.containers.container(
                f"{DOCKER_SANDBOX_CONTAINER_PREFIX}{sandbox_id}"
            ).delete(force=True)
    finally:
        await docker.close()


async def open_host_sandbox(workspace: Path) -> AsyncIterator[Sandbox]:
    workspace.mkdir()
    provider = LocalHostProvider(str(workspace))
    try:
        yield Sandbox(provider, await provider.create_sandbox())
    finally:
        await provider.cleanup()


@pytest.fixture(params=["host", "docker"])
async def sandbox(
    request: pytest.FixtureRequest, tmp_path: Path, anyio_backend: str
) -> AsyncIterator[Sandbox]:
    opened = (
        open_host_sandbox(tmp_path / "workspace")
        if request.param == "host"
        else open_docker_sandbox()
    )
    async for item in opened:
        yield item


def test_registry_shares_docker_provider_and_splits_host_by_path(
    tmp_path: Path,
) -> None:
    first, second = str(tmp_path / "first"), str(tmp_path / "second")

    assert sandbox_provider_registry.get(
        SandboxProviderType.DOCKER, first
    ) is sandbox_provider_registry.get(SandboxProviderType.DOCKER, second)
    assert sandbox_provider_registry.get(
        SandboxProviderType.HOST, first
    ) is not sandbox_provider_registry.get(SandboxProviderType.HOST, second)


def test_sandbox_image_and_host_share_the_canonical_askpass_script() -> None:
    dockerfile = (REPO_ROOT / "sandbox/docker/Dockerfile").read_text()
    assert f" {ASKPASS_SCRIPT} {SANDBOX_GIT_ASKPASS_PATH}\n" in dockerfile
    assert not (REPO_ROOT / "sandbox/docker/git-askpass.sh").exists()
    host_script = SandboxProvider.git_askpass_path(SandboxProviderType.HOST)
    assert Path(host_script).read_text() == (REPO_ROOT / ASKPASS_SCRIPT).read_text()


async def test_write_then_read_round_trips_text_and_binary(sandbox: Sandbox) -> None:
    binary = b"PK\x03\x04\x00\xff binary"
    await sandbox.seed({"src/nested/app.py": "print('hi')\n"})
    await sandbox.provider.write_file(sandbox.sandbox_id, "logo.zip", binary)

    text = await sandbox.provider.read_file(sandbox.sandbox_id, "src/nested/app.py")
    archive = await sandbox.provider.read_file(sandbox.sandbox_id, "logo.zip")

    assert (text.content, text.is_binary) == ("print('hi')\n", False)
    assert archive.is_binary is True
    assert base64.b64decode(archive.content) == binary


async def test_copy_file_round_trips_replaces_and_stays_in_the_workspace(
    sandbox: Sandbox, tmp_path: Path
) -> None:
    source = tmp_path / "clip.mp4"
    for content in (os.urandom(3 * 1024 * 1024 + 1), os.urandom(2 * 1024 * 1024)):
        source.write_bytes(content)
        await sandbox.provider.copy_file(
            sandbox.sandbox_id, source, "new/folder/clip.mp4"
        )
        copied = await sandbox.provider.read_file(
            sandbox.sandbox_id, "new/folder/clip.mp4"
        )
        assert base64.b64decode(copied.content) == content

    assert await sandbox.run("ls new/folder") == "clip.mp4\n"
    with pytest.raises((SandboxException, ValueError)):
        await sandbox.provider.copy_file(sandbox.sandbox_id, source, "../clip.mp4")
    await sandbox.seed({"file": "not a folder"})
    with pytest.raises(SandboxException):
        await sandbox.provider.copy_file(sandbox.sandbox_id, source, "file/clip.mp4")
    await sandbox.run("mkdir -p taken/clip.mp4")
    with pytest.raises(SandboxException):
        await sandbox.provider.copy_file(sandbox.sandbox_id, source, "taken/clip.mp4")
    assert await sandbox.run("find taken") == "taken\ntaken/clip.mp4\n"


@pytest.mark.parametrize("path", ["src", "missing.py", "escape-link"])
async def test_read_file_rejects_directory_missing_and_escaping_symlink(
    sandbox: Sandbox, path: str
) -> None:
    await sandbox.seed({"src/app.py": "x"})
    await sandbox.run("ln -s /etc/passwd escape-link")

    with pytest.raises(SandboxException):
        await sandbox.provider.read_file(sandbox.sandbox_id, path)


async def test_non_git_list_files_skips_walk_skip_dirs(sandbox: Sandbox) -> None:
    await sandbox.seed(
        {
            "README.md": "readme",
            "src/app.py": "x",
            "src/build": "a file, not a skipped directory",
            "node_modules/pkg/index.js": "x",
            "src/.venv/lib/site.py": "x",
            "src/pkg/__pycache__/mod.pyc": "x",
        }
    )

    assert await sandbox.listing() == [
        ("README.md", "file"),
        ("src", "directory"),
        ("src/app.py", "file"),
        ("src/build", "file"),
        ("src/pkg", "directory"),
    ]


async def test_git_list_files_honors_gitignore(sandbox: Sandbox) -> None:
    await sandbox.seed(
        {
            ".gitignore": "secrets.env\nout/\n",
            "src/a.py": "a",
            "secrets.env": "TOKEN=1",
            "out/bundle.js": "x",
        }
    )
    await sandbox.run("git init -q")

    assert await sandbox.listing() == [
        (".gitignore", "file"),
        ("src", "directory"),
        ("src/a.py", "file"),
    ]


async def test_uploaded_attachments_stay_out_of_git_and_survive_clean(
    sandbox: Sandbox,
) -> None:
    await sandbox.run("git init -q")
    attachment = await StorageService(SandboxService(sandbox.provider)).save_file(
        UploadFile(
            io.BytesIO(b"%PDF-1.4 fake"),
            filename="memo.pdf",
            headers=Headers({"content-type": "application/pdf"}),
        ),
        AgentKind.CODEX,
        sandbox.sandbox_id,
        "contract-user",
    )
    path = sandbox_attachment_path(attachment["file_path"])

    assert await sandbox.run("git status --porcelain") == ""
    await sandbox.run("git clean -fd")
    assert await sandbox.run(f"cat {path}") == "%PDF-1.4 fake"


@pytest.mark.parametrize("prefix", ["", "exec env -i "])
async def test_execute_command_timeout_kills_foreground_and_background_children(
    sandbox: Sandbox, prefix: str
) -> None:
    script = "(sleep 2; touch background-marker) & sleep 2; touch foreground-marker"

    with pytest.raises(TimeoutError):
        await sandbox.provider.execute_command(
            sandbox.sandbox_id, f"{prefix}/bin/sh -c '{script}'", timeout=1
        )

    await asyncio.sleep(3)

    assert await sandbox.run("ls") == ""


async def test_spawn_process_pipes_stdio_in_its_own_process_group(
    sandbox: Sandbox,
) -> None:
    process = await sandbox.provider.spawn_process(
        sandbox.sandbox_id,
        ["cat"],
        cwd=sandbox.provider.workspace_root,
        sandbox_env={},
        runtime_env={},
        user_id="contract-user",
        limit=2**16,
        as_agent=True,
    )
    try:
        assert os.getpgid(process.pid) == process.pid
        assert process.stdin is not None and process.stdout is not None
        process.stdin.write(b"ping\n")
        await process.stdin.drain()
        assert await asyncio.wait_for(process.stdout.readline(), 10) == b"ping\n"
    finally:
        os.killpg(process.pid, signal.SIGKILL)
        assert await asyncio.wait_for(process.wait(), 10) == -signal.SIGKILL


async def test_host_spawn_process_rewrites_only_sandbox_env_in_web_mode(
    tmp_path: Path, pin_ambient_settings: None
) -> None:
    provider = LocalHostProvider(str(tmp_path))
    process = await provider.spawn_process(
        "sandbox-1",
        ["sh", "-c", 'printf "%s\\n" "$SANDBOX_VAR" "$RUNTIME_VAR" "$HOME"'],
        cwd=str(tmp_path),
        sandbox_env={"SANDBOX_VAR": f"{SANDBOX_HOME_DIR}/.config"},
        runtime_env={"RUNTIME_VAR": f"{SANDBOX_HOME_DIR}/.config"},
        user_id="web-user",
        limit=2**16,
        as_agent=True,
    )
    stdout, _ = await process.communicate()

    home = get_settings().get_agent_home_dir("web-user")
    assert stdout.decode().splitlines() == [
        f"{home}/.config",
        f"{SANDBOX_HOME_DIR}/.config",
        home,
    ]


async def test_host_spawn_process_keeps_backend_home_when_not_an_agent(
    tmp_path: Path, pin_ambient_settings: None
) -> None:
    provider = LocalHostProvider(str(tmp_path))
    process = await provider.spawn_process(
        "sandbox-1",
        ["sh", "-c", 'printf "%s\\n" "$RUNTIME_VAR" "$HOME"'],
        cwd=None,
        sandbox_env={},
        runtime_env={"RUNTIME_VAR": "runtime"},
        user_id="web-user",
        limit=2**16,
        as_agent=False,
    )
    stdout, _ = await process.communicate()

    assert stdout.decode().splitlines() == ["runtime", os.environ["HOME"]]
