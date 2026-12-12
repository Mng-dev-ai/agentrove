import asyncio
import os
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import pytest
from acp.schema import AvailableCommand, AvailableCommandInput

from app.models.types import AgentKind
from app.services import slash_commands as slash_commands_module
from app.services.chat_events import ChatEventPublisher
from app.services.slash_commands import SlashCommandStore, StoredCommand

pytestmark = pytest.mark.anyio

OWNER = UUID("00000000-0000-4000-8000-000000000001")
REAL_REPLACE = os.replace
# Claude's claude-api skill: a long first line followed by more lines.
CLAUDE_API_DESCRIPTION = (
    "Reference for the Claude API / Anthropic SDK — model ids, pricing, params, "
    "streaming, tool use, MCP, agents, caching, token counting, model migration. "
    "Read it before you answer and before you run a command or open a file.\n"
    "TRIGGER — read FIRST, before you answer, run a command or open a file"
)


class Published:
    def __init__(self) -> None:
        self.events: list[tuple[UUID, UUID, AgentKind]] = []

    async def record(
        self, user_id: UUID, workspace_id: UUID, agent_kind: AgentKind
    ) -> None:
        self.events.append((user_id, workspace_id, agent_kind))


class ReplaceSpy:
    def __init__(self, *, fail: bool = False) -> None:
        self.calls = 0
        self.fail = fail

    def __call__(self, src: Any, dst: Any) -> None:
        self.calls += 1
        if self.fail:
            raise OSError("disk full")
        REAL_REPLACE(src, dst)


@pytest.fixture
def published(monkeypatch: pytest.MonkeyPatch) -> Published:
    recorder = Published()
    monkeypatch.setattr(
        ChatEventPublisher, "publish_slash_commands_updated", recorder.record
    )
    return recorder


def replace_spy(monkeypatch: pytest.MonkeyPatch, *, fail: bool = False) -> ReplaceSpy:
    spy = ReplaceSpy(fail=fail)
    monkeypatch.setattr(slash_commands_module.os, "replace", spy)
    return spy


def command(
    name: str, description: str = "", hint: str | None = None
) -> AvailableCommand:
    return AvailableCommand(
        name=name,
        description=description,
        input=AvailableCommandInput.model_validate({"hint": hint}) if hint else None,
    )


def stored(name: str, description: str = "") -> StoredCommand:
    return {"name": name, "description": description, "hint": None}


def visible_names(kind: AgentKind, commands: list[StoredCommand]) -> list[str]:
    return [entry.value for entry in SlashCommandStore.visible(kind, commands)]


async def settle(store: SlashCommandStore) -> None:
    await asyncio.gather(*list(store._publishes))


def test_normalise_keeps_order_first_lines_and_caps() -> None:
    commands = [
        command("compact", "Free up context\n\nby summarizing"),
        command("claude-api", CLAUDE_API_DESCRIPTION),
        command("compact", "A later duplicate"),
        command("debug", "  Enable   debug\tlogging ", hint="[issue description]"),
        command("rename", "\n\n", hint="x" * 130),
        command("blank-hint", "", hint="  \n "),
        *[command(f"skill-{index}") for index in range(600)],
    ]

    normalised = SlashCommandStore.normalise(commands)

    assert len(normalised) == slash_commands_module.MAX_COMMANDS
    assert [entry["name"] for entry in normalised[:5]] == [
        "compact",
        "claude-api",
        "debug",
        "rename",
        "blank-hint",
    ]
    assert normalised[0] == stored("compact", "Free up context")
    clipped = normalised[1]["description"]
    assert len(clipped) == slash_commands_module.DESCRIPTION_MAX
    assert clipped.endswith("…") and "\n" not in clipped
    assert normalised[2] == {
        "name": "debug",
        "description": "Enable debug logging",
        "hint": "[issue description]",
    }
    assert normalised[3]["description"] == ""
    assert normalised[3]["hint"] == "x" * 119 + "…"
    assert normalised[4]["hint"] is None


