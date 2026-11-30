import os
import pwd
import re
import shutil
import socket
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from app.constants import SANDBOX_HOME_DIR
from app.core.config import get_settings
from app.services.browser.control import BrowserError
from app.services.exceptions import SandboxException
from app.services.sandbox_providers import SandboxProvider, SandboxProviderType
from app.services.sandbox_providers.docker_provider import (
    DOCKER_SANDBOX_CONTAINER_PREFIX,
    LocalDockerProvider,
)

settings = get_settings()

WORKER_SCRIPT = Path(__file__).with_name("worker.cjs")
DOCKER_RUNTIME_DIR = "/opt/agentrove-browser"
DOCKER_WORKER_NAME = "agentrove-browser-worker.cjs"
DOCKER_WORKER_PATH = f"/tmp/{DOCKER_WORKER_NAME}"
DOCKER_PROFILE_DIR = f"{SANDBOX_HOME_DIR}/.cache/agentrove-browser"
RUNTIME_MISSING_MESSAGES = {
    SandboxProviderType.HOST: "The browser runtime isn't installed on this machine.",
    SandboxProviderType.DOCKER: (
        "This workspace's container was created before Docker workspaces had a "
        "browser. Recreate the workspace to use it."
    ),
}
BROWSER_USER = "appuser"
LOCK_FILES = ("SingletonLock", "SingletonSocket", "SingletonCookie")
SCHEME_PREFIX = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.-]*):(//)?")
INSTALL_ARGS = ("install", "chromium", "--no-shell")


def _browser_user() -> pwd.struct_passwd | None:
    if os.geteuid() != 0:
        return None
    try:
        return pwd.getpwnam(BROWSER_USER)
    except KeyError:
        raise BrowserError(
            "browser_unavailable",
            "Agentrove runs as root and has no non-root account to start the "
            "browser as.",
        ) from None


def spawn_command(provider: SandboxProviderType, sandbox_id: str) -> list[str]:
    if provider == SandboxProviderType.DOCKER:
        return [
            "docker",
            "exec",
            "-i",
            "-u",
            "user",
            "-e",
            f"NODE_PATH={DOCKER_RUNTIME_DIR}/node_modules",
            "-e",
            f"PLAYWRIGHT_BROWSERS_PATH={DOCKER_RUNTIME_DIR}/ms-playwright",
            f"{DOCKER_SANDBOX_CONTAINER_PREFIX}{sandbox_id}",
            "node",
            DOCKER_WORKER_PATH,
        ]
    prefix = ["gosu", BROWSER_USER] if _browser_user() is not None else []
    node = shutil.which("node")
    if node is None:
        raise BrowserError(
            "browser_unavailable", "Node.js isn't available to start the browser."
        )
    return [*prefix, node, str(WORKER_SCRIPT)]


def install_command(worker_command: list[str], installer: str) -> list[str]:
    return [*worker_command[:-1], installer, *INSTALL_ARGS]


def worker_env() -> dict[str, str] | None:
    if not settings.DESKTOP_MODE:
        return None
    browsers = Path(settings.STORAGE_PATH) / "caches" / "ms-playwright"
    return {**os.environ, "PLAYWRIGHT_BROWSERS_PATH": str(browsers)}


def profile_path(sandbox_id: str) -> Path:
    return Path(settings.STORAGE_PATH) / "browser-profiles" / sandbox_id


def profile_dir(sandbox_id: str) -> Path:
    path = profile_path(sandbox_id)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    user = _browser_user()
    if user is not None:
        os.chown(path, user.pw_uid, user.pw_gid)
    return path


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # PID 1 in the API container doesn't reap orphans, so a dead Chromium
    # lingers as a zombie that kill(0) still finds.
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return True
    return stat.rpartition(")")[2].split()[0] != "Z"


def clear_stale_lock(profile: Path) -> None:
    try:
        host, _, pid = os.readlink(profile / "SingletonLock").rpartition("-")
    except OSError:
        host, pid = "", ""
    if host == socket.gethostname() and pid.isdigit() and _pid_alive(int(pid)):
        raise BrowserError(
            "browser_in_use",
            "This workspace's browser profile is still in use by another process.",
        )
    for name in LOCK_FILES:
        with suppress(FileNotFoundError):
            (profile / name).unlink()


async def prepare_launch(provider: SandboxProviderType, sandbox_id: str) -> str:
    if provider == SandboxProviderType.HOST:
        profile = profile_dir(sandbox_id)
        clear_stale_lock(profile)
        return str(profile)
    docker = SandboxProvider.create_provider(provider)
    assert isinstance(docker, LocalDockerProvider)
    try:
        await docker.write_tmp_file(
            sandbox_id, DOCKER_WORKER_NAME, WORKER_SCRIPT.read_bytes()
        )
    except SandboxException as error:
        raise BrowserError("browser_unavailable", str(error)) from None
    finally:
        await docker.cleanup()
    return DOCKER_PROFILE_DIR


def validate_url(url: str) -> str:
    url = url.strip()
    if url == "about:blank":
        return url
    blocked = BrowserError("navigation_blocked", f"Navigation to {url!r} is blocked.")
    match = SCHEME_PREFIX.match(url)
    if match is None or (not match.group(2) and url[match.end() :][:1].isdigit()):
        url = f"http://{url}"
    elif not match.group(2):
        raise blocked
    try:
        parts = urlsplit(url)
        allowed = (
            parts.scheme in ("http", "https")
            and parts.port != 0
            and parts.hostname is not None
        )
    except ValueError:
        allowed = False
    if not allowed:
        raise blocked
    return url
