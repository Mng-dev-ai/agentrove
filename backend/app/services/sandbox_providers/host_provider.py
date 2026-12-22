import asyncio
import contextlib
import errno
import fcntl
import logging
import os
import pty
import shlex
import shutil
import signal
import stat
import subprocess
import tempfile
import termios
import uuid
from pathlib import Path
from typing import Any

from app.constants import (
    SANDBOX_BINARY_EXTENSIONS,
    SANDBOX_HOME_DIR,
    SANDBOX_DEFAULT_COMMAND_TIMEOUT,
    TERMINAL_TYPE,
)
from app.core.config import get_settings
from app.services.exceptions import OutsideFileError, SandboxException
from app.services.sandbox_providers.base import GIT_LS_FILES_CMD, SandboxProvider
from app.services.sandbox_providers.types import (
    CommandResult,
    FileContent,
    FileMetadata,
    PtyDataCallbackType,
    PtyExitCallbackType,
    PtySize,
)
from app.utils.sandbox import normalize_relative_path

logger = logging.getLogger(__name__)
settings = get_settings()


class LocalHostProvider(SandboxProvider):
    def __init__(self, workspace_path: str) -> None:
        self._workspace = Path(workspace_path).expanduser().resolve()
        self._pty_sessions: dict[str, dict[str, Any]] = {}

    @property
    def workspace_root(self) -> str:
        return str(self._workspace)

    @staticmethod
    def _signal_process_group(pid: int, sig: signal.Signals) -> None:
        # start_new_session=True makes the pid its own process-group leader.
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can return EPERM for a group mid-teardown; fall back to
            # signaling the leader directly (the pre-group-kill guarantee).
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, sig)

    @staticmethod
    def ensure_agent_home(user_id: str) -> str:
        home = settings.get_agent_home_dir(user_id)
        Path(home).mkdir(parents=True, exist_ok=True)
        return home

    def _resolve_path(self, path: str) -> Path:
        # Resolve relative paths; reject ../ and symlink escapes of the workspace.
        if path.startswith("/"):
            raise SandboxException(f"Path must be relative: {path}")
        resolved = (self._workspace / path).resolve()
        if not resolved.is_relative_to(self._workspace):
            raise SandboxException(f"Path escapes workspace root: {path}")
        return resolved

    async def execute_command(
        self,
        sandbox_id: str,
        command: str,
        envs: dict[str, str] | None = None,
        timeout: int = SANDBOX_DEFAULT_COMMAND_TIMEOUT,
        user_id: str = "",
    ) -> CommandResult:
        workspace_dir_str = str(self._workspace)
        process_env = os.environ.copy()
        if user_id and not settings.DESKTOP_MODE:
            process_env["HOME"] = self.ensure_agent_home(user_id)
        if envs:
            process_env.update(envs)

        # New process group so a timeout can kill bash *and* its descendants —
        # killing only bash orphans children (e.g. a hung `python3 <<heredoc`)
        # to PID 1, where they keep running unsupervised.
        process = await asyncio.create_subprocess_exec(
            "bash",
            "-lc",
            command,
            cwd=workspace_dir_str,
            env=process_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )

        try:
            stdout, stderr = await asyncio.wait_for(
                process.communicate(), timeout=timeout
            )
        except asyncio.TimeoutError:
            self._signal_process_group(process.pid, signal.SIGKILL)
            await process.wait()
            raise TimeoutError(f"Command execution timed out after {timeout}s")

        return CommandResult(
            stdout=stdout.decode("utf-8", errors="replace"),
            stderr=stderr.decode("utf-8", errors="replace"),
            exit_code=process.returncode or 0,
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
        # Inherit host env (auth, proxy, TLS, PATH).
        env = dict(os.environ)
        if as_agent and sandbox_id and not settings.DESKTOP_MODE:
            # Web mode: HOME is the per-user agent home, shared by every
            # workspace of the user, so CLI logins/MCP/skills are configured
            # once — not once per workspace.
            home = self.ensure_agent_home(user_id)
            # Rewrite virtual sandbox paths (/home/user/...) in env values to
            # the real home. GIT_ASKPASS is exempt by design: in host mode it
            # already points at a real API-filesystem path.
            for key, val in sandbox_env.items():
                env[key] = val.replace(SANDBOX_HOME_DIR, home)
            env["HOME"] = home
        else:
            # Desktop mode and non-agent processes keep the real host env/HOME,
            # so existing auth resolves.
            env.update(sandbox_env)
        # Runtime env carries runtime-resolved values (e.g. Codex's CODEX_CONFIG
        # with an absolute instructions path), so it skips the sandbox-path rewrite.
        env.update(runtime_env)
        env.setdefault("TERM", TERMINAL_TYPE)
        # New process group so close() can killpg the shim and its native
        # child together (codex-acp's shim doesn't forward signals).
        return await asyncio.create_subprocess_exec(
            *command,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=limit,
            env=env,
            cwd=cwd,
            start_new_session=True,
        )

    async def write_file(
        self,
        sandbox_id: str,
        path: str,
        content: str | bytes,
    ) -> None:
        resolved = self._resolve_path(path)
        resolved.parent.mkdir(parents=True, exist_ok=True)
        payload = content.encode("utf-8") if isinstance(content, str) else content
        await asyncio.to_thread(resolved.write_bytes, payload)

    async def copy_file(self, sandbox_id: str, source: Path, path: str) -> None:
        await asyncio.to_thread(self._copy_file, source, self._resolve_path(path))

    @staticmethod
    def _copy_file(source: Path, target: Path) -> None:
        part = target.with_name(f"{target.name}.{uuid.uuid4().hex}.part")
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, part)
            os.replace(part, target)
        except OSError as e:
            with contextlib.suppress(OSError):
                part.unlink()
            raise SandboxException(f"Cannot copy {target.name}: {e.strerror}") from e

    async def write_temp_file(self, sandbox_id: str, content: str) -> str:
        return await asyncio.to_thread(self._write_temp_file, content.encode("utf-8"))

    @staticmethod
    def _write_temp_file(payload: bytes) -> str:
        # Write via the fd mkstemp opened (no close-and-reopen race).
        fd, path = tempfile.mkstemp(prefix="agentrove-codex-", suffix=".md")
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
        return path

    async def read_file(
        self,
        sandbox_id: str,
        path: str,
    ) -> FileContent:
        resolved = self._resolve_path(path)
        if not resolved.exists() or not resolved.is_file():
            raise SandboxException(f"File not found: {path}")

        content_bytes = await asyncio.to_thread(resolved.read_bytes)
        content, is_binary = self.encode_file_content(path, content_bytes)
        return FileContent(path=path, content=content, type="file", is_binary=is_binary)

    async def read_file_bytes(
        self, sandbox_id: str, path: str, max_bytes: int
    ) -> bytes:
        # Host agents run as the API's process user, so this reads with the
        # agent's own access; an absolute path is fine here but never via a route.
        return await asyncio.to_thread(self._read_file_head, path, max_bytes)

    @staticmethod
    def _read_file_head(path: str, max_bytes: int) -> bytes:
        with open(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return b""
            return f.read(max_bytes)

    async def read_outside_file(
        self, sandbox_id: str, path: str, max_bytes: int
    ) -> bytes:
        return await asyncio.to_thread(self._read_outside_file, path, max_bytes)

    @staticmethod
    def _read_outside_file(path: str, max_bytes: int) -> bytes:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY)
        except OSError as e:
            if e.errno in (errno.ENOENT, errno.ENOTDIR):
                raise OutsideFileError("not_found") from e
            if e.errno in (errno.EACCES, errno.EPERM):
                raise OutsideFileError("denied") from e
            raise SandboxException(f"Cannot read {path}: {e.strerror}") from e
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise OutsideFileError("not_regular")
            if st.st_size > max_bytes:
                raise OutsideFileError("too_large")
            with open(fd, "rb", closefd=False) as f:
                content = f.read(max_bytes + 1)
        finally:
            os.close(fd)
        if len(content) > max_bytes:
            raise OutsideFileError("too_large")
        return content

    @staticmethod
    def _walk_files(base_dir: Path) -> list[FileMetadata]:
        items: list[FileMetadata] = []
        for root, dirnames, filenames in os.walk(base_dir, topdown=True):
            dirnames[:] = [
                d for d in dirnames if d not in LocalHostProvider.WALK_SKIP_DIRS
            ]
            root_path = Path(root)
            root_rel_path = root_path.relative_to(base_dir)
            root_rel = "" if root_rel_path == Path(".") else str(root_rel_path)

            for dirname in dirnames:
                rel = f"{root_rel}/{dirname}" if root_rel else dirname
                items.append(FileMetadata(path=rel, type="directory"))

            for filename in filenames:
                rel = f"{root_rel}/{filename}" if root_rel else filename
                ext = (root_path / filename).suffix.lstrip(".").lower()
                items.append(
                    FileMetadata(
                        path=rel,
                        type="file",
                        is_binary=ext in SANDBOX_BINARY_EXTENSIONS,
                    )
                )
        return items

    async def list_files(
        self,
        sandbox_id: str,
        path: str = "",
    ) -> list[FileMetadata]:
        # git ls-files honors ignore rules; os.walk for non-git dirs.
        rel = normalize_relative_path(path)
        target_dir = self._workspace if not rel else self._resolve_path(rel)

        result = await self.execute_command(
            sandbox_id,
            f"cd {shlex.quote(str(target_dir))} && {GIT_LS_FILES_CMD}",
            timeout=10,
        )
        if result.exit_code == 0 and result.stdout:
            return await asyncio.to_thread(
                SandboxProvider.parse_git_ls_files, result.stdout
            )

        return await asyncio.to_thread(self._walk_files, target_dir)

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
        # tmux for reconnect persistence; default shell if missing.
        session_id = str(uuid.uuid4())
        master_fd, slave_fd = pty.openpty()
        # struct winsize: rows, cols, xpixel, ypixel.
        fcntl.ioctl(
            slave_fd,
            termios.TIOCSWINSZ,
            rows.to_bytes(2, "little") + cols.to_bytes(2, "little") + b"\x00" * 4,
        )

        env = os.environ.copy()
        session_env: dict[str, str] = {}
        if sandbox_id and not settings.DESKTOP_MODE:
            # Same per-user HOME as spawned agents, so `claude login` etc. run
            # from the terminal lands where every workspace's agent reads it.
            # Pinned via tmux session env too — the process env alone is lost
            # when the session lands on an already-running tmux server.
            host_home = self.ensure_agent_home(user_id)
            env["HOME"] = host_home
            session_env["HOME"] = host_home
        env["TERM"] = TERMINAL_TYPE
        shell = env.get("SHELL", "/bin/bash")
        cmd = self.build_pty_shell_command(tmux_session, shell, session_env)
        process = await asyncio.to_thread(
            subprocess.Popen,
            ["bash", "-lc", cmd],
            cwd=self.resolve_workspace_path(cwd),
            env=env,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave_fd)

        reader_task = asyncio.create_task(
            self._pty_reader(session_id, master_fd, on_data, on_exit)
        )
        self.register_pty_session(
            sandbox_id,
            session_id,
            {
                "process": process,
                "master_fd": master_fd,
                "reader_task": reader_task,
            },
        )

        return session_id

    async def _pty_reader(
        self,
        session_id: str,
        master_fd: int,
        on_data: PtyDataCallbackType,
        on_exit: PtyExitCallbackType,
    ) -> None:
        try:
            while True:
                chunk = await asyncio.to_thread(os.read, master_fd, 4096)
                if not chunk:
                    break
                await on_data(chunk)
        except asyncio.CancelledError:
            return
        except OSError as e:
            # On Linux the master fd raises EIO instead of returning EOF when
            # the shell exits, so this path is also a normal termination.
            logger.info("PTY reader ended for session %s: %s", session_id, e)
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
        await asyncio.to_thread(os.write, session["master_fd"], data)

    async def resize_pty(
        self,
        sandbox_id: str,
        pty_id: str,
        size: PtySize,
    ) -> None:
        session = self.get_pty_session(sandbox_id, pty_id)
        if not session:
            return
        winsize = (
            size.rows.to_bytes(2, "little")
            + size.cols.to_bytes(2, "little")
            + b"\x00" * 4
        )
        await asyncio.to_thread(
            fcntl.ioctl, session["master_fd"], termios.TIOCSWINSZ, winsize
        )
        process = session["process"]
        if process.pid:
            with contextlib.suppress(ProcessLookupError):
                os.kill(process.pid, signal.SIGWINCH)

    async def kill_pty(
        self,
        sandbox_id: str,
        pty_id: str,
    ) -> None:
        session = self.get_pty_session(sandbox_id, pty_id)
        if not session:
            return

        session["reader_task"].cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await session["reader_task"]

        process = session["process"]
        if process.poll() is None:
            # Signal the whole process group, not just the shell — its children
            # would otherwise orphan to PID 1 and keep running. The tmux server
            # daemonizes into its own session, so tmux persistence is unaffected.
            self._signal_process_group(process.pid, signal.SIGTERM)
            with contextlib.suppress(subprocess.TimeoutExpired):
                await asyncio.to_thread(process.wait, 2)
            if process.poll() is None:
                self._signal_process_group(process.pid, signal.SIGKILL)

        with contextlib.suppress(OSError):
            os.close(session["master_fd"])

        self.cleanup_pty_session_tracking(sandbox_id, pty_id)

    async def create_sandbox(self, workspace_path: str | None = None) -> str:
        return str(uuid.uuid4())[:12]

    async def delete_sandbox(self, sandbox_id: str) -> None:
        for pty_id in list(self._pty_sessions.get(sandbox_id, {})):
            await self.kill_pty(sandbox_id, pty_id)
