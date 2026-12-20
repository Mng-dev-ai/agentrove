import asyncio
import base64
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote

import pytest

from app.services.browser import launch
from app.services.browser.control import BrowserError
from app.services.browser.process import BrowserWorker
from app.services.sandbox_providers import SandboxProvider, SandboxProviderType

NODE = shutil.which("node")
PLAYWRIGHT_AVAILABLE = (
    NODE is not None
    and subprocess.run(
        [
            NODE,
            "-e",
            "try { require('playwright-core') } catch { require('playwright') }",
        ],
        capture_output=True,
    ).returncode
    == 0
)

pytestmark = pytest.mark.anyio


@dataclass
class RealWorker:
    worker: BrowserWorker
    process: asyncio.subprocess.Process
    profile: Path
    events: list[dict[str, Any]]

    async def open(self, html: str) -> str:
        url = "data:text/html," + quote(f"<!doctype html><title>Page</title>{html}")
        await self.worker.request({"op": "navigate", "url": url})
        await self.worker.request({"op": "wait_load", "timeout_ms": 5000})
        snapshot = await self.worker.request({"op": "snapshot"})
        return str(snapshot["snapshot"])

    async def click(self, ref: str, timeout: float | None = None) -> None:
        await self.worker.request(
            {"op": "act", "kind": "click", "ref": ref}, timeout=timeout
        )

    async def open_as(self, owner: str, title: str, html: str = "") -> str:
        url = "data:text/html," + quote(f"<!doctype html><title>{title}</title>{html}")
        reply = await self.worker.request(
            {"op": "navigate", "url": url, "owner": owner}
        )
        await self.worker.request(
            {"op": "wait_load", "timeout_ms": 5000, "owner": owner, "tab": reply["tab"]}
        )
        return str(reply["tab"])

    async def tabs_of(self, owner: str) -> list[str]:
        snapshot = await self.worker.request({"op": "snapshot", "owner": owner})
        return [tab["id"] for tab in snapshot["tabs"]]

    def frames(self) -> list[dict[str, Any]]:
        return [event for event in self.events if event["event"] == "frame"]

    async def send(self, inputs: list[dict[str, Any]], gap: float) -> None:
        for request in inputs:
            await self.worker.request(request)
            await asyncio.sleep(gap)

    async def frame_appears(
        self, since: int, shape: tuple[bool, tuple[int, int]]
    ) -> None:
        deadline = time.monotonic() + 5
        while shape not in map(frame_shape, self.frames()[since:]):
            assert time.monotonic() < deadline, set(map(frame_shape, self.frames()))
            await asyncio.sleep(0.05)

    async def state(self, predicate: Callable[[dict[str, Any]], bool]) -> None:
        deadline = time.monotonic() + 5
        while not (
            (states := [e for e in self.events if e["event"] == "state"])
            and predicate(states[-1])
        ):
            assert time.monotonic() < deadline, self.events
            await asyncio.sleep(0.05)


POPUP_OPENERS = [
    "<button onclick=\"window.open('about:blank')\">Open</button>",
    '<a href="about:blank" target=_blank rel=noopener>Open</a>',
]

ALERT_PAGE = (
    "<button onclick=\"alert('hi')\">Alert</button>"
    "<button onclick=\"document.title='clicked'\">Go</button>"
)

BUSY_PAGE = (
    "<script>setTimeout(() => {"
    " const end = Date.now() + 6000; while (Date.now() < end) {} }, 1000)</script>"
)

# Chromium's screencast often never sends a paint made in the task that stops an
# rAF animation, so the last paint waits 30 ms (inside the frame cap's interval).
ANIMATED_PAGE = (
    '<button onclick="stop()">Stop</button><canvas width=800 height=560></canvas>'
    "<script>const c = document.querySelector('canvas').getContext('2d');"
    "const image = c.createImageData(800, 560);"
    "const pixels = new Uint32Array(image.data.buffer); let on = true;"
    "function stop() { on = false; setTimeout(() =>"
    " { c.fillStyle = 'red'; c.fillRect(0, 0, 800, 560); }, 30); }"
    "(function paint() { if (!on) return;"
    " for (let i = 0; i < pixels.length; i++) pixels[i] = Math.random() * 2 ** 32;"
    " c.putImageData(image, 0, 0); requestAnimationFrame(paint); })();</script>"
)

