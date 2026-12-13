import re
import shutil
import subprocess
from pathlib import Path

import pytest

from app.services.acp.adapters import AGENT_ADAPTERS
from app.services.browser import launch

REPO_ROOT = Path(__file__).resolve().parents[2]
MANIFEST = REPO_ROOT / "scripts" / "acp-providers.env"
BUMP_SCRIPT = REPO_ROOT / "scripts" / "bump-acp-providers.sh"
INSTALLER = "scripts/install-acp-provider.sh"
PROVIDERS = ("npm", "opencode", "grok", "antigravity")
DOCKERFILES = ("backend/Dockerfile", "sandbox/docker/Dockerfile")
DESKTOP_BUILD = "desktop/run_build.mjs"
PLAYWRIGHT_PIN = REPO_ROOT / "scripts" / "playwright.env"
NODE_PIN = REPO_ROOT / "scripts" / "node.env"
NODE_PIN_WORKFLOWS = (
    ".github/workflows/docker-smoke.yml",
    ".github/workflows/desktop-sidecar-smoke.yml",
)
BROWSER_SMOKE = ".github/actions/docker-smoke/smoke-browser.cjs"
ACP_LAUNCHERS = REPO_ROOT / ".github/actions/docker-smoke/acp-launchers.txt"
DESKTOP_PINS_CHANGED = (
    REPO_ROOT / ".github/actions/sidecar-smoke/desktop-pins-changed.sh"
)
# Manifest key -> the text every consumer writes directly before that version.
PIN_PREFIXES = {
    "CLAUDE_CODE_VERSION": "@anthropic-ai/claude-code@",
    "CLAUDE_AGENT_ACP_VERSION": "@agentclientprotocol/claude-agent-acp@",
    "CODEX_ACP_VERSION": "@agentclientprotocol/codex-acp@",
    "CODEX_VERSION": "@openai/codex@",
    "COPILOT_VERSION": "@github/copilot@",
    "OPENCODE_VERSION": "opencode.ai/v2/install | bash -s -- --version ",
    "ANTIGRAVITY_VERSION": "antigravity-cli/",
    "GROK_VERSION": "x.ai/cli/grok-",
}
DESKTOP_KEYS = ("CLAUDE_CODE_VERSION", "CLAUDE_AGENT_ACP_VERSION", "CODEX_ACP_VERSION")


def assert_pins_come_from_manifest(
    consumer: str, keys: tuple[str, ...], reference: str
) -> None:
    text = (REPO_ROOT / consumer).read_text()
    for key in keys:
        prefix = PIN_PREFIXES[key]
        sourced = re.escape(prefix) + '"?' + re.escape(reference.format(key=key))
        assert prefix in text, f"{consumer} no longer installs {key}"
        assert text.count(prefix) == len(re.findall(sourced, text)), (
            f"{consumer} pins {key} without reading {MANIFEST.name}"
        )


def test_manifest_holds_a_version_for_every_provider() -> None:
    pins = dict(line.split("=") for line in MANIFEST.read_text().splitlines())

    assert pins.keys() == PIN_PREFIXES.keys()
    for key, version in pins.items():
        assert re.fullmatch(r"[0-9][0-9A-Za-z.-]*", version), key


def test_installer_reads_every_pin_from_the_manifest() -> None:
    text = (REPO_ROOT / INSTALLER).read_text()

    assert "\n. /opt/acp-providers.env\n" in text
    for key in PIN_PREFIXES:
        assert text.count(key) == text.count(f"${{{key}:?}}"), (
            f"{INSTALLER} sets {key} instead of only reading it"
        )
    assert_pins_come_from_manifest(INSTALLER, tuple(PIN_PREFIXES), "${{{key}:?}}")


@pytest.mark.parametrize("dockerfile", DOCKERFILES)
def test_dockerfile_installs_every_provider_through_the_installer(
    dockerfile: str,
) -> None:
    text = (REPO_ROOT / dockerfile).read_text()

    assert "COPY scripts/acp-providers.env /opt/acp-providers.env\n" in text
    assert f"COPY {INSTALLER} /opt/install-acp-provider.sh\n" in text
    for provider in PROVIDERS:
        assert re.search(rf"/opt/install-acp-provider\.sh {provider}\b", text), (
            f"{dockerfile} does not install {provider} through {INSTALLER}"
        )
    for key, prefix in PIN_PREFIXES.items():
        assert key not in text, f"{dockerfile} names {key}"
        assert prefix not in text, f"{dockerfile} installs {key} itself"


def test_desktop_build_reads_its_pins_from_the_manifest() -> None:
    text = (REPO_ROOT / DESKTOP_BUILD).read_text()

    assert "join(rootDir, 'scripts', 'acp-providers.env')" in text
    for key in DESKTOP_KEYS:
        assert not re.search(rf"\b{key}\s*=", text), f"{key} is hardcoded"
    assert_pins_come_from_manifest(DESKTOP_BUILD, DESKTOP_KEYS, "${{{key}}}")


