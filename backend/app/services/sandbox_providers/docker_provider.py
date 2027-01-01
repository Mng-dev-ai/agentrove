import asyncio
import contextlib
import io
import logging
import math
import os
import posixpath
import shlex
import tarfile
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, AsyncIterator

import aiodocker
import aiohttp

from app.constants import (
    DOCKER_STATUS_RUNNING,
    SANDBOX_BINARY_EXTENSIONS,
    SANDBOX_DEFAULT_COMMAND_TIMEOUT,
    TERMINAL_TYPE,
)
from app.core.config import get_settings
from app.services.exceptions import (
    OutsideFileError,
    OutsideFileKind,
    SandboxException,
)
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

DOCKER_SANDBOX_CONTAINER_PREFIX = "agentrove-sandbox-"
DOCKER_KILL_TIMEOUT = 5
DOCKER_READ_TIMEOUT = 30
DOCKER_COPY_CHUNK_SIZE = 1024 * 1024
DOCKER_READ_STDERR_MAX_BYTES = 64 * 1024
DOCKER_READ_FILE_MAX_BYTES = 50 * 1024 * 1024
DOCKER_ACP_MANIFEST_PATH = Path("/opt/acp-providers.env")
# Prints the pid of the bash that runs the command ($1) before it starts: exec
# keeps the pid, and the exec'd process leads its own process group.
DOCKER_COMMAND_WRAPPER = 'echo $$; exec bash -c "$1"'
# $1 is the file, $2 the workspace root. The containment check and the read
# share one open fd, so swapping a symlink in between cannot redirect the read.
DOCKER_READ_FILE_SCRIPT = """\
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
DOCKER_COPY_FILE_SCRIPT = """\
mkdir -p "$(dirname "$2")" && cat > "$1" &&
    [ "$(wc -c < "$1")" -eq "$3" ] && mv -fT "$1" "$2" || {
    rm -f "$1"
    exit 1
}
"""
# argv: path, cap. Exit 3 not found, 4 denied, 5 not regular, 6 too large.
DOCKER_READ_OUTSIDE_SCRIPT = """\
import errno, os, stat, sys
path, cap = sys.argv[1], int(sys.argv[2])
try:
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY)
except OSError as e:
    if e.errno in (errno.ENOENT, errno.ENOTDIR):
        sys.exit(3)
    if e.errno in (errno.EACCES, errno.EPERM):
        sys.exit(4)
    sys.exit(e.strerror)
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode):
    sys.exit(5)
if st.st_size > cap:
    sys.exit(6)
with open(fd, "rb") as f:
    content = f.read(cap + 1)
if len(content) > cap:
    sys.exit(6)
sys.stdout.buffer.write(content)
"""
# Prints the size, then the content once a byte arrives on stdin; EOF there ends it
# unread. argv: path, deadline in seconds. Exits as above. Killing docker exec leaves
# this running, so SIGALRM ends it at the deadline.
DOCKER_STREAM_OUTSIDE_SCRIPT = """\
import errno, os, signal, stat, sys
signal.alarm(int(sys.argv[2]))
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY)
except OSError as e:
    if e.errno in (errno.ENOENT, errno.ENOTDIR):
        sys.exit(3)
    if e.errno in (errno.EACCES, errno.EPERM):
        sys.exit(4)
    sys.exit(e.strerror)
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode):
    sys.exit(5)
out = sys.stdout.buffer
out.write(b"%d\\n" % st.st_size)
out.flush()
if sys.stdin.buffer.read(1):
    left = st.st_size
    with open(fd, "rb") as f:
        while left and (chunk := f.read(min(left, 1048576))):
            out.write(chunk)
            left -= len(chunk)