LIGHT_ANIMATED_PAGE = (
    "<div id=dot style='position:absolute;width:20px;height:20px;background:red'>"
    "</div><script>let x = 0; (function step() { x = (x + 1) % 700;"
    " dot.style.left = x + 'px'; requestAnimationFrame(step); })();</script>"
)

TALL_PAGE = "<div style='height:20000px;background:linear-gradient(red,blue)'></div>"

# The alert opens once, after the page has scrolled well into the gesture.
SCROLL_ALERT_PAGE = TALL_PAGE + (
    "<script>let alerted = false; addEventListener('scroll', () => {"
    " if (!alerted && scrollY > 1500) { alerted = true; alert('far'); } });</script>"
)

WHEEL = {"op": "input", "kind": "wheel", "x": 100, "y": 100, "dx": 0, "dy": 100}

SIGNALS_PAGE = b"""<!doctype html><title>Signals</title>
<button onclick="window.open('/popup')">Popup</button>
<script>
const data = navigator.userAgentData;
data.getHighEntropyValues(['fullVersionList']).then(({fullVersionList}) =>
  fetch('/report', {method: 'POST', body: JSON.stringify({
    userAgent: navigator.userAgent,
    brands: data.brands.map((brand) => brand.brand),
    fullVersionList: fullVersionList.map((brand) => brand.brand),
    webdriver: navigator.webdriver,
  })}));
if (location.pathname === '/') new SharedWorker('/worker.js');
</script>"""

SIGNALS_WORKER = b"""fetch('/report', {method: 'POST', body: JSON.stringify({
  userAgent: navigator.userAgent,
})});"""


class SignalsHandler(BaseHTTPRequestHandler):
    reports: list[dict[str, Any]] = []

    def do_GET(self) -> None:
        worker = self.path == "/worker.js"
        self.send_response(200)
        self.send_header("Content-Type", "text/javascript" if worker else "text/html")
        self.end_headers()
        self.wfile.write(SIGNALS_WORKER if worker else SIGNALS_PAGE)

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.reports.append(
            {"path": self.headers["Referer"], "header": self.headers["User-Agent"]}
            | json.loads(body)
        )
        self.send_response(204)
        self.end_headers()

    def log_message(self, format: str, *args: Any) -> None:
        pass


def ref_of(snapshot: str, element: str) -> str:
    match = re.search(rf"{re.escape(element)}.*?\[ref=(\w+)\]", snapshot)
    assert match, snapshot
    return match.group(1)


def jpeg_size(data: bytes) -> tuple[int, int]:
    offset = 2
    while data[offset + 1] not in (0xC0, 0xC2):
        offset += 2 + int.from_bytes(data[offset + 2 : offset + 4])
    height = int.from_bytes(data[offset + 5 : offset + 7])
    return int.from_bytes(data[offset + 7 : offset + 9]), height


def frame_shape(frame: dict[str, Any]) -> tuple[bool, tuple[int, int]]:
    return frame.get("scaled", False), jpeg_size(base64.b64decode(frame["data"]))


def live_processes_using(profile: Path) -> list[int]:
    pids = []
    for cmdline in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            if str(profile).encode() in cmdline.read_bytes():
                pids.append(int(cmdline.parent.name))
        except OSError:
            continue
    return pids


