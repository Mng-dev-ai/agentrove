import json
from pathlib import Path
from typing import Any, get_args, get_type_hints

import pytest
from pydantic import BaseModel, TypeAdapter

from app.constants import DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS
from app.models.schemas.terminal import (
    InitMessage,
    ResizeMessage,
    TerminalClientMessage,
    TerminalServerMessage,
)

# The frontend's TerminalTab test holds its sent frames to the same file.
TERMINAL_MESSAGES: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "frontend"
        / "src"
        / "test"
        / "terminalMessages.json"
    ).read_text()
)
CLIENT_MESSAGE: TypeAdapter[TerminalClientMessage] = TypeAdapter(TerminalClientMessage)
SERVER_MESSAGE: TypeAdapter[TerminalServerMessage] = TypeAdapter(TerminalServerMessage)
INIT_DEFAULT = (DEFAULT_PTY_ROWS, DEFAULT_PTY_COLS)


def message_types(union: Any) -> set[str]:
    models: tuple[type[BaseModel], ...] = get_args(get_args(union)[0])
    return {
        literal
        for model in models
        for literal in get_args(get_type_hints(model)["type"])
    }


@pytest.mark.parametrize("entry", TERMINAL_MESSAGES["client"])
def test_fixture_client_message_validates(entry: dict[str, Any]) -> None:
    assert CLIENT_MESSAGE.validate_python(entry).model_dump() == entry


@pytest.mark.parametrize("entry", TERMINAL_MESSAGES["server"])
def test_fixture_server_message_round_trips(entry: dict[str, Any]) -> None:
    message = SERVER_MESSAGE.validate_python(entry)
    assert json.loads(message.model_dump_json()) == entry


def test_fixture_covers_every_message_type() -> None:
    for section, union in (
        ("client", TerminalClientMessage),
        ("server", TerminalServerMessage),
    ):
        assert {entry["type"] for entry in TERMINAL_MESSAGES[section]} == (
            message_types(union)
        ), section


@pytest.mark.parametrize(
    ("frame_type", "value", "expected"),
    [
        *[("init", value, INIT_DEFAULT) for value in (None, "40", True, 1.5)],
        ("init", 0, (1, 1)),
        ("init", -5, (1, 1)),
        ("init", 501, (500, 500)),
        *[("resize", value, (0, 0)) for value in (None, "40", True, 1.5, 0, -5)],
        ("resize", 501, (500, 500)),
    ],
)
def test_dimensions_default_or_clamp(
    frame_type: str, value: object, expected: tuple[int, int]
) -> None:
    message = CLIENT_MESSAGE.validate_json(
        json.dumps({"type": frame_type, "rows": value, "cols": value})
    )
    assert isinstance(message, InitMessage | ResizeMessage)
    assert (message.rows, message.cols) == expected


@pytest.mark.parametrize(
    ("frame_type", "expected"), [("init", INIT_DEFAULT), ("resize", (0, 0))]
)
def test_missing_dimensions_default(frame_type: str, expected: tuple[int, int]) -> None:
    message = CLIENT_MESSAGE.validate_json(
        json.dumps({"type": frame_type, "extra": "ignored"})
    )
    assert isinstance(message, InitMessage | ResizeMessage)
    assert (message.rows, message.cols) == expected
