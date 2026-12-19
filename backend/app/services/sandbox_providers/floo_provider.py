import asyncio
import contextlib
import json
import logging
import os
import posixpath
import shlex
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.constants import (
    SANDBOX_BINARY_EXTENSIONS,
    SANDBOX_DEFAULT_COMMAND_TIMEOUT,
    TERMINAL_TYPE,
)
from app.core.config import get_settings
from app.services.exceptions import SandboxException
from app.services.sandbox_providers.base import GIT_LS_FILES_CMD, SandboxProvider
from app.services.sandbox_providers.types import (
    CommandResult,
    FileContent,
    FileMetadata,
    PtyDataCallbackType,
    PtyExitCallbackType,
    PtySize,
)

logger = logging.getLogger(__name__)

# Same containment check as the Docker provider: the check and the read share
# one open fd, so swapping a symlink in between cannot redirect the read.
FLOO_READ_FILE_SCRIPT = """\
PATH=/usr/bin:/bin
root=$(cd -P -- "$2" && pwd) || exit 1
[[ -f $1 ]] || { echo "File not found" >&2; exit 1; }
exec 3<"$1" || exit 1
[[ $(readlink "/proc/$$/fd/3") == "$root"/* ]] || {
    echo "Path escapes workspace root" >&2
    exit 1
}
cat <&3
"""

# spawn_process must hand back a local asyncio subprocess (the ACP layer
# speaks stdio to it and kills its process group), so a small local shim
# proxies stdio to the remote Floo process. The spawn spec travels in the
# environment; the Floo key reaches the shim the same way and nowhere else.
FLOO_SPAWN_SHIM = """\
import json
import os
import sys
import threading

import floo_sandbox

spec = json.loads(os.environ["AGENTROVE_FLOO_SPAWN"])
sandbox = floo_sandbox.Sandbox.from_id(spec["sandbox_id"])
process = sandbox.exec(
    *spec["command"],
    workdir=spec["cwd"],
    env=spec["env"],
    text=False,
)


def pump_stdin():
    try:
        while chunk := os.read(0, 65536):
            process.stdin.write(chunk)
            process.stdin.drain()
    except OSError:
        pass
    process.stdin.write_eof()
    process.stdin.drain()


def pump(reader, fd):
    for chunk in reader:
        os.write(fd, chunk)


threading.Thread(target=pump_stdin, daemon=True).start()
stderr = threading.Thread(target=pump, args=(process.stderr, 2), daemon=True)
stderr.start()
pump(process.stdout, 1)
stderr.join()
sys.exit(process.wait())
"""


@dataclass
class FlooConfig:
    # The SDK reads FLOO_API_KEY (and FLOO_ORG_ID for a person's key); accept
    # FLOO_KEY as the operator-facing name and map it across.
    api_key: str = ""
    app_name: str = "agentrove"
    # Defaults to the Agentrove sandbox image, so the agent CLIs, tmux and
    # the git-askpass script the Docker provider relies on are present.
    image: str = ""
    user_home: str = "/home/user"
    timeout_seconds: int = 86400

    @classmethod
    def from_env(cls) -> "FlooConfig":
        return cls(
            api_key=os.environ.get("FLOO_KEY") or os.environ.get("FLOO_API_KEY", ""),
            app_name=os.environ.get("FLOO_APP_NAME", "agentrove"),
            image=os.environ.get("FLOO_IMAGE", ""),
            timeout_seconds=int(
                os.environ.get("FLOO_SANDBOX_TIMEOUT_SECONDS", "86400")
            ),
        )


