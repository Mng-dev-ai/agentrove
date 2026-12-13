from __future__ import annotations

import asyncio
import base64
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

# Speaks the worker.cjs stdio protocol and appends every request it receives,
# plus the steps of held actions, to FAKE_BROWSER_LOG. Run with `install`, it is
# the Chromium installer the worker names, creating FAKE_BROWSER_CHROMIUM once
# FAKE_BROWSER_GATE exists, or failing when FAKE_BROWSER_INSTALL_FAILS is set.
# With FAKE_BROWSER_PLAYWRIGHT_MISSING set, its hello reports playwright_missing.
# With FAKE_BROWSER_HOLD_START set, start answers once FAKE_BROWSER_GATE exists.
# release reports another chat's tab when FAKE_BROWSER_OTHERS is set, and with
# FAKE_BROWSER_HOLD_RELEASE set answers once FAKE_BROWSER_GATE exists or it is
# cancelled, as the real worker ignores a cancel of release.
# With FAKE_BROWSER_SCALED set, its frames carry "scaled": true.
LOG_PATH = Path(os.environ["FAKE_BROWSER_LOG"])
GATE_PATH = Path(os.environ["FAKE_BROWSER_GATE"])
CHROMIUM_PATH = os.environ.get("FAKE_BROWSER_CHROMIUM")
FRAME_COUNT = int(os.environ.get("FAKE_BROWSER_FRAMES", "0"))
CANCEL_DELAY_SECONDS = float(os.environ.get("FAKE_BROWSER_CANCEL_DELAY", "0"))
HOLD_START = bool(os.environ.get("FAKE_BROWSER_HOLD_START"))
HOLD_RELEASE = bool(os.environ.get("FAKE_BROWSER_HOLD_RELEASE"))
SCALED = bool(os.environ.get("FAKE_BROWSER_SCALED"))
LIVE_REFS = {"e1", "e2", "e3"}
VIEWPORT = {"width": 1280, "height": 800}