"""
DOCKER_OUTSIDE_FILE_EXIT_KINDS: dict[int, OutsideFileKind] = {
    3: "not_found",
    4: "denied",
    5: "not_regular",
    6: "too_large",
    126: "unsupported_container",
    127: "unsupported_container",
}


@dataclass
class DockerConfig:
    image: str = "agentrove-sandbox:latest"
    network: str = "agentrove-sandbox-net"
    host: str | None = None
    user_home: str = "/home/user"
    mem_limit: str = ""
    cpu_period: int = 0
    cpu_quota: int = 0
    pids_limit: int = 0


class LocalDockerProvider(SandboxProvider):
    def __init__(self, config: DockerConfig) -> None:
        self.config = config
        self._containers: dict[str, Any] = {}
        self._pty_sessions: dict[str, dict[str, Any]] = {}
        self._docker: aiodocker.Docker | None = None

    @property
    def workspace_root(self) -> str:
        return f"{self.config.user_home}/workspace"

    async def _get_docker(self) -> aiodocker.Docker:
        if self._docker is None:
            try:
                if self.config.host:
                    self._docker = aiodocker.Docker(url=self.config.host)
                else:
                    self._docker = aiodocker.Docker()
            except ValueError as e:
                raise SandboxException(
                    f"Failed to connect to Docker — is Docker running? ({e})",
                    status_code=502,
                ) from e
            # Every PTY's upgraded exec stream holds a connection until closed;
            # the default cap of 100 would stall all other calls on the client.
            self._docker.connector._limit = 0
        return self._docker

    @asynccontextmanager
    async def _docker_operation(
        self, operation: str, catch_timeout: bool = True
    ) -> AsyncIterator[None]:
        exception_types: tuple[type[Exception], ...] = (
            aiodocker.exceptions.DockerError,
            aiohttp.ClientError,
        )
        if catch_timeout:
            exception_types += (asyncio.TimeoutError,)
        try:
            yield
        except exception_types as e:
            is_connectivity_error = isinstance(
                e, (aiohttp.ClientError, asyncio.TimeoutError)
            ) or (isinstance(e, aiodocker.exceptions.DockerError) and e.status == 900)
            hint = " — is Docker running?" if is_connectivity_error else ""
            raise SandboxException(
                f"Failed to {operation}{hint} ({e})",
                status_code=502,
            ) from e

    @staticmethod
    def _parse_byte_size(size: str) -> int:
        size = size.strip().lower()
        if not size:
            return 0
        size = size.removesuffix("b")
        multipliers = {"k": 1024, "m": 1024**2, "g": 1024**3}
        if size[-1] in multipliers:
            return int(size[:-1]) * multipliers[size[-1]]
        return int(size)

    async def _get_container(self, sandbox_id: str) -> Any:
        # Reconnect if uncached; restart if the container has exited.
        if sandbox_id not in self._containers:
            connected = await self.connect_sandbox(sandbox_id)
            if not connected:
                raise SandboxException(f"Container {sandbox_id} not found")

        container = self._containers[sandbox_id]
        info = await container.show()
        if info["State"]["Status"] != DOCKER_STATUS_RUNNING:
            await container.start()
        return container

    async def _ensure_network(self, docker: aiodocker.Docker) -> None:
        # Desktop has no entrypoint.sh to create the network up front.
        try:
            await docker.networks.get(self.config.network)
            return
        except aiodocker.exceptions.DockerError as e:
            if e.status != 404:
                raise
        try:
            await docker.networks.create(
                {"Name": self.config.network, "CheckDuplicate": True}
            )
        except aiodocker.exceptions.DockerError as e:
            # 409: a concurrent sandbox creation won the race.
            if e.status != 409:
                raise

    async def _create_container(
        self,
        sandbox_id: str,
        workspace_path: str | None = None,
    ) -> Any:
        docker = await self._get_docker()
        await self._ensure_network(docker)

        host_config: dict[str, Any] = {
            "NetworkMode": self.config.network,
            "SecurityOpt": ["no-new-privileges=false"],
        }

        if self.config.mem_limit:
            host_config["Memory"] = self._parse_byte_size(self.config.mem_limit)
        if self.config.cpu_period > 0:
            host_config["CpuPeriod"] = self.config.cpu_period
        if self.config.cpu_quota > 0:
            host_config["CpuQuota"] = self.config.cpu_quota
        if self.config.pids_limit > 0:
            host_config["PidsLimit"] = self.config.pids_limit

        workspace_mount_dir = f"{self.config.user_home}/workspace"
        if workspace_path:
            workspace_dir = Path(workspace_path).expanduser().resolve()
            host_config["Binds"] = [f"{workspace_dir}:{workspace_mount_dir}"]

        config: dict[str, Any] = {
            "Image": self.config.image,
            "Cmd": ["/bin/bash"],
            "Hostname": "sandbox",
            "User": "user",
            "WorkingDir": self.config.user_home,
            "OpenStdin": True,
            "Tty": True,
            "Env": [
                f"TERM={TERMINAL_TYPE}",
                f"HOME={self.config.user_home}",
                "USER=user",
            ],
            "HostConfig": host_config,
        }

        container_name = f"{DOCKER_SANDBOX_CONTAINER_PREFIX}{sandbox_id}"
        container = await docker.containers.create_or_replace(container_name, config)
        await container.start()
        return container

    async def create_sandbox(self, workspace_path: str | None = None) -> str:
        async with self._docker_operation("create Docker sandbox"):
            sandbox_id = str(uuid.uuid4())[:12]
            container = await self._create_container(
                sandbox_id, workspace_path=workspace_path
            )
            if workspace_path:
                await self._fix_workspace_ownership(container, workspace_path)
            await self._warn_on_acp_manifest_mismatch(container)
            self._containers[sandbox_id] = container
            return sandbox_id

    async def _warn_on_acp_manifest_mismatch(self, container: Any) -> None:
        if not DOCKER_ACP_MANIFEST_PATH.is_file():
            return
        backend = self._parse_acp_manifest(DOCKER_ACP_MANIFEST_PATH.read_text())
        try:
            exec_obj = await container.exec(cmd=["cat", str(DOCKER_ACP_MANIFEST_PATH)])
            exit_code, output = await self._collect_exec_output(exec_obj)
        except (
            aiodocker.exceptions.DockerError,
            aiohttp.ClientError,
            asyncio.TimeoutError,
        ) as e:
            logger.warning("Failed to read the sandbox ACP provider manifest: %s", e)
            return
        sandbox = self._parse_acp_manifest(output) if exit_code == 0 else {}
        differing = [
            f"{key} backend={backend.get(key, 'missing')} "
            f"sandbox={sandbox.get(key, 'missing')}"
            for key in sorted(backend.keys() | sandbox.keys())
            if backend.get(key) != sandbox.get(key)
        ]
        if differing:
            logger.warning(
                "Sandbox image %s ACP provider pins differ from the backend: %s",
                self.config.image,
                ", ".join(differing),
            )

    @staticmethod
    def _parse_acp_manifest(text: str) -> dict[str, str]:
        manifest: dict[str, str] = {}
        for line in text.splitlines():
            key, _, value = line.partition("=")
            if key.strip():
                manifest[key.strip()] = value.strip()
        return manifest

    async def _fix_workspace_ownership(
        self, container: Any, workspace_path: str
    ) -> None:
        workspace_dir = Path(workspace_path).expanduser().resolve()
        storage_root = Path(get_settings().STORAGE_PATH).resolve()
        if not workspace_dir.is_relative_to(storage_root):
            return

        exec_obj = await container.exec(
            cmd=["chown", "-R", "1000:1000", self.workspace_root],
            user="root",
        )
        exit_code, output = await self._collect_exec_output(exec_obj)
        if exit_code != 0:
            logger.warning("Failed to set workspace ownership: %s", output)

    async def _get_container_by_id(self, sandbox_id: str) -> Any | None:
        # Daemon lookup when missing from the in-memory cache (e.g. after API restart).
        docker = await self._get_docker()
        try:
            return await docker.containers.get(
                f"{DOCKER_SANDBOX_CONTAINER_PREFIX}{sandbox_id}"
            )
        except aiodocker.exceptions.DockerError as e:
            if e.status == 404:
                return None
            raise

    async def connect_sandbox(self, sandbox_id: str) -> bool:
        async with self._docker_operation("connect to Docker sandbox"):
            if sandbox_id in self._containers:
                container = self._containers[sandbox_id]
                try:
                    info = await container.show()
                except aiodocker.exceptions.DockerError as e:
                    if e.status != 404:
                        raise
                    self._containers.pop(sandbox_id, None)
                else:
                    status: str = info.get("State", {}).get("Status", "")
                    if status == DOCKER_STATUS_RUNNING:
                        return True
                    self._containers.pop(sandbox_id, None)

            container = await self._get_container_by_id(sandbox_id)
            if container:
                self._containers[sandbox_id] = container
                return True

            return False

    async def delete_sandbox(self, sandbox_id: str) -> None:
        async with self._docker_operation("delete Docker sandbox"):
            container = self._containers.get(sandbox_id)

            if not container:
                container = await self._get_container_by_id(sandbox_id)
                if not container:
                    return

            try:
                try:
                    await container.stop(t=5)
                except aiodocker.exceptions.DockerError as e:
                    logger.warning(
                        "Failed to stop Docker sandbox %s: %s", sandbox_id, e
                    )
                await container.delete(force=True)
            finally:
                self._containers.pop(sandbox_id, None)

            logger.info("Successfully deleted Docker sandbox %s", sandbox_id)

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

    async def _drain_exec(self, exec_obj: Any, messages: list[Any]) -> int:
        stream = exec_obj.start()
        try:
            while True:
                msg = await stream.read_out()
                if msg is None:
                    break
                messages.append(msg)
        finally:
            try:
                await stream.close()
            except Exception:
                pass
        exec_info = await exec_obj.inspect()
        exit_code: int = exec_info.get("ExitCode", -1)
        return exit_code

    async def _collect_exec_output(self, exec_obj: Any) -> tuple[int, str]:
        messages: list[Any] = []
        exit_code = await self._drain_exec(exec_obj, messages)
        output = b"".join(msg.data for msg in messages)
        return exit_code, output.decode("utf-8", errors="replace")

    @staticmethod
    def _split_leader_pid(messages: list[Any]) -> tuple[int | None, bytes]:
        # The pid line opens stdout, but stderr frames can arrive ahead of it;
        # an exec that never reached the wrapper has no pid line.
        leader_pid: int | None = None
        seen_stdout = False
        output_parts: list[bytes] = []
        for msg in messages:
            data = msg.data
            if msg.stream == 1 and not seen_stdout:
                seen_stdout = True
                pid, newline, rest = data.partition(b"\n")
                if newline and pid.isdigit():
                    leader_pid, data = int(pid), rest
            output_parts.append(data)
        return leader_pid, b"".join(output_parts)

    async def _kill_process_group(self, container: Any, pgid: int) -> None:
        # As root so sudo'd members die too; bounded and best-effort so the
        # caller's TimeoutError is neither delayed nor replaced.
        with contextlib.suppress(
            asyncio.TimeoutError, aiodocker.exceptions.DockerError, aiohttp.ClientError
        ):
            async with asyncio.timeout(DOCKER_KILL_TIMEOUT):
                kill_exec = await container.exec(
                    cmd=["/bin/bash", "-c", f"kill -KILL -- -{pgid}"], user="root"
                )
                await self._collect_exec_output(kill_exec)

    async def execute_command(
        self,
        sandbox_id: str,
        command: str,
        envs: dict[str, str] | None = None,
        timeout: int = SANDBOX_DEFAULT_COMMAND_TIMEOUT,
        user_id: str = "",
    ) -> CommandResult:
        async with self._docker_operation(
            "execute Docker command", catch_timeout=False
        ):
            # aiodocker merges stdout/stderr, so stderr is always empty.
            container = await self._get_container(sandbox_id)
            env_list = [f"{k}={v}" for k, v in (envs or {}).items()]

            # Exec from the workspace root so relative cwd prefixes (e.g.
            # `cd '.worktrees/abc' && ...`) resolve against the project files,
            # not the user's home dir.
            exec_obj = await container.exec(
                cmd=["/bin/bash", "-c", DOCKER_COMMAND_WRAPPER, "bash", command],
                environment=env_list,
                workdir=self.workspace_root,
            )

            messages: list[Any] = []
            try:
                exit_code = await asyncio.wait_for(
                    self._drain_exec(exec_obj, messages),
                    timeout=timeout,
                )
            except asyncio.TimeoutError:
                # Closing the stream leaves the process running.
                leader_pid, _ = self._split_leader_pid(messages)
                if leader_pid is not None:
                    await self._kill_process_group(container, leader_pid)
                raise TimeoutError(f"Command execution timed out after {timeout}s")

            _, output = self._split_leader_pid(messages)
            return CommandResult(
                stdout=output.decode("utf-8", errors="replace"),
                stderr="",
                exit_code=exit_code,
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
        cmd: list[str] = ["docker", "exec", "-i", "-u", "user"]
        if cwd is not None:
            cmd.extend(["-w", cwd])
        for key, value in {**sandbox_env, **runtime_env}.items():
            cmd.extend(["-e", f"{key}={value}"])
        cmd.append(f"{DOCKER_SANDBOX_CONTAINER_PREFIX}{sandbox_id}")
        if as_agent:
            # Run through bash login shell so .bashrc env vars are available
            cmd.extend(["bash", "-lc", "exec " + shlex.join(command)])
        else:
            cmd.extend(command)
        # New process group so close() can killpg without hitting the backend's
        # own group (the docker CLI has no host-side descendants, but teardown
        # signals the group unconditionally).
        return await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=limit,
            start_new_session=True,
        )

    @staticmethod
    def _build_file_tar(filename: str, content_bytes: bytes) -> bytes:
        # put_archive needs a tar; uid/gid 1000 is the sandbox user.
        tar_stream = io.BytesIO()
        with tarfile.open(fileobj=tar_stream, mode="w") as tar:
            info = tarfile.TarInfo(name=filename)
            info.size = len(content_bytes)
            info.uid = 1000
            info.gid = 1000
            tar.addfile(info, io.BytesIO(content_bytes))
        tar_stream.seek(0)
        return tar_stream.read()

    async def write_file(
        self,
        sandbox_id: str,
        path: str,
        content: str | bytes,
    ) -> None:
        async with self._docker_operation("write file in Docker sandbox"):
            container = await self._get_container(sandbox_id)
            normalized_path = self.resolve_workspace_path(path)
            content_bytes = (
                content.encode("utf-8") if isinstance(content, str) else content
            )

            parent_dir = str(Path(normalized_path).parent)
            mkdir_exec = await container.exec(
                cmd=["mkdir", "-p", parent_dir],
            )
            mkdir_exit_code, mkdir_output = await self._collect_exec_output(mkdir_exec)
            if mkdir_exit_code != 0:
                raise SandboxException(
                    f"Failed to create directory {parent_dir}: {mkdir_output}"
                )
            tar = self._build_file_tar(Path(normalized_path).name, content_bytes)
            await container.put_archive(parent_dir, tar)

    async def copy_file(self, sandbox_id: str, source: Path, path: str) -> None:
        async with self._docker_operation("copy file into Docker sandbox"):
            await self._get_container(sandbox_id)
            target = self.resolve_workspace_path(path)
            with source.open("rb") as file:
                process = await self.spawn_process(
                    sandbox_id,
                    [
                        "sh",
                        "-c",
                        DOCKER_COPY_FILE_SCRIPT,
                        "sh",
                        f"{target}.{uuid.uuid4().hex}.part",
                        target,
                        str(os.fstat(file.fileno()).st_size),
                    ],
                    cwd=None,
                    sandbox_env={},
                    runtime_env={},
                    user_id="",
                    limit=DOCKER_READ_STDERR_MAX_BYTES,
                    as_agent=False,
                )
                assert process.stdin is not None
                try:
                    with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                        while chunk := await asyncio.to_thread(
                            file.read, DOCKER_COPY_CHUNK_SIZE
                        ):
                            process.stdin.write(chunk)
                            await process.stdin.drain()
                    _, stderr = await process.communicate()
                finally:
                    if process.returncode is None:
                        process.kill()
                        await process.wait()
            if process.returncode != 0:
                error = stderr.decode("utf-8", errors="replace").strip()
                raise SandboxException(f"Cannot copy {path}: {error}")

    async def write_temp_file(self, sandbox_id: str, content: str) -> str:
        async with self._docker_operation("write temporary file in Docker sandbox"):
            # /tmp always exists and is world-writable, so no mkdir is needed.
            container = await self._get_container(sandbox_id)
            filename = f"agentrove-codex-{uuid.uuid4().hex}.md"
            tar = self._build_file_tar(filename, content.encode("utf-8"))
            await container.put_archive("/tmp", tar)
            return posixpath.join("/tmp", filename)

    async def write_tmp_file(self, sandbox_id: str, name: str, content: bytes) -> None:
        async with self._docker_operation("write file in Docker sandbox"):
            container = await self._get_container(sandbox_id)
            await container.put_archive("/tmp", self._build_file_tar(name, content))

    async def _run_read_exec(
        self,
        sandbox_id: str,
        cmd: list[str],
        path: str,
        max_stdout: int,
    ) -> tuple[int | None, bytes, str]:
        # Exec runs as the container's sandbox user, so permissions match what
        # the agent sees; get_archive would read as root. Once stdout passes
        # max_stdout reading stops and the exit code is None: a still-running
        # exec has none. stderr past its cap is dropped but still read, so
        # stdout and the exit code arrive.
        async with self._docker_operation("read file from Docker sandbox"):
            container = await self._get_container(sandbox_id)
            exec_obj = await container.exec(cmd=cmd)
            stdout: list[bytes] = []
            stderr = bytearray()
            stdout_size = 0
            stream = exec_obj.start()
            try:
                async with asyncio.timeout(DOCKER_READ_TIMEOUT):
                    while (msg := await stream.read_out()) is not None:
                        if msg.stream != 1:
                            room = DOCKER_READ_STDERR_MAX_BYTES - len(stderr)
                            if room > 0:
                                stderr += msg.data[:room]
                            continue
                        stdout.append(msg.data)
                        stdout_size += len(msg.data)
                        if stdout_size > max_stdout:
                            break
            except asyncio.TimeoutError:
                raise SandboxException(
                    f"Cannot read {path}: timed out after {DOCKER_READ_TIMEOUT}s"
                ) from None
            finally:
                await stream.close()
            exit_code = None
            if stdout_size <= max_stdout:
                exit_code = (await exec_obj.inspect()).get("ExitCode", -1)
        error = stderr.decode("utf-8", errors="replace").strip()
        return exit_code, b"".join(stdout), error

    async def read_file(
        self,
        sandbox_id: str,
        path: str,
    ) -> FileContent:
        exit_code, content_bytes, error = await self._run_read_exec(
            sandbox_id,
            [
                "/bin/bash",
                "-c",
                DOCKER_READ_FILE_SCRIPT,
                "bash",
                self.resolve_workspace_path(path),
                self.workspace_root,
            ],
            path,
            max_stdout=DOCKER_READ_FILE_MAX_BYTES,
        )
        if exit_code is None:
            raise SandboxException(
                f"Cannot read {path}: file is larger than "
                f"{DOCKER_READ_FILE_MAX_BYTES // (1024 * 1024)} MiB"
            )
        if exit_code != 0:
            raise SandboxException(f"Cannot read {path}: {error}")
        content, is_binary = self.encode_file_content(path, content_bytes)
        return FileContent(path=path, content=content, type="file", is_binary=is_binary)

    async def read_file_bytes(
        self, sandbox_id: str, path: str, max_bytes: int
    ) -> bytes:
        exit_code, stdout, error = await self._run_read_exec(
            sandbox_id,
            ["head", "-c", str(max_bytes), "--", path],
            path,
            max_stdout=max_bytes,
        )
        if exit_code is None:
            return stdout[:max_bytes]
        if exit_code != 0:
            raise SandboxException(f"Cannot read {path}: {error}")
        return stdout

    async def read_outside_file(
        self, sandbox_id: str, path: str, max_bytes: int
    ) -> bytes:
        exit_code, stdout, error = await self._run_read_exec(
            sandbox_id,
            [
                "/usr/bin/python3",
                "-I",
                "-c",
                DOCKER_READ_OUTSIDE_SCRIPT,
                path,
                str(max_bytes),
            ],
            path,
            max_stdout=max_bytes,
        )
        if exit_code is None:
            raise OutsideFileError("too_large")
        if exit_code == 0:
            return stdout
        if kind := DOCKER_OUTSIDE_FILE_EXIT_KINDS.get(exit_code):
            raise OutsideFileError(kind)
        raise SandboxException(f"Cannot read {path}: {error}")

    @asynccontextmanager
    async def stream_outside_file(
        self, sandbox_id: str, path: str, timeout: float
    ) -> AsyncIterator[tuple[int, AsyncIterator[bytes]]]:
        async with self._docker_operation("read file from Docker sandbox"):
            await self._get_container(sandbox_id)
            process = await self.spawn_process(
                sandbox_id,
                [
                    "/usr/bin/python3",
                    "-I",
                    "-c",
                    DOCKER_STREAM_OUTSIDE_SCRIPT,
                    path,
                    str(math.ceil(timeout)),
                ],
                cwd=None,
                sandbox_env={},
                runtime_env={},
                user_id="",
                limit=DOCKER_COPY_CHUNK_SIZE,
                as_agent=False,
            )
            assert process.stdout is not None
            try:
                size = (await process.stdout.readline()).strip()
                if not size.isdigit():
                    _, stderr = await process.communicate()
                    kind = DOCKER_OUTSIDE_FILE_EXIT_KINDS.get(process.returncode or 0)
                    if kind:
                        raise OutsideFileError(kind)
                    error = stderr.decode("utf-8", errors="replace").strip()
                    raise SandboxException(f"Cannot read {path}: {error}")
                yield int(size), self._read_process(process, path)
            finally:
                if process.returncode is None:
                    process.kill()
                    # wait() never returns while unread output keeps stdout paused.
                    await process.communicate()

    @staticmethod
    async def _read_process(
        process: asyncio.subprocess.Process, path: str
    ) -> AsyncIterator[bytes]:
        assert process.stdin is not None and process.stdout is not None
        process.stdin.write(b"1")
        process.stdin.close()
        while chunk := await process.stdout.read(DOCKER_COPY_CHUNK_SIZE):
            yield chunk
        _, stderr = await process.communicate()
        if process.returncode != 0:
            error = stderr.decode("utf-8", errors="replace").strip()
            raise SandboxException(f"Cannot read {path}: {error}")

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
        async with self._docker_operation("create Docker terminal"):
            # tmux for reconnect persistence; bare bash if missing. user_id unused (fixed container HOME).
            container = await self._get_container(sandbox_id)
            session_id = str(uuid.uuid4())

            cmd = [
                "bash",
                "-c",
                self.build_pty_shell_command(tmux_session, "bash"),
            ]

            # Root terminals keep $HOME as the start dir (dotfiles, existing
            # behavior); worktree terminals must start inside the worktree.
            workdir = self.resolve_workspace_path(cwd) if cwd else self.config.user_home
            exec_obj = await container.exec(
                cmd=cmd,
                stdin=True,
                tty=True,
                environment={"TERM": TERMINAL_TYPE},
                workdir=workdir,
            )
            stream = exec_obj.start()
            # aiodocker creates the stream lazily — _init() opens the actual
            # WebSocket to the Docker daemon. No public API exists for this.
            await stream._init()

            reader_task = asyncio.create_task(
                self._pty_reader(stream, on_data, on_exit)
            )
            self.register_pty_session(
                sandbox_id,
                session_id,
                {
                    "exec": exec_obj,
                    "stream": stream,
                    "reader_task": reader_task,
                },
            )

            if rows > 0 and cols > 0:
                try:
                    await self.resize_pty(
                        sandbox_id, session_id, PtySize(rows=rows, cols=cols)
                    )
                except BaseException:
                    await self.kill_pty(sandbox_id, session_id)
                    raise

            return session_id

    async def _pty_reader(
        self,
        stream: Any,
        on_data: PtyDataCallbackType,
        on_exit: PtyExitCallbackType,
    ) -> None:
        try:
            while True:
                msg = await stream.read_out()
                if msg is None:
                    break
                await on_data(msg.data)
        except asyncio.CancelledError:
            return
        except Exception as e:
            # A dead exec stream (container restarted/removed) is also a
            # terminal condition — fall through to on_exit.
            logger.error("PTY reader error: %s", e)
        on_exit()

    async def send_pty_input(
        self,
        sandbox_id: str,
        pty_id: str,
        data: bytes,
    ) -> None:
        async with self._docker_operation("send Docker terminal input"):
            session = self.get_pty_session(sandbox_id, pty_id)
            if not session:
                return

            await session["stream"].write_in(data)

    async def resize_pty(
        self,
        sandbox_id: str,
        pty_id: str,
        size: PtySize,
    ) -> None:
        async with self._docker_operation("resize Docker terminal"):
            # Docker rejects zero dimensions — clamp to at least 1.
            session = self.get_pty_session(sandbox_id, pty_id)
            if not session:
                return

            await session["exec"].resize(h=max(size.rows, 1), w=max(size.cols, 1))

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
            try:
                await reader_task
            except asyncio.CancelledError:
                pass
        finally:
            try:
                await session["stream"].close()
            except Exception:
                pass
            self.cleanup_pty_session_tracking(sandbox_id, pty_id)

    async def cleanup(self) -> None:
        await super().cleanup()
        if self._docker:
            await self._docker.close()
            self._docker = None
