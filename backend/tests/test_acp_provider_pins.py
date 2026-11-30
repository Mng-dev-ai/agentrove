import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
MANIFEST = REPO_ROOT / "scripts" / "acp-providers.env"
BUMP_SCRIPT = REPO_ROOT / "scripts" / "bump-acp-providers.sh"
INSTALLER = "scripts/install-acp-provider.sh"
PROVIDERS = ("npm", "opencode", "grok", "antigravity")
DOCKERFILES = ("backend/Dockerfile", "sandbox/docker/Dockerfile")
DESKTOP_BUILD = "desktop/run_build.mjs"
IMAGE = "backend/Dockerfile"
# Manifest key -> the text every consumer writes directly before that version.
PIN_PREFIXES = {
    "CLAUDE_CODE_VERSION": "@anthropic-ai/claude-code@",
    "CLAUDE_AGENT_ACP_VERSION": "@agentclientprotocol/claude-agent-acp@",
    "CODEX_ACP_VERSION": "@agentclientprotocol/codex-acp@",
    "CODEX_VERSION": "@openai/codex@",
    "COPILOT_VERSION": "@github/copilot@",
    "OPENCODE_VERSION": "opencode.ai/v2/install | bash -s -- --version ",
    "ANTIGRAVITY_VERSION": "agy-acp-server-",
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


def test_desktop_build_installs_the_playwright_the_image_ships() -> None:
    image = re.findall(
        r"npm install -g playwright@([0-9.]+)", (REPO_ROOT / IMAGE).read_text()
    )
    text = (REPO_ROOT / DESKTOP_BUILD).read_text()
    desktop = re.findall(r"^const PLAYWRIGHT_VERSION = '([^']+)';$", text, re.M)

    assert len(image) == 1, f"{IMAGE} no longer installs one pinned playwright"
    assert desktop == image
    assert "`playwright-core@${PLAYWRIGHT_VERSION}`" in text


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