@pytest.fixture
async def real_worker(
    anyio_backend: str, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[RealWorker]:
    if not PLAYWRIGHT_AVAILABLE:
        if os.environ.get("CI"):
            pytest.fail("node can't load Playwright: CI must run the browser worker")
        pytest.skip("needs node and Playwright on this machine")
    # The worker may run as appuser, so the profile must sit under a directory
    # that account can traverse; pytest's tmp_path is private to root.
    storage = Path(tempfile.mkdtemp(prefix="agentrove-browser-"))
    storage.chmod(0o755)
    monkeypatch.setattr(launch.settings, "STORAGE_PATH", str(storage))
    profile = launch.profile_dir("real-worker")
    events: list[dict[str, Any]] = []
    worker = await BrowserWorker.spawn(
        SandboxProvider.create_provider(SandboxProviderType.HOST, str(storage)),
        "real-worker",
        launch.spawn_command(SandboxProviderType.HOST),
        env={},
        runtime_missing_message=launch.RUNTIME_MISSING_MESSAGES[
            SandboxProviderType.HOST
        ],
        on_event=lambda _worker, event: events.append(event),
        on_exit=lambda _worker: None,
    )
    await worker.request(
        {
            "op": "start",
            "profile_dir": str(profile),
            "viewport": {"width": 800, "height": 600},
            "chromium_sandbox": True,
        },
        timeout=60,
    )
    yield RealWorker(worker, worker._process, profile, events)
    await worker.close()
    shutil.rmtree(storage, ignore_errors=True)


async def test_stale_ref_fails_fast(real_worker: RealWorker) -> None:
    await real_worker.open("<button>Go</button>")

    started = time.monotonic()
    with pytest.raises(BrowserError) as error:
        await real_worker.worker.request({"op": "act", "kind": "click", "ref": "e99"})

    assert error.value.code == "stale_ref"
    assert time.monotonic() - started < 1


async def test_cancel_aborts_a_pending_click(real_worker: RealWorker) -> None:
    snapshot = await real_worker.open(
        "<button id=b disabled onclick=\"document.title='clicked'\">Go</button>"
        "<script>setTimeout(() => { b.disabled = false }, 1500)</script>"
    )
    request_id, reply = real_worker.worker.submit(
        {"op": "act", "kind": "click", "ref": ref_of(snapshot, 'button "Go"')}
    )
    await asyncio.sleep(0.3)

    await real_worker.worker.request({"op": "cancel", "target": request_id})
    with pytest.raises(BrowserError) as error:
        await reply
    await asyncio.sleep(1.7)
    after = await real_worker.worker.request({"op": "snapshot"})

    assert error.value.code == "cancelled"
    assert after["title"] == "Page"


async def test_a_popup_becomes_the_active_tab(real_worker: RealWorker) -> None:
    snapshot = await real_worker.open(
        "<button onclick=\"window.open('about:blank')\">Open</button>"
    )

    await real_worker.worker.request(
        {"op": "act", "kind": "click", "ref": ref_of(snapshot, 'button "Open"')}
    )
    deadline = time.monotonic() + 5
    while not any(
        len(e["tabs"]) == 2 and e["tab"] == e["tabs"][1]["id"]
        for e in real_worker.events
        if e["event"] == "state"
    ):
        assert time.monotonic() < deadline, real_worker.events
        await asyncio.sleep(0.05)
    popup = await real_worker.worker.request({"op": "snapshot"})

    assert popup["url"] == "about:blank"


async def test_closing_the_last_tab_opens_a_blank_one(
    real_worker: RealWorker,
) -> None:
    closed = (await real_worker.worker.request({"op": "snapshot"}))["tab"]

    await real_worker.worker.request({"op": "tab", "action": "close", "tab": closed})
    after = await real_worker.worker.request({"op": "snapshot"})

    assert after["url"] == "about:blank"
    assert [(t["id"] == after["tab"], t["active"]) for t in after["tabs"]] == [
        (True, True)
    ]
    assert after["tab"] != closed


async def test_a_crashed_tab_is_closed(real_worker: RealWorker) -> None:
    crashed = (await real_worker.worker.request({"op": "snapshot"}))["tab"]

    for pid in live_processes_using(real_worker.profile):
        if b"--type=renderer" in Path(f"/proc/{pid}/cmdline").read_bytes():
            os.kill(pid, signal.SIGKILL)
    await real_worker.state(lambda s: crashed not in [t["id"] for t in s["tabs"]])
    snapshot = await real_worker.open("<button>Go</button>")

    assert 'button "Go"' in snapshot


async def test_select_sets_the_value(real_worker: RealWorker) -> None:
    snapshot = await real_worker.open(
        '<select onchange="document.title = this.value">'
        "<option value=a>Apple</option><option value=b>Banana</option></select>"
    )

    await real_worker.worker.request(
        {
            "op": "act",
            "kind": "select",
            "ref": ref_of(snapshot, "combobox"),
            "values": ["Banana"],
        }
    )
    after = await real_worker.worker.request({"op": "snapshot"})

    assert after["title"] == "b"


async def test_closing_stdin_ends_the_worker_and_chromium(
    real_worker: RealWorker,
) -> None:
    assert live_processes_using(real_worker.profile)
    assert real_worker.process.stdin is not None

    real_worker.process.stdin.close()
    await asyncio.wait_for(real_worker.process.wait(), 5)

    assert live_processes_using(real_worker.profile) == []


async def test_ops_on_a_page_with_an_open_dialog_fail_fast(
    real_worker: RealWorker,
) -> None:
    snapshot = await real_worker.open(ALERT_PAGE)
    go = ref_of(snapshot, 'button "Go"')
    await real_worker.click(ref_of(snapshot, 'button "Alert"'))

    errors = []
    for op in (
        {"op": "act", "kind": "click", "ref": go},
        {"op": "navigate", "url": "about:blank"},
        {"op": "wait_for", "text": "never", "timeout_ms": 5000},
    ):
        with pytest.raises(BrowserError) as error:
            await real_worker.worker.request(op, timeout=1)
        errors.append(error.value.code)
    await real_worker.worker.request(
        {"op": "viewport", "width": 700, "height": 500}, timeout=1
    )
    await real_worker.worker.request({"op": "dialog", "accept": True})
    await real_worker.click(go)
    after = await real_worker.worker.request({"op": "snapshot"})

    assert errors == ["dialog_open"] * 3
    assert after["title"] == "clicked"


async def test_dialog_state_follows_the_active_tab(real_worker: RealWorker) -> None:
    snapshot = await real_worker.open(ALERT_PAGE)
    await real_worker.click(ref_of(snapshot, 'button "Alert"'))
    await real_worker.state(lambda state: state["dialog"] is not None)
    [first] = [tab["id"] for tab in real_worker.events[-1]["tabs"]]

    await real_worker.worker.request({"op": "tab", "action": "new"})
    await real_worker.state(
        lambda state: len(state["tabs"]) == 2 and state["dialog"] is None
    )
    other = await real_worker.open(ALERT_PAGE)
    await real_worker.click(ref_of(other, 'button "Go"'), timeout=1)
    clicked = await real_worker.worker.request({"op": "snapshot"})
    await real_worker.worker.request({"op": "tab", "action": "select", "tab": first})
    await real_worker.state(
        lambda state: (
            state["tab"] == first
            and state["dialog"] == {"kind": "alert", "message": "hi", "default": ""}
        )
    )
    await real_worker.worker.request({"op": "tab", "action": "close", "tab": first})

    await real_worker.state(
        lambda state: len(state["tabs"]) == 1 and state["dialog"] is None
    )
    assert clicked["title"] == "clicked"


async def test_dialog_state_precedes_the_reply_while_another_tab_is_busy(
    real_worker: RealWorker, monkeypatch: pytest.MonkeyPatch
) -> None:
    lines: list[dict[str, Any]] = []
    dispatch = real_worker.worker._dispatch

    def record(message: dict[str, Any]) -> None:
        lines.append(message)
        dispatch(message)

    monkeypatch.setattr(real_worker.worker, "_dispatch", record)
    await real_worker.open(BUSY_PAGE)
    await real_worker.worker.request({"op": "tab", "action": "new"})
    snapshot = await real_worker.open(ALERT_PAGE)
    await asyncio.sleep(1.2)

    click_id, click = real_worker.worker.submit(
        {"op": "act", "kind": "click", "ref": ref_of(snapshot, 'button "Alert"')}
    )
    await asyncio.wait_for(click, 2)
    answer_id, answer = real_worker.worker.submit({"op": "dialog", "accept": True})
    await asyncio.wait_for(answer, 2)

    order = [
        ("state", m["dialog"] is not None) if "id" not in m else ("reply", m["id"])
        for m in lines
        if m.get("event") == "state" or m.get("id") in (click_id, answer_id)
    ]
    opened = order.index(("state", True))
    assert opened < order.index(("reply", click_id))
    assert order.index(("state", False), opened) < order.index(("reply", answer_id))


async def test_a_same_document_navigation_does_not_report_loading(
    real_worker: RealWorker,
) -> None:
    await real_worker.open(
        "<script>addEventListener('load', () => setTimeout(() =>"
        " history.pushState({}, '', '#next'), 300))</script>"
    )

    await real_worker.state(
        lambda state: state["tabs"][0]["url"].endswith("#next") and not state["loading"]
    )


async def test_tabs_and_popups_present_as_ordinary_chrome(
    real_worker: RealWorker,
) -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 0), SignalsHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    SignalsHandler.reports = []
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        await real_worker.worker.request({"op": "navigate", "url": f"{base}/"})
        await real_worker.worker.request({"op": "wait_load", "timeout_ms": 5000})
        snapshot = await real_worker.worker.request({"op": "snapshot"})
        await real_worker.click(ref_of(str(snapshot["snapshot"]), 'button "Popup"'))
        deadline = time.monotonic() + 5
        while len(SignalsHandler.reports) < 3:
            assert time.monotonic() < deadline, SignalsHandler.reports
            await asyncio.sleep(0.05)
    finally:
        server.shutdown()
        server.server_close()

    reports = {report["path"]: report for report in SignalsHandler.reports}
    assert sorted(reports) == [f"{base}/", f"{base}/popup", f"{base}/worker.js"]
    for report in reports.values():
        assert "Headless" not in report["header"]
        assert "Headless" not in report["userAgent"]
    for page in (reports[f"{base}/"], reports[f"{base}/popup"]):
        assert not any("Headless" in brand for brand in page["brands"])
        assert page["webdriver"] is False
    first = reports[f"{base}/"]
    assert first["fullVersionList"] == first["brands"]


