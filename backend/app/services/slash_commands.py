import asyncio
import contextlib
import logging
import os
import shutil
import tempfile
from pathlib import Path
from typing import TypedDict
from uuid import UUID

from acp.schema import AvailableCommand
from pydantic import TypeAdapter, ValidationError

from app.core.config import get_settings
from app.models.schemas.workspace import BuiltinSlashCommand
from app.models.types import AgentKind
from app.services.acp.adapters import AGENT_ADAPTERS
from app.services.chat_events import ChatEventPublisher

logger = logging.getLogger(__name__)

DESCRIPTION_MAX = 200
HINT_MAX = 120
MAX_COMMANDS = 500
SHARED_HIDDEN_SLASH_COMMANDS = frozenset(
    {
        "login",
        "logout",
        "permissions",
        "allow-all",
        "always-approve",
        "autopilot",
        "reset-allowed-tools",
        "sandbox",
        "cwd",
        "add-dir",
        "model",
        "effort",
        "fast",
    }
)
RETIRED_DESCRIPTION_PREFIXES = ("(removed)", "renamed to /")


class StoredCommand(TypedDict):
    name: str
    description: str
    hint: str | None


STORED_COMMANDS = TypeAdapter(list[StoredCommand])


class SlashCommandStore:
    # Last list each agent kind advertised per workspace. Every write runs
    # synchronously inside one ACP notification, so updates never interleave.

    def __init__(self, root: Path | None = None) -> None:
        self._root = root
        self._lists: dict[Path, list[StoredCommand]] = {}
        self._unsaved: set[Path] = set()
        self._publishes: set[asyncio.Task[None]] = set()

    def get(self, workspace_id: UUID, kind: AgentKind) -> list[StoredCommand]:
        path = self._path(workspace_id, kind)
        if path not in self._lists:
            self._lists[path] = self._read(path)
        return self._lists[path]

    def submit(
        self,
        workspace_id: UUID,
        kind: AgentKind,
        owner: UUID,
        commands: list[AvailableCommand],
    ) -> None:
        path = self._path(workspace_id, kind)
        new = self.normalise(commands)
        prev = self.get(workspace_id, kind)
        if new == prev and path not in self._unsaved:
            return
        self._lists[path] = new
        self._write(path, new)
        if self.visible(kind, prev) != self.visible(kind, new):
            task = asyncio.create_task(
                ChatEventPublisher.publish_slash_commands_updated(
                    owner, workspace_id, kind
                )
            )
            self._publishes.add(task)
            task.add_done_callback(self._publish_done)

    def forget(self, workspace_id: UUID) -> None:
        directory = self._workspace_dir(workspace_id)
        for path in [path for path in self._lists if path.parent == directory]:
            del self._lists[path]
        self._unsaved = {path for path in self._unsaved if path.parent != directory}
        shutil.rmtree(directory, ignore_errors=True)

    async def reset(self) -> None:
        tasks = list(self._publishes)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._publishes.clear()
        self._lists.clear()
        self._unsaved.clear()

    @staticmethod
    def normalise(commands: list[AvailableCommand]) -> list[StoredCommand]:
        stored: list[StoredCommand] = []
        seen: set[str] = set()
        for command in commands:
            if command.name in seen:
                continue
            seen.add(command.name)
            hint = command.input.root.hint if command.input else ""
            stored.append(
                {
                    "name": command.name,
                    "description": SlashCommandStore._clip(
                        command.description, DESCRIPTION_MAX
                    ),
                    "hint": SlashCommandStore._clip(hint, HINT_MAX) or None,
                }
            )
            if len(stored) == MAX_COMMANDS:
                break
        return stored

    @staticmethod
    def visible(
        kind: AgentKind, stored: list[StoredCommand]
    ) -> list[BuiltinSlashCommand]:
        adapter = AGENT_ADAPTERS[kind]
        hidden = (
            SHARED_HIDDEN_SLASH_COMMANDS
            | adapter.session_modes
            | adapter.hidden_slash_commands
        )
        return [
            BuiltinSlashCommand(
                value=name if name.startswith("$") else f"/{name}",
                label=name,
                description=command["description"],
                hint=command["hint"],
            )
            for command in stored
            if not SlashCommandStore._is_hidden(
                name := command["name"], command["description"], hidden
            )
        ]

    @staticmethod
    def _is_hidden(name: str, description: str, hidden: frozenset[str]) -> bool:
        return (
            not name
            or not name.isprintable()
            or any(char.isspace() for char in name)
            or name.startswith(("_", "/"))
            or description.lower().startswith(RETIRED_DESCRIPTION_PREFIXES)
            or name in hidden
        )

    @staticmethod
    def _clip(text: str, limit: int) -> str:
        line = next(
            (" ".join(line.split()) for line in text.splitlines() if line.strip()), ""
        )
        if len(line) <= limit:
            return line
        return line[: limit - 1].rstrip() + "…"

    @staticmethod
    def _read(path: Path) -> list[StoredCommand]:
        try:
            commands: list[StoredCommand] = STORED_COMMANDS.validate_json(
                path.read_bytes()
            )
        except FileNotFoundError:
            return []
        except (OSError, ValidationError):
            logger.warning("Ignoring unreadable slash commands file %s", path)
            return []
        return commands

    def _write(self, path: Path, commands: list[StoredCommand]) -> None:
        temp_path: Path | None = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                dir=path.parent, suffix=".tmp", delete=False
            ) as temp_file:
                temp_path = Path(temp_file.name)
                temp_file.write(STORED_COMMANDS.dump_json(commands))
            os.replace(temp_path, path)
        except OSError:
            logger.warning("Failed to save slash commands to %s", path, exc_info=True)
            if temp_path is not None:
                with contextlib.suppress(OSError):
                    temp_path.unlink(missing_ok=True)
            self._unsaved.add(path)
        else:
            self._unsaved.discard(path)

    def _publish_done(self, task: asyncio.Task[None]) -> None:
        self._publishes.discard(task)
        if not task.cancelled() and (exc := task.exception()) is not None:
            logger.warning("Failed to publish slash_commands_updated", exc_info=exc)

    def _workspace_dir(self, workspace_id: UUID) -> Path:
        root = (
            self._root
            or Path(get_settings().STORAGE_PATH) / "caches" / "slash-commands"
        )
        return root / str(UUID(str(workspace_id)))

    def _path(self, workspace_id: UUID, kind: AgentKind) -> Path:
        return self._workspace_dir(workspace_id) / f"{AgentKind(kind).value}.json"


slash_command_store = SlashCommandStore()
