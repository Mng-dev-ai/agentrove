import sys
import time


def _mark(phase: str) -> None:
    print(f"[startup] {int(time.time() * 1000)} {phase}", file=sys.stderr, flush=True)


_mark("py_start")

import gc  # noqa: E402
import importlib  # noqa: E402
import os  # noqa: E402
from pathlib import Path  # noqa: E402
from urllib.parse import urlparse  # noqa: E402

# Boot allocates hundreds of thousands of long-lived objects that collections
# would only re-scan; they are frozen once the app is imported.
gc.disable()

import uvicorn  # noqa: E402
from migrate import check_and_run_migrations  # noqa: E402

_mark("py_imported")


def _load_desktop_env() -> None:
    # Load <data_dir>/.env.desktop into the environment before the app reads settings.
    # data_dir is the parent of STORAGE_PATH (set by desktop.rs); inline env still wins.
    storage = os.environ.get("STORAGE_PATH")
    if not storage:
        return
    env_file = Path(storage).parent / ".env.desktop"
    if not env_file.is_file():
        return
    for line in env_file.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip())


def main() -> None:
    os.environ.setdefault("DESKTOP_MODE", "true")
    _load_desktop_env()
    os.chdir(Path(__file__).resolve().parent)
    check_and_run_migrations()
    _mark("py_migrated")
    importlib.import_module("app.main")
    _mark("py_app_imported")
    gc.freeze()
    gc.enable()

    base_url = os.environ.get("BASE_URL", "http://127.0.0.1:8081")
    parsed = urlparse(base_url)
    port = parsed.port or 8081

    uvicorn.run(
        "app.main:app",
        host="127.0.0.1",
        port=port,
        workers=1,
        log_level="info",
        proxy_headers=False,
    )


if __name__ == "__main__":
    main()
