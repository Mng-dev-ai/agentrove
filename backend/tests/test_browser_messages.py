import json
from pathlib import Path
from typing import Any, get_args, get_type_hints

import pytest
from pydantic import BaseModel, TypeAdapter

from app import constants
from app.models.schemas.browser import BrowserClientMessage, BrowserServerMessage

# The frontend's Vitest holds its builders, reducer and close codes to the same file.
BROWSER_MESSAGES: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "frontend"
        / "src"
        / "test"
        / "browserMessages.json"
    ).read_text()
)
CLIENT_MESSAGE: TypeAdapter[BrowserClientMessage] = TypeAdapter(BrowserClientMessage)
SERVER_MESSAGE: TypeAdapter[BrowserServerMessage] = TypeAdapter(BrowserServerMessage)


def message_types(union: Any) -> set[str]:
    models: tuple[type[BaseModel], ...] = get_args(union)
    return {
        literal
        for model in models
        for literal in get_args(get_type_hints(model)["type"])
    }


@pytest.mark.parametrize("entry", BROWSER_MESSAGES["client"])
def test_fixture_client_message_validates(entry: dict[str, Any]) -> None:
    CLIENT_MESSAGE.validate_python(entry)


@pytest.mark.parametrize("entry", BROWSER_MESSAGES["server"])
def test_fixture_server_message_round_trips(entry: dict[str, Any]) -> None:
    message = SERVER_MESSAGE.validate_python(entry)
    assert json.loads(SERVER_MESSAGE.dump_json(message)) == entry


def test_fixture_covers_every_message_type() -> None:
    for section, union in (
        ("client", get_args(BrowserClientMessage)[0]),
        ("server", BrowserServerMessage),
    ):
        assert {entry["type"] for entry in BROWSER_MESSAGES[section]} == (
            message_types(union)
        ), section


def test_fixture_close_codes_match_backend() -> None:
    assert BROWSER_MESSAGES["closeCodes"] == {
        name: value
        for name, value in vars(constants).items()
        if name.startswith("WS_CLOSE_")
    }