def write(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def log(entry: dict[str, Any]) -> None:
    with LOG_PATH.open("a") as file:
        file.write(json.dumps({**entry, "ts": time.time()}) + "\n")


class FakeBrowser:
    def __init__(self) -> None:
        self.url = "about:blank"
        self.aborted: dict[int, asyncio.Event] = {}

    def page_state(self) -> dict[str, Any]:
        return {
            "tab": "t1",
            "url": self.url,
            "title": "Fake",
            "tabs": [{"id": "t1", "url": self.url, "title": "Fake", "active": True}],
            "dialog": None,
        }

    def state(self) -> None:
        write(
            {
                "event": "state",
                **self.page_state(),
                "loading": False,
                "viewport": VIEWPORT,
            }
        )

    async def hold(self, request_id: int, step: str) -> bool:
        log({"step": step, "id": request_id})
        aborted = self.aborted.setdefault(request_id, asyncio.Event())
        while not GATE_PATH.exists() and not aborted.is_set():
            await asyncio.sleep(0.01)
        if aborted.is_set():
            await asyncio.sleep(CANCEL_DELAY_SECONDS)
            log({"step": "cancelled", "id": request_id})
            return False
        return True

    async def handle(self, request: dict[str, Any]) -> dict[str, Any]:
        op = request["op"]
        if op == "start":
            self.state()
            if HOLD_START:
                await self.hold(request["id"], "start")
            return {}
        if op == "screencast" and request["on"]:
            for index in range(1, FRAME_COUNT + 1):
                await asyncio.sleep(0.05)
                data = base64.b64encode(f"frame-{index}".encode()).decode()
                frame = {"event": "frame", "tab": "t1", "w": 1280, "h": 800}
                write({**frame, "data": data, **({"scaled": True} if SCALED else {})})
        if op == "navigate":
            self.url = request["url"]
            self.state()
        if op == "cancel":
            self.aborted.setdefault(request["target"], asyncio.Event()).set()
        if op == "act":
            return await self.act(request)
        if op == "cookies_add":
            return await self.add_cookies(request)
        if op == "tab" and request["action"] == "close" and "owner" in request:
            return {"tab": None}
        if op in ("navigate", "back", "tab", "dialog", "wait_for"):
            return {"tab": "t1"}
        if op == "release":
            if HOLD_RELEASE:
                await self.hold(request["id"], "release")
            return {"others": bool(os.environ.get("FAKE_BROWSER_OTHERS"))}
        if op == "snapshot" and request.get("tab", "t1") is None:
            empty = {"tab": None, "url": "", "title": "", "dialog": None}
            return {**empty, "tabs": self.page_state()["tabs"], "snapshot": None}
        if op == "snapshot":
            return {**self.page_state(), "snapshot": "- button [ref=e1]"}
        if op == "screenshot":
            data = base64.b64encode(b"\xff\xd8fake-jpeg").decode()
            return {
                **self.page_state(),
                "jpeg_b64": data,
                "width": 1280,
                "height": 800,
            }
        if op == "console":
            return {
                "entries": [
                    {"level": "log", "text": "hi", "url": self.url, "line": 1, "ts": 0}
                ]
            }
        return {}

    async def act(self, request: dict[str, Any]) -> dict[str, Any]:
        ref = request.get("ref")
        if ref is not None and ref not in LIVE_REFS and not ref.startswith("hold"):
            raise ActError(
                "stale_ref",
                f"Element ref {ref} is not on the current page. Take a new browser_snapshot.",
            )
        if ref is not None and ref.startswith("hold"):
            if not await self.hold(request["id"], request["kind"]):
                raise ActError("cancelled", "The action was cancelled.")
        return {"tab": "t1"}

    async def add_cookies(self, request: dict[str, Any]) -> dict[str, Any]:
        names = [cookie["name"] for cookie in request["cookies"]]
        if "fail" in names:
            raise ActError(
                "cookies_failed",
                "The browser could not apply the cookies; the import may be partial.",
            )
        if "hold" in names and not await self.hold(request["id"], "cookies_add"):
            raise ActError("cancelled", "The action was cancelled.")
        return {"stored": len(names), "dropped": []}

    async def run(self, request: dict[str, Any]) -> None:
        try:
            write(
                {"id": request["id"], "ok": True, "result": await self.handle(request)}
            )
        except ActError as error:
            write(
                {
                    "id": request["id"],
                    "ok": False,
                    "error": {"code": error.code, "message": str(error)},
                }
            )
        if request["op"] == "close":
            os._exit(0)


class ActError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def install() -> None:
    log({"installer": sys.argv[1:], "pid": os.getpid()})
    print("|■■■■■■■■■■■■■■■■■■■■| 50% of 1 MiB", flush=True)
    if os.environ.get("FAKE_BROWSER_INSTALL_FAILS"):
        print("Error: Download failed: server returned code 503", flush=True)
        sys.exit(1)
    while not GATE_PATH.exists():
        time.sleep(0.01)
    assert CHROMIUM_PATH is not None
    Path(CHROMIUM_PATH).touch()


async def main() -> None:
    if os.environ.get("FAKE_BROWSER_PLAYWRIGHT_MISSING"):
        write({"event": "hello", "error": "playwright_missing"})
        return
    write(
        {
            "event": "hello",
            "chromium_installed": CHROMIUM_PATH is None or Path(CHROMIUM_PATH).exists(),
            "installer": __file__,
        }
    )
    browser = FakeBrowser()
    reader = asyncio.StreamReader()
    loop = asyncio.get_running_loop()
    await loop.connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin
    )
    tasks = set()
    while line := await reader.readline():
        request = json.loads(line)
        log(request)
        task = asyncio.create_task(browser.run(request))
        tasks.add(task)
        task.add_done_callback(tasks.discard)


if sys.argv[1:2] == ["install"]:
    install()
else:
    asyncio.run(main())
