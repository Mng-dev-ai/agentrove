import ipaddress
import os
import pwd
import re
import shutil
import socket
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from app.core.config import get_settings
from app.services.browser.control import BrowserError
from app.services.sandbox_providers import SandboxProviderType

settings = get_settings()

WORKER_SCRIPT = Path(__file__).with_name("worker.cjs")
BROWSER_USER = "appuser"
LOCK_FILES = ("SingletonLock", "SingletonSocket", "SingletonCookie")
BLOCKED_HOSTS = frozenset(
    {ipaddress.ip_address("169.254.169.254"), ipaddress.ip_address("fd00:ec2::254")}
)
SCHEME_PREFIX = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.-]*):(//)?")
# Chromium parses hosts differently from urlsplit, so only canonical forms pass.
NONCANONICAL_URL = re.compile(r"[\x00-\x20\x7f\\]")
CANONICAL_AUTHORITY = re.compile(r"[A-Za-z0-9.:\[\]-]*")
NODE_MISSING_MESSAGE = "Node.js isn't available to start the browser."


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


def spawn_command(provider: SandboxProviderType) -> list[str]:
    if provider != SandboxProviderType.HOST:
        raise BrowserError(
            "unsupported_provider",
            "The workspace browser isn't available for Docker workspaces yet.",
        )
    prefix = ["gosu", BROWSER_USER] if _browser_user() is not None else []
    node = shutil.which("node")
    if node is None:
        raise BrowserError("browser_unavailable", NODE_MISSING_MESSAGE)
    return [*prefix, node, str(WORKER_SCRIPT)]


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


def _blocked_host(host: str) -> bool:
    host = host.rstrip(".")
    try:
        # inet_aton also reads the short, octal and hex IPv4 forms Chromium does.
        address = ipaddress.ip_address(socket.inet_ntoa(socket.inet_aton(host)))
    except OSError:
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address in BLOCKED_HOSTS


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
    if NONCANONICAL_URL.search(url):
        raise blocked
    try:
        parts = urlsplit(url)
        allowed = (
            parts.scheme in ("http", "https")
            and CANONICAL_AUTHORITY.fullmatch(parts.netloc) is not None
            and parts.port != 0
            and parts.hostname is not None
            and not _blocked_host(parts.hostname)
        )
    except ValueError:
        allowed = False
    if not allowed:
        raise blocked
    return url