async def test_the_screencast_is_capped_and_ends_on_the_last_paint(
    real_worker: RealWorker,
) -> None:
    snapshot = await real_worker.open(ANIMATED_PAGE)
    await real_worker.worker.request({"op": "screencast", "on": True})
    await asyncio.sleep(0.5)
    before = len(real_worker.frames())
    await asyncio.sleep(2)
    window = real_worker.frames()[before:]
    assert len(window) <= 2 * 15 + 3

    await real_worker.click(ref_of(snapshot, 'button "Stop"'))

    noise = min(len(frame["data"]) for frame in window)
    deadline = time.monotonic() + 2
    while len(real_worker.frames()[-1]["data"]) * 10 > noise:
        assert time.monotonic() < deadline
        await asyncio.sleep(0.05)


@pytest.mark.parametrize(
    "gesture",
    [
        {"kind": "wheel", "x": 100, "y": 100, "dx": 0, "dy": 100},
        {"kind": "mouse", "action": "move", "x": 100, "y": 100, "button": "left"},
        {"kind": "key", "action": "down", "key": "a", "code": "KeyA", "text": "a"},
    ],
)
async def test_user_input_lifts_the_frame_cap_for_a_second(
    real_worker: RealWorker, gesture: dict[str, Any]
) -> None:
    await real_worker.open(LIGHT_ANIMATED_PAGE)
    await real_worker.worker.request({"op": "screencast", "on": True})
    await asyncio.sleep(0.5)

    before = len(real_worker.frames())
    await real_worker.worker.request({"op": "input", **gesture})
    await asyncio.sleep(0.8)
    assert len(real_worker.frames()) - before >= 20

    await asyncio.sleep(0.4)
    before = len(real_worker.frames())
    await asyncio.sleep(2)
    assert len(real_worker.frames()) - before <= 2 * 15 + 3