def test_playwright_pin_lives_in_one_file() -> None:
    sandbox = (REPO_ROOT / DOCKERFILES[1]).read_text()
    desktop = (REPO_ROOT / DESKTOP_BUILD).read_text()

    assert re.fullmatch(
        r"PLAYWRIGHT_VERSION=[0-9][0-9.]*\n", PLAYWRIGHT_PIN.read_text()
    )
    for dockerfile, package in zip(
        DOCKERFILES, ("playwright", "playwright-core"), strict=True
    ):
        text = (REPO_ROOT / dockerfile).read_text()
        assert "COPY scripts/playwright.env /opt/playwright.env\n" in text
        assert f'"{package}@${{PLAYWRIGHT_VERSION:?}}"' in text, dockerfile
    for consumer in (*DOCKERFILES, DESKTOP_BUILD):
        text = (REPO_ROOT / consumer).read_text()
        assert not re.search(r"playwright(-core)?@[0-9]", text), consumer
    assert "join(rootDir, 'scripts', 'playwright.env')" in desktop
    assert "PLAYWRIGHT_VERSION = '" not in desktop
    runtime = launch.DOCKER_RUNTIME_DIR
    assert f"--prefix {runtime} " in sandbox
    assert f"PLAYWRIGHT_BROWSERS_PATH={runtime}/ms-playwright " in sandbox
    assert runtime in (REPO_ROOT / BROWSER_SMOKE).read_text()


def test_node_pin_lives_in_one_file() -> None:
    pin = NODE_PIN.read_text()
    backend, sandbox = ((REPO_ROOT / f).read_text() for f in DOCKERFILES)
    desktop = (REPO_ROOT / DESKTOP_BUILD).read_text()

    match = re.fullmatch(r"NODE_VERSION=([0-9]+\.[0-9]+\.[0-9]+)\n", pin)
    assert match, pin
    for consumer, text in zip(
        (*DOCKERFILES, DESKTOP_BUILD), (backend, sandbox, desktop), strict=True
    ):
        assert match[1] not in text, consumer
        assert not re.search(r"\bNODE_VERSION\s*=", text), consumer
    for dockerfile, text in zip(DOCKERFILES, (backend, sandbox), strict=True):
        assert "COPY scripts/node.env /opt/node.env\n" in text, dockerfile
    assert re.findall(r"\bnodejs\S*", backend) == [
        'nodejs="${NODE_VERSION:?}-1nodesource1"'
    ]
    assert 'nvm install "${NODE_VERSION:?}"' in sandbox
    assert not re.search(r"node/v[0-9]", sandbox)
    assert "join(rootDir, 'scripts', 'node.env')" in desktop
    for workflow in NODE_PIN_WORKFLOWS:
        assert "      - 'scripts/node.env'\n" in (REPO_ROOT / workflow).read_text()
    diff_line = re.search(
        r"git diff --quiet HEAD\^1 HEAD -- (.*);",
        (REPO_ROOT / NODE_PIN_WORKFLOWS[1]).read_text(),
    )
    assert diff_line and "scripts/node.env" in diff_line[1].split()


def test_acp_launchers_list_every_adapter_launch_argv() -> None:
    text = ACP_LAUNCHERS.read_text()
    lines = text.splitlines()
    launched: set[tuple[str, ...]] = set()
    for adapter in AGENT_ADAPTERS.values():
        for mode in (None, *adapter.session_modes):
            launch_config = adapter.build_launch_config(
                system_prompt=None,
                system_prompt_is_full_replace=False,
                permission_mode=mode,
            )
            launched.add((launch_config.binary, *launch_config.cli_args))

    assert text.endswith("\n")
    assert len(lines) == len(set(lines))
    assert {tuple(line.split(" ")) for line in lines} == launched


def test_bump_script_fails_when_the_manifest_lacks_a_key(tmp_path: Path) -> None:
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    script = shutil.copy(BUMP_SCRIPT, scripts)
    manifest = scripts / MANIFEST.name
    without_grok = "".join(
        line
        for line in MANIFEST.read_text().splitlines(keepends=True)
        if not line.startswith("GROK_VERSION=")
    )
    manifest.write_text(without_grok)

    result = subprocess.run(
        ["bash", script], capture_output=True, text=True, timeout=30
    )

    assert result.returncode != 0
    assert "has no GROK_VERSION pin" in result.stderr
    assert manifest.read_text() == without_grok


@pytest.mark.parametrize("key", PIN_PREFIXES)
def test_desktop_pin_detection_reports_exactly_the_desktop_keys(
    tmp_path: Path, key: str
) -> None:
    manifest = tmp_path / "scripts" / MANIFEST.name
    manifest.parent.mkdir()
    shutil.copy(MANIFEST, manifest)
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    subprocess.run(["git", "add", "."], cwd=tmp_path, check=True)
    manifest.write_text(
        re.sub(rf"(?m)^{key}=.*$", f"{key}=0.0.0-bumped", manifest.read_text())
    )

    result = subprocess.run(
        ["bash", DESKTOP_PINS_CHANGED],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )

    assert result.stdout == f"{str(key in DESKTOP_KEYS).lower()}\n"
