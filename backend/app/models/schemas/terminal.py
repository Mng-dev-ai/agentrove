from functools import partial
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

from app.constants import DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS
from app.utils.parsing import parse_pty_dimension

MAX_PTY_DIMENSION = 500

# Non-int values fall back to the default instead of being coerced or rejected.
InitRows = Annotated[
    int,
    BeforeValidator(
        partial(
            parse_pty_dimension,
            default=DEFAULT_PTY_ROWS,
            min_value=1,
            max_value=MAX_PTY_DIMENSION,
        )
    ),
]
InitCols = Annotated[
    int,
    BeforeValidator(
        partial(
            parse_pty_dimension,
            default=DEFAULT_PTY_COLS,
            min_value=1,
            max_value=MAX_PTY_DIMENSION,
        )
    ),
]
ResizeDimension = Annotated[
    int,
    BeforeValidator(
        partial(
            parse_pty_dimension, default=0, min_value=0, max_value=MAX_PTY_DIMENSION
        )
    ),
]


class AuthMessage(BaseModel):
    type: Literal["auth"]
    token: str


class InitMessage(BaseModel):
    type: Literal["init"]
    rows: InitRows = DEFAULT_PTY_ROWS
    cols: InitCols = DEFAULT_PTY_COLS


class ResizeMessage(BaseModel):
    type: Literal["resize"]
    rows: ResizeDimension = 0
    cols: ResizeDimension = 0


class SessionMessage(BaseModel):
    type: Literal["refresh", "detach", "close"]


TerminalClientMessage = Annotated[
    AuthMessage | InitMessage | ResizeMessage | SessionMessage,
    Field(discriminator="type"),
]


class TerminalInitMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["init"] = "init"
    id: str | None
    rows: int
    cols: int


class TerminalStdoutMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["stdout"] = "stdout"
    data: str


class TerminalPingMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["ping"] = "ping"


TerminalServerMessage = Annotated[
    TerminalInitMessage | TerminalStdoutMessage | TerminalPingMessage,
    Field(discriminator="type"),
]