async def test_hover_keeps_the_frame_cap(real_worker: RealWorker) -> None:
    await real_worker.open(LIGHT_ANIMATED_PAGE)
    await real_worker.worker.request({"op": "screencast", "on": True})
    await asyncio.sleep(0.5)

    before = len(real_worker.frames())
    deadline = time.monotonic() + 2
    x = 100
    while time.monotonic() < deadline:
        x += 1
        await real_worker.worker.request(
            {
                "op": "input",
                "kind": "mouse",
                "action": "move",
                "x": x,
                "y": 100,
                "button": "none",
            }
        )
        await asyncio.sleep(0.1)
    assert len(real_worker.frames()) - before <= 2 * 15 + 3


async def test_a_slow_link_scrolls_on_half_size_frames_then_sharpens(
    real_worker: RealWorker,
) -> None:
    await real_worker.open(TALL_PAGE)
    await real_worker.worker.request({"op": "screencast", "on": True})
    await asyncio.sleep(0.5)
    before = len(real_worker.frames())

    await real_worker.send([{**WHEEL, "compact": True}] * 8, 0.05)
    await real_worker.frame_appears(before, (True, (400, 300)))

    await asyncio.sleep(0.5)
    assert frame_shape(real_worker.frames()[-1]) == (False, (800, 600))