@pytest.mark.parametrize(
    "kind,name,description",
    [
        (AgentKind.CLAUDE, "", "Empty"),
        (AgentKind.CLAUDE, "two words", "Whitespace"),
        (AgentKind.CLAUDE, "bell\x07", "Control character"),
        (AgentKind.CLAUDE, "__remote-workflow", "Run the workflow script"),
        (AgentKind.CLAUDE, "/compact", "Leading slash"),
        (AgentKind.CLAUDE, "agents", "(removed) Ask Claude to create/manage subagents"),
        (AgentKind.CLAUDE, "extra-usage", "Renamed to /usage-credits"),
        (AgentKind.CLAUDE, "plan", "Enter plan mode"),
        (AgentKind.COPILOT, "plan", "Create an implementation plan before coding"),
        (AgentKind.COPILOT, "autopilot", "Toggle autopilot mode"),
        (AgentKind.GROK, "always-approve", "Toggle always-approve mode"),
        (AgentKind.OPENCODE, "plan", "Plan mode"),
        (AgentKind.ANTIGRAVITY, "plan", "Plan mode"),
        (AgentKind.CODEX, "logout", "Sign out of Codex."),
        (AgentKind.COPILOT, "permissions", "Switch between permission modes"),
        (AgentKind.COPILOT, "allow-all", "Enable all permissions"),
        (AgentKind.COPILOT, "reset-allowed-tools", "Reset session tool approvals"),
        (AgentKind.COPILOT, "sandbox", "Manage sandbox settings"),
        (AgentKind.COPILOT, "cwd", "Change working directory"),
        (AgentKind.COPILOT, "add-dir", "Allow file access to a directory"),
        (AgentKind.CLAUDE, "model", "Set the AI model for Claude Code"),
        (AgentKind.CLAUDE, "effort", "Set the model's effort level"),
        (AgentKind.CLAUDE, "fast", "Toggle fast mode"),
        (AgentKind.ANTIGRAVITY, "logout", "Log out and clear stored credentials."),
        (AgentKind.CLAUDE, "config", "Set a setting by key"),
        (AgentKind.CLAUDE, "color", "Set the prompt bar color for this session"),
        (AgentKind.CLAUDE, "focus", "Toggle focus view"),
        (AgentKind.CLAUDE, "output-style", "List output styles or switch to one"),
        (AgentKind.CLAUDE, "heapdump", "Dump the JS heap to the Desktop"),
        (AgentKind.CLAUDE, "workflow-launch-exec", "Execute a workflow handoff"),
        (AgentKind.CLAUDE, "remote-control", "Continue this session from claude.ai"),
        (AgentKind.COPILOT, "share", "Share the session via GitHub"),
        (AgentKind.COPILOT, "remote", "Show remote status or toggle remote control"),
    ],
)
def test_filter_rules_hide_entries(
    kind: AgentKind, name: str, description: str
) -> None:
    assert SlashCommandStore.visible(kind, [stored(name, description)]) == []


@pytest.mark.parametrize(
    "kind,name,value",
    [
        (AgentKind.CODEX, "plan", "/plan"),
        (AgentKind.CODEX, "rename", "/rename"),
        (AgentKind.CLAUDE, "rename", "/rename"),
        (AgentKind.CLAUDE, "mcp", "/mcp"),
        (AgentKind.CLAUDE, "plugin", "/plugin"),
        (AgentKind.CLAUDE, "auto-mode-setup", "/auto-mode-setup"),
        (AgentKind.GROK, "feedback", "/feedback"),
        (AgentKind.CODEX, "$demo", "$demo"),
        (
            AgentKind.CLAUDE,
            "mcp:figma:create_design_system_rules",
            "/mcp:figma:create_design_system_rules",
        ),
        (AgentKind.GROK, "user:deep-research", "/user:deep-research"),
    ],
)
def test_filter_rules_leave_entries_visible(
    kind: AgentKind, name: str, value: str
) -> None:
    [entry] = SlashCommandStore.visible(kind, [stored(name, "Description")])
    assert (entry.value, entry.label, entry.description) == (
        value,
        name,
        "Description",
    )


async def test_submit_is_read_back_and_survives_a_new_store(
    tmp_path: Path, published: Published
) -> None:
    workspace_id = uuid4()
    store = SlashCommandStore(root=tmp_path)

    store.submit(workspace_id, AgentKind.CLAUDE, OWNER, [command("compact", "A")])
    store.submit(
        workspace_id,
        AgentKind.CLAUDE,
        OWNER,
        [command("compact", "A"), command("init", "B")],
    )
    await settle(store)

    expected = [stored("compact", "A"), stored("init", "B")]
    assert store.get(workspace_id, AgentKind.CLAUDE) == expected
    assert SlashCommandStore(root=tmp_path).get(workspace_id, AgentKind.CLAUDE) == (
        expected
    )
    assert published.events == [(OWNER, workspace_id, AgentKind.CLAUDE)] * 2