class FlooSandboxProvider(SandboxProvider):
    """Sandboxes on Floo (https://getfloo.com) via the floo-sandbox SDK.

    Floo runs each sandbox in an isolated micro-VM with its own filesystem.
    ``experimental_options={"hybrid": False}`` keeps the machine attached for
    the sandbox's whole life, matching the Docker provider's container
    semantics (tmux sessions and background processes survive between calls).
    A host ``workspace_path`` cannot be bind-mounted into a remote sandbox,
    so it is ignored: the workspace starts empty inside the sandbox, as a
    Docker workspace without a bind mount does.
    """

    def __init__(self, config: FlooConfig | None = None) -> None:
        self.config = config or FlooConfig.from_env()
        self._sandboxes: dict[str, Any] = {}
        self._pty_sessions: dict[str, dict[str, Any]] = {}

    @property
    def workspace_root(self) -> str:
        return f"{self.config.user_home}/workspace"

    def _sdk(self) -> Any:
        if not self.config.api_key:
            raise SandboxException(
                "FLOO_KEY is not set — the Floo sandbox provider needs a Floo API key",
                status_code=502,
            )
        # The SDK authenticates from the environment.
        os.environ["FLOO_API_KEY"] = self.config.api_key
        try:
            import floo_sandbox
        except ImportError as e:
            raise SandboxException(
                "floo-sandbox is not installed — pip install floo-sandbox",
                status_code=502,
            ) from e
        return floo_sandbox

    async def _get_sandbox(self, sandbox_id: str) -> Any:
        if sandbox_id not in self._sandboxes:
            sdk = self._sdk()
            try:
                self._sandboxes[sandbox_id] = await sdk.Sandbox.from_id.aio(sandbox_id)
            except Exception as e:
                raise SandboxException(
                    f"Floo sandbox {sandbox_id} not found ({e})",
                    status_code=502,
                ) from e
        return self._sandboxes[sandbox_id]

    async def create_sandbox(self, workspace_path: str | None = None) -> str:
        sdk = self._sdk()
        image = self.config.image or get_settings().DOCKER_IMAGE
        try:
            app = await sdk.App.lookup.aio(self.config.app_name, create_if_missing=True)
            sandbox = await sdk.Sandbox.create.aio(
                app=app,
                image=sdk.Image.from_registry(image),
                env={
                    "TERM": TERMINAL_TYPE,
                    "HOME": self.config.user_home,
                    "USER": "user",
                },
                timeout=self.config.timeout_seconds,
                experimental_options={"hybrid": False},
            )
            await sandbox.filesystem.make_directory.aio(self.workspace_root)
        except SandboxException:
            raise
        except Exception as e:
            raise SandboxException(
                f"Failed to create Floo sandbox ({e})", status_code=502
            ) from e
        self._sandboxes[sandbox.object_id] = sandbox
        return str(sandbox.object_id)

    async def delete_sandbox(self, sandbox_id: str) -> None:
        sandbox = self._sandboxes.pop(sandbox_id, None)
        if sandbox is None:
            with contextlib.suppress(SandboxException):
                sandbox = await self._get_sandbox(sandbox_id)
                self._sandboxes.pop(sandbox_id, None)
        if sandbox is not None:
            await sandbox.terminate.aio()
        logger.info("Successfully deleted Floo sandbox %s", sandbox_id)

    async def execute_command(
        self,
        sandbox_id: str,
        command: str,
        envs: dict[str, str] | None = None,
        timeout: int = SANDBOX_DEFAULT_COMMAND_TIMEOUT,
        user_id: str = "",
    ) -> CommandResult:
        # user_id is unused: the sandbox HOME is fixed, as with Docker.
        sandbox = await self._get_sandbox(sandbox_id)
        process = await sandbox.exec.aio(
            "bash",
            "-c",
            command,
            workdir=self.workspace_root,
            env=dict(envs or {}),
            timeout=timeout,
            text=False,
        )
        try:
            stdout, stderr, exit_code = await asyncio.wait_for(
                asyncio.gather(
                    process.stdout.read.aio(),
                    process.stderr.read.aio(),
                    process.wait.aio(),
                ),
                timeout=timeout + 30,
            )
        except asyncio.TimeoutError:
            raise TimeoutError(
                f"Command execution timed out after {timeout}s"
            ) from None
        # The SDK reports -1 for a command that outlived its timeout.
        if exit_code == -1:
            raise TimeoutError(f"Command execution timed out after {timeout}s")
        return CommandResult(
            stdout=stdout.decode("utf-8", errors="replace"),
            stderr=stderr.decode("utf-8", errors="replace"),
            exit_code=int(exit_code),
        )

    async def spawn_process(
        self,
        sandbox_id: str,
        command: list[str],
        *,
        cwd: str | None,
        sandbox_env: dict[str, str],
        runtime_env: dict[str, str],
        user_id: str,
        limit: int,
        as_agent: bool,
    ) -> asyncio.subprocess.Process:
        self._sdk()  # fail early on a missing key or SDK, before spawning
        if as_agent:
            # Run through bash login shell so .bashrc env vars are available,
            # as the Docker provider does.
            command = ["bash", "-lc", "exec " + shlex.join(command)]
        spec = {
            "sandbox_id": sandbox_id,
            "command": command,
            "cwd": cwd or self.workspace_root,
            "env": {**sandbox_env, **runtime_env},
        }
        env = dict(os.environ)
        env["FLOO_API_KEY"] = self.config.api_key
        env["AGENTROVE_FLOO_SPAWN"] = json.dumps(spec)
        # New process group so close() can killpg the shim without hitting
        # the backend's own group, matching the other providers.
        return await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            FLOO_SPAWN_SHIM,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=limit,
            env=env,
            start_new_session=True,
        )

    async def write_file(
        self,
        sandbox_id: str,
        path: str,
        content: str | bytes,
    ) -> None:
        sandbox = await self._get_sandbox(sandbox_id)
        payload = content.encode("utf-8") if isinstance(content, str) else content
        # write_bytes creates parent directories.
        await sandbox.filesystem.write_bytes.aio(
            payload, self.resolve_workspace_path(path)
        )

    async def write_temp_file(self, sandbox_id: str, content: str) -> str:
        sandbox = await self._get_sandbox(sandbox_id)
        path = posixpath.join("/tmp", f"agentrove-codex-{uuid.uuid4().hex}.md")
        await sandbox.filesystem.write_bytes.aio(content.encode("utf-8"), path)
        return path

    async def write_tmp_file(self, sandbox_id: str, name: str, content: bytes) -> None:
        sandbox = await self._get_sandbox(sandbox_id)
        await sandbox.filesystem.write_bytes.aio(content, posixpath.join("/tmp", name))

    async def _read_exec_stdout(
        self, sandbox_id: str, cmd: list[str], path: str
    ) -> bytes:
        sandbox = await self._get_sandbox(sandbox_id)
        process = await sandbox.exec.aio(*cmd, timeout=30, text=False)
        stdout, stderr, exit_code = await asyncio.gather(
            process.stdout.read.aio(),
            process.stderr.read.aio(),
            process.wait.aio(),
        )
        if exit_code != 0:
            error = stderr.decode("utf-8", errors="replace").strip()
            raise SandboxException(f"Cannot read {path}: {error}")
        return bytes(stdout)

    async def read_file(
        self,
        sandbox_id: str,
        path: str,
    ) -> FileContent:
        content_bytes = await self._read_exec_stdout(
            sandbox_id,
            [
                "/bin/bash",
                "-c",
                FLOO_READ_FILE_SCRIPT,
                "bash",
                self.resolve_workspace_path(path),
                self.workspace_root,
            ],
            path,
        )
        content, is_binary = self.encode_file_content(path, content_bytes)
        return FileContent(path=path, content=content, type="file", is_binary=is_binary)

    async def read_file_bytes(
        self, sandbox_id: str, path: str, max_bytes: int
    ) -> bytes:
        return await self._read_exec_stdout(
            sandbox_id, ["head", "-c", str(max_bytes), "--", path], path
        )

    async def list_files(
        self,
        sandbox_id: str,
        path: str = "",
    ) -> list[FileMetadata]:
        target_path = self.resolve_workspace_path(path)

        # Prefer git ls-files so .gitignore is honored.
        git_result = await self.execute_command(
            sandbox_id,
            f"cd {shlex.quote(target_path)} && {GIT_LS_FILES_CMD}",
            timeout=10,
        )
        if git_result.exit_code == 0 and git_result.stdout:
            return SandboxProvider.parse_git_ls_files(git_result.stdout)

        # Non-git fallback.
        skip_dirs = " -o ".join(
            f"-name {shlex.quote(name)}" for name in sorted(self.WALK_SKIP_DIRS)
        )
        find_command = (
            f"find {shlex.quote(target_path)} -mindepth 1"
            f" -type d \\( {skip_dirs} \\) -prune -o -printf '%P\\0%y\\0'"
        )
        result = await self.execute_command(sandbox_id, find_command, timeout=30)
        return self._parse_find_output(result.stdout)

    @staticmethod
    def _parse_find_output(find_output: str) -> list[FileMetadata]:
        # Parse GNU find -printf '%P\0%y\0' pairs.
        items: list[FileMetadata] = []
        parts = find_output.split("\0")
        for i in range(0, len(parts) - 1, 2):
            file_path = parts[i]
            file_type = parts[i + 1]
            if not file_path:
                continue

            if file_type == "f":
                ext = Path(file_path).suffix.lstrip(".").lower()
                items.append(
                    FileMetadata(
                        path=file_path,
                        type="file",
                        is_binary=ext in SANDBOX_BINARY_EXTENSIONS,
                    )
                )
            elif file_type == "d":
                items.append(FileMetadata(path=file_path, type="directory"))

        return items

    async def create_pty(
        self,
        sandbox_id: str,
        rows: int,
        cols: int,
        tmux_session: str,
        cwd: str,
        on_data: PtyDataCallbackType,
        on_exit: PtyExitCallbackType,
        user_id: str = "",
    ) -> str:
        # tmux for reconnect persistence; bare bash if missing. user_id unused.
        sandbox = await self._get_sandbox(sandbox_id)
        session_id = str(uuid.uuid4())
        workdir = self.resolve_workspace_path(cwd) if cwd else self.config.user_home
        process = await sandbox.exec.aio(
            "bash",
            "-c",
            self.build_pty_shell_command(tmux_session, "bash"),
            workdir=workdir,
            env={"TERM": TERMINAL_TYPE},
            pty=True,
            text=False,
        )
        if rows > 0 and cols > 0:
            await process._experimental_resize_pty.aio(max(rows, 1), max(cols, 1))
        reader_task = asyncio.create_task(self._pty_reader(process, on_data, on_exit))
        self.register_pty_session(
            sandbox_id,
            session_id,
            {"process": process, "reader_task": reader_task},
        )
        return session_id

    async def _pty_reader(
        self,
        process: Any,
        on_data: PtyDataCallbackType,
        on_exit: PtyExitCallbackType,
    ) -> None:
        try:
            async for chunk in process.stdout:
                await on_data(chunk)
        except asyncio.CancelledError:
            return
        except Exception as e:
            logger.error("PTY reader error: %s", e)
        on_exit()

    async def send_pty_input(
        self,
        sandbox_id: str,
        pty_id: str,
        data: bytes,
    ) -> None:
        session = self.get_pty_session(sandbox_id, pty_id)
        if not session:
            return
        session["process"].stdin.write(data)
        await session["process"].stdin.drain.aio()

    async def resize_pty(
        self,
        sandbox_id: str,
        pty_id: str,
        size: PtySize,
    ) -> None:
        session = self.get_pty_session(sandbox_id, pty_id)
        if not session:
            return
        await session["process"]._experimental_resize_pty.aio(
            max(size.rows, 1), max(size.cols, 1)
        )

    async def kill_pty(
        self,
        sandbox_id: str,
        pty_id: str,
    ) -> None:
        session = self.get_pty_session(sandbox_id, pty_id)
        if not session:
            return
        try:
            reader_task = session["reader_task"]
            reader_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await reader_task
            # End stdin so the attaching shell exits; the tmux session itself
            # persists inside the sandbox, as with Docker.
            process = session["process"]
            process.stdin.write_eof()
            await process.stdin.drain.aio()
        finally:
            self.cleanup_pty_session_tracking(sandbox_id, pty_id)

    async def cleanup(self) -> None:
        await super().cleanup()
        self._sandboxes.clear()