@pytest.mark.parametrize(
    ("inputs", "gap"),
    [
        ([{**WHEEL, "compact": True}], 0.05),
        ([WHEEL] * 6, 0.05),
        (
            [
                {**click, "action": action, "compact": True}
                for click in (
                    {"kind": "mouse", "x": 100, "y": 100, "button": "left"},
                    {"kind": "key", "key": "a", "code": "KeyA", "text": "a"},
                )
                for action in ("down", "up")
            ],
            0.02,
        ),
        ([WHEEL] * 2 + [{**WHEEL, "compact": True}] * 4, 0.05),
    ],
    ids=["one-wheel", "fast-link", "clicks-and-keys", "latched-full"],
)
async def test_input_that_is_not_a_slow_gesture_keeps_full_frames(
    real_worker: RealWorker, inputs: list[dict[str, Any]], gap: float
) -> None:
    await real_worker.open(TALL_PAGE)
    await real_worker.worker.request({"op": "screencast", "on": True})
    await asyncio.sleep(0.5)
    before = len(real_worker.frames())

    await real_worker.send([{"op": "input", **request} for request in inputs], gap)
    await asyncio.sleep(0.5)

    assert {frame_shape(frame) for frame in real_worker.frames()[before:]} <= {
        (False, (800, 600))
    }


async def test_a_dialog_opened_mid_gesture_sharpens_once_answered(
    real_worker: RealWorker,
) -> None:
    await real_worker.open(SCROLL_ALERT_PAGE)
    await real_worker.worker.request({"op": "screencast", "on": True})
    await asyncio.sleep(0.5)
    before = len(real_worker.frames())

    await real_worker.send([{**WHEEL, "compact": True}] * 4, 0.05)
    await real_worker.frame_appears(before, (True, (400, 300)))
    deadline = time.monotonic() + 5
    while not [e for e in real_worker.events if e["event"] == "state"][-1]["dialog"]:
        assert time.monotonic() < deadline
        await real_worker.send([{**WHEEL, "compact": True}], 0.05)
    await asyncio.sleep(0.5)
    answered = len(real_worker.frames())
    await real_worker.worker.request({"op": "dialog", "accept": True})

    await real_worker.frame_appears(answered, (False, (800, 600)))
    await asyncio.sleep(0.3)
    assert frame_shape(real_worker.frames()[-1]) == (False, (800, 600))


async def test_a_resize_mid_gesture_keeps_the_half_scale(
    real_worker: RealWorker,
) -> None:
    await real_worker.open(TALL_PAGE)
    await real_worker.worker.request({"op": "screencast", "on": True})
    await asyncio.sleep(0.5)
    scrolling = asyncio.create_task(
        real_worker.send([{**WHEEL, "compact": True}] * 30, 0.05)
    )
    await real_worker.frame_appears(0, (True, (400, 300)))

    resized = len(real_worker.frames())
    await real_worker.worker.request({"op": "viewport", "width": 1000, "height": 700})
    await real_worker.frame_appears(resized, (True, (500, 350)))
    await scrolling

    await asyncio.sleep(0.5)
    assert frame_shape(real_worker.frames()[-1]) == (False, (1000, 700))


async def test_another_chats_tab_ops_never_move_a_chats_page(
    real_worker: RealWorker,
) -> None:
    shown = await real_worker.open_as("A", "X")
    await real_worker.open_as("B", "Y")
    new = await real_worker.worker.request({"op": "tab", "action": "new", "owner": "B"})
    await real_worker.worker.request(
        {"op": "tab", "action": "select", "tab": new["tab"], "owner": "B"}
    )
    snapshot = await real_worker.worker.request({"op": "snapshot", "owner": "A"})

    assert (snapshot["tab"], snapshot["title"]) == (shown, "X")
    await real_worker.state(
        lambda state: new["tab"] in [tab["id"] for tab in state["tabs"]]
    )
    assert real_worker.events[-1]["tab"] == shown


async def test_a_chats_first_new_tab_takes_an_unowned_display(
    real_worker: RealWorker,
) -> None:
    url = "data:text/html," + quote("<!doctype html><title>X</title>")
    new = await real_worker.worker.request(
        {"op": "tab", "action": "new", "url": url, "owner": "A"}
    )

    await real_worker.state(
        lambda state: state["tab"] == new["tab"] and state["title"] == "X"
    )
    tabs = real_worker.events[-1]["tabs"]
    assert [tab["id"] for tab in tabs if tab["active"]] == [new["tab"]]