async def test_identical_resubmit_writes_and_publishes_nothing(
    tmp_path: Path, published: Published, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace_id = uuid4()
    commands = [command("compact", "A")]
    SlashCommandStore(root=tmp_path).submit(
        workspace_id, AgentKind.CLAUDE, OWNER, commands
    )
    spy = replace_spy(monkeypatch)
    published.events.clear()

    restarted = SlashCommandStore(root=tmp_path)
    restarted.submit(workspace_id, AgentKind.CLAUDE, OWNER, commands)
    restarted.submit(workspace_id, AgentKind.CLAUDE, OWNER, commands)
    await settle(restarted)

    assert spy.calls == 0
    assert published.events == []


async def test_a_change_only_in_hidden_entries_writes_without_publishing(
    tmp_path: Path, published: Published
) -> None:
    workspace_id = uuid4()
    store = SlashCommandStore(root=tmp_path)
    store.submit(workspace_id, AgentKind.CLAUDE, OWNER, [command("compact", "A")])
    await settle(store)
    published.events.clear()

    store.submit(
        workspace_id,
        AgentKind.CLAUDE,
        OWNER,
        [command("compact", "A"), command("heapdump", "Dump the JS heap")],
    )
    await settle(store)

    assert published.events == []
    assert SlashCommandStore(root=tmp_path).get(workspace_id, AgentKind.CLAUDE) == [
        stored("compact", "A"),
        stored("heapdump", "Dump the JS heap"),
    ]


async def test_a_failed_write_keeps_memory_and_retries_on_the_next_submit(
    tmp_path: Path, published: Published, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace_id = uuid4()
    store = SlashCommandStore(root=tmp_path)
    store.submit(workspace_id, AgentKind.CLAUDE, OWNER, [command("compact", "A")])
    await settle(store)
    published.events.clear()
    failing = replace_spy(monkeypatch, fail=True)

    changed = [command("compact", "A"), command("init", "B")]
    store.submit(workspace_id, AgentKind.CLAUDE, OWNER, changed)
    await settle(store)

    assert failing.calls == 1
    assert store.get(workspace_id, AgentKind.CLAUDE) == [
        stored("compact", "A"),
        stored("init", "B"),
    ]
    assert published.events == [(OWNER, workspace_id, AgentKind.CLAUDE)]
    [saved] = (tmp_path / str(workspace_id)).iterdir()
    assert saved.name == "claude.json"
    assert SlashCommandStore(root=tmp_path).get(workspace_id, AgentKind.CLAUDE) == [
        stored("compact", "A")
    ]

    retried = replace_spy(monkeypatch)
    store.submit(workspace_id, AgentKind.CLAUDE, OWNER, changed)
    await settle(store)

    assert retried.calls == 1
    assert len(published.events) == 1
    assert SlashCommandStore(root=tmp_path).get(workspace_id, AgentKind.CLAUDE) == [
        stored("compact", "A"),
        stored("init", "B"),
    ]


@pytest.mark.parametrize(
    "content",
    [
        None,
        b"\xff\xfe not utf-8",
        b"{not json",
        b'{"name": "compact"}',
        b'[{"description": "A", "hint": null}]',
        b'[{"name": "compact", "description": "A", "hint": 3}]',
    ],
)
async def test_unreadable_files_read_as_empty(
    tmp_path: Path, content: bytes | None
) -> None:
    workspace_id = uuid4()
    if content is not None:
        (tmp_path / str(workspace_id)).mkdir()
        (tmp_path / str(workspace_id) / "codex.json").write_bytes(content)

    assert SlashCommandStore(root=tmp_path).get(workspace_id, AgentKind.CODEX) == []


@pytest.mark.parametrize(
    "workspace_id,kind",
    [("../escape", "claude"), (str(OWNER), "../../etc/passwd")],
)
def test_paths_accept_only_a_uuid_and_an_agent_kind(
    tmp_path: Path, workspace_id: Any, kind: Any
) -> None:
    with pytest.raises(ValueError):
        SlashCommandStore(root=tmp_path).get(workspace_id, kind)
