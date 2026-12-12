import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
TOOL_FILES = ("backend/requirements-lint.txt", "backend/requirements-test.txt")
PRE_COMMIT = REPO_ROOT / ".pre-commit-config.yaml"
WORKFLOWS = (
    ".github/workflows/backend-checks.yml",
    ".github/workflows/bump-acp-providers.yml",
)


def read_pins(tool_file: str) -> dict[str, str]:
    lines = (REPO_ROOT / tool_file).read_text().splitlines()
    pins = [
        re.fullmatch(r"([A-Za-z0-9._-]+)==([0-9][0-9A-Za-z.]*)", line) for line in lines
    ]
    for line, pin in zip(lines, pins, strict=True):
        assert pin, f"{tool_file} has a line that is not an exact pin: {line!r}"
    return {pin[1]: pin[2] for pin in pins if pin}


@pytest.mark.parametrize("tool_file", TOOL_FILES)
def test_tool_file_holds_only_exact_pins(tool_file: str) -> None:
    assert read_pins(tool_file)


def test_ruff_pin_matches_everywhere() -> None:
    rev = re.search(
        r"astral-sh/ruff-pre-commit\n\s+rev: v(\S+)\n", PRE_COMMIT.read_text()
    )

    assert rev, f"{PRE_COMMIT.name} has no ruff-pre-commit rev"
    versions = {tool_file: read_pins(tool_file)["ruff"] for tool_file in TOOL_FILES}
    assert versions == dict.fromkeys(TOOL_FILES, rev[1])


@pytest.mark.parametrize("workflow", WORKFLOWS)
def test_workflow_does_not_hardcode_ruff(workflow: str) -> None:
    assert not re.search(r"ruff==[0-9]", (REPO_ROOT / workflow).read_text()), (
        f"{workflow} hardcodes a ruff version"
    )