async def test_a_new_tab_keeps_the_users_switch_away_from_the_chats_tab(
    real_worker: RealWorker,
) -> None:
    await real_worker.open_as("A", "X")
    shown = await real_worker.worker.request({"op": "tab", "action": "new"})
    await real_worker.worker.request(
        {"op": "tab", "action": "select", "tab": shown["tab"]}
    )

    new = await real_worker.worker.request({"op": "tab", "action": "new", "owner": "A"})

    await real_worker.state(
        lambda state: new["tab"] in [tab["id"] for tab in state["tabs"]]
    )
    assert real_worker.events[-1]["tab"] == shown["tab"]


async def test_only_navigate_takes_a_tab_while_another_chat_owns_the_shown_one(
    real_worker: RealWorker,
) -> None:
    await real_worker.open_as("A", "X")

    codes = []
    for op in (
        {"op": "snapshot"},
        {"op": "act", "kind": "click", "ref": "e1"},
        {"op": "back"},
    ):
        with pytest.raises(BrowserError) as error:
            await real_worker.worker.request({**op, "owner": "B"})
        codes.append(error.value.code)
    state = await real_worker.worker.request({"op": "snapshot"})

    assert codes == ["no_tab"] * 3
    assert len(state["tabs"]) == 1


async def test_a_chat_can_neither_see_nor_touch_another_chats_tab(
    real_worker: RealWorker,
) -> None:
    theirs = await real_worker.open_as("A", "X")
    mine = await real_worker.open_as("B", "Y")

    codes = []
    for action in ("select", "close"):
        with pytest.raises(BrowserError) as error:
            await real_worker.worker.request(
                {"op": "tab", "action": action, "tab": theirs, "owner": "B"}
            )
        codes.append(error.value.code)

    assert codes == ["no_tab", "no_tab"]
    assert await real_worker.tabs_of("B") == [mine]
    assert await real_worker.tabs_of("A") == [theirs]


async def test_a_popup_opened_on_load_of_a_new_tab_is_its_chats(
    real_worker: RealWorker,
) -> None:
    await real_worker.open_as("B", "Y")
    url = "data:text/html," + quote(
        "<!doctype html><title>X</title><script>window.open('about:blank')</script>"
    )
    new = await real_worker.worker.request(
        {"op": "tab", "action": "new", "url": url, "owner": "A"}
    )
    await real_worker.state(lambda state: len(state["tabs"]) == 3)
    [popup] = set(await real_worker.tabs_of("A")) - {new["tab"]}

    with pytest.raises(BrowserError) as error:
        await real_worker.worker.request(
            {"op": "tab", "action": "select", "tab": popup, "owner": "B"}
        )
    snapshot = await real_worker.worker.request({"op": "snapshot", "owner": "A"})

    assert error.value.code == "no_tab"
    assert popup not in await real_worker.tabs_of("B")
    assert snapshot["tab"] == new["tab"]


@pytest.mark.parametrize("opener", POPUP_OPENERS)
async def test_a_popup_belongs_to_its_openers_chat_and_never_takes_the_display(
    real_worker: RealWorker, opener: str
) -> None:
    clicked = await real_worker.open_as("A", "X", opener)
    shown = await real_worker.open_as("B", "Y")
    await real_worker.worker.request({"op": "tab", "action": "select", "tab": shown})
    page = await real_worker.worker.request({"op": "snapshot", "owner": "A"})

    await real_worker.worker.request(
        {
            "op": "act",
            "kind": "click",
            "ref": ref_of(str(page["snapshot"]), 'Open"'),
            "owner": "A",
        }
    )
    await real_worker.state(lambda state: len(state["tabs"]) == 3)
    [popup] = set(await real_worker.tabs_of("A")) - {clicked}
    with pytest.raises(BrowserError) as error:
        await real_worker.worker.request(
            {"op": "tab", "action": "select", "tab": popup, "owner": "B"}
        )
    after = await real_worker.worker.request({"op": "snapshot", "owner": "A"})

    assert after["tab"] == clicked
    assert real_worker.events[-1]["tab"] == shown
    assert popup not in await real_worker.tabs_of("B")
    assert error.value.code == "no_tab"


async def test_a_chat_whose_tab_the_user_closed_must_navigate(
    real_worker: RealWorker,
) -> None:
    await real_worker.open_as("A", "X", "<button>Go</button>")
    new = await real_worker.worker.request({"op": "tab", "action": "new", "owner": "A"})
    await real_worker.worker.request(
        {"op": "tab", "action": "close", "tab": new["tab"]}
    )

    with pytest.raises(BrowserError) as error:
        await real_worker.worker.request(
            {"op": "act", "kind": "click", "ref": "e1", "owner": "A"}
        )
    navigated = await real_worker.open_as("A", "Y")
    snapshot = await real_worker.worker.request({"op": "snapshot", "owner": "A"})

    assert error.value.code == "no_tab"
    assert "browser_navigate" in error.value.message
    assert navigated != new["tab"]
    assert (snapshot["tab"], snapshot["title"]) == (navigated, "Y")


async def test_closing_its_selected_tab_leaves_a_chat_an_empty_page(
    real_worker: RealWorker,
) -> None:
    await real_worker.open_as("A", "X")
    new = await real_worker.worker.request({"op": "tab", "action": "new", "owner": "A"})

    closed = await real_worker.worker.request(
        {"op": "tab", "action": "close", "tab": new["tab"], "owner": "A"}
    )
    snapshot = await real_worker.worker.request(
        {"op": "snapshot", "owner": "A", "tab": None}
    )
    with pytest.raises(BrowserError) as error:
        await real_worker.worker.request(
            {"op": "act", "kind": "click", "ref": "e1", "owner": "A"}
        )

    assert closed == {"tab": None}
    assert {key: snapshot[key] for key in ("tab", "url", "snapshot")} == {
        "tab": None,
        "url": "",
        "snapshot": None,
    }
    assert error.value.code == "no_tab"


async def test_a_new_tab_gets_the_current_viewport(real_worker: RealWorker) -> None:
    await real_worker.worker.request({"op": "viewport", "width": 1000, "height": 700})
    await real_worker.open_as("A", "X")
    await real_worker.open_as("B", "Y")

    shot = await real_worker.worker.request({"op": "screenshot", "owner": "B"})

    assert jpeg_size(base64.b64decode(shot["jpeg_b64"])) == (1000, 700)
    assert (shot["width"], shot["height"]) == (1000, 700)


async def test_reads_pinned_to_a_tab_describe_that_tab(real_worker: RealWorker) -> None:
    pinned = await real_worker.open_as("A", "X")
    await real_worker.worker.request({"op": "tab", "action": "new", "owner": "A"})
    await real_worker.open_as("A", "Y")

    snapshot = await real_worker.worker.request(
        {"op": "snapshot", "owner": "A", "tab": pinned}
    )
    shot = await real_worker.worker.request(
        {"op": "screenshot", "owner": "A", "tab": pinned}
    )

    for page in (snapshot, shot):
        assert (page["tab"], page["title"]) == (pinned, "X")
        assert page["url"].startswith("data:text/html,")


async def test_a_background_chats_page_keeps_running(real_worker: RealWorker) -> None:
    shown = await real_worker.open_as("A", "X")
    await real_worker.open_as(
        "B",
        "Y",
        "<script>addEventListener('load', () => setTimeout(() =>"
        " requestAnimationFrame(() => document.body.append('Painted')), 1000))"
        "</script>",
    )
    await real_worker.worker.request({"op": "tab", "action": "select", "tab": shown})

    waited = await real_worker.worker.request(
        {"op": "wait_for", "text": "Painted", "timeout_ms": 5000, "owner": "B"}
    )

    assert waited["tab"] != shown
    assert real_worker.events[-1]["tab"] == shown


async def test_release_closes_only_the_chats_own_tabs(real_worker: RealWorker) -> None:
    await real_worker.open_as("A", "X")
    await real_worker.worker.request({"op": "tab", "action": "new", "owner": "A"})
    kept = await real_worker.open_as("B", "Y")

    first = await real_worker.worker.request({"op": "release", "owner": "A"})
    tabs = await real_worker.tabs_of("B")
    second = await real_worker.worker.request({"op": "release", "owner": "B"})

    assert first == {"others": True}
    assert tabs == [kept]
    assert second == {"others": False}
