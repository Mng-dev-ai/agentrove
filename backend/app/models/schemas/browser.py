import re
from typing import Annotated, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    FiniteFloat,
    model_validator,
)

REQUEST_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"
COOKIE_DOMAIN_LABEL = re.compile(r"[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?")
MAX_COOKIE_DOMAIN_LENGTH = 253
MAX_COOKIE_BYTES = 4096
MAX_COOKIE_PATH_LENGTH = 1024
MAX_COOKIES = 1000
LAST_COOKIE_EXPIRY = 253402300799
BROWSER_CONTROL_ACTIONS: frozenset[str] = frozenset(
    {
        "navigate",
        "tab_new",
        "click",
        "type",
        "press_key",
        "scroll",
        "select",
        "back",
        "tab_select",
        "tab_close",
        "dialog",
    }
)

BrowserStatus = Literal["installing", "starting", "ready", "stopped", "unavailable"]
BrowserControlState = Literal["idle", "agent", "user"]
Modifiers = Annotated[int, Field(ge=0, le=15)]
Ref = Annotated[str, Field(min_length=1, max_length=64)]
Url = Annotated[str, Field(min_length=1, max_length=8192)]
RequestId = Annotated[str, Field(pattern=REQUEST_ID_PATTERN)]
CookieText = Annotated[str, Field(pattern=r"^[^;\x00-\x1f\x7f]*$")]


def check_cookie_domain(domain: str) -> str:
    host = domain.removeprefix(".")
    if len(host) > MAX_COOKIE_DOMAIN_LENGTH or not all(
        COOKIE_DOMAIN_LABEL.fullmatch(label) for label in host.split(".")
    ):
        raise ValueError("invalid cookie domain")
    return domain


class NavigateAction(BaseModel):
    action: Literal["navigate"]
    url: Url


class PageAction(BaseModel):
    action: Literal["snapshot", "screenshot", "back", "stop"]


class ClickAction(BaseModel):
    action: Literal["click"]
    ref: Ref
    double: bool = False


class TypeAction(BaseModel):
    action: Literal["type"]
    ref: Ref
    text: str
    submit: bool = False


class PressKeyAction(BaseModel):
    action: Literal["press_key"]
    key: Annotated[str, Field(min_length=1, max_length=64)]


class ScrollAction(BaseModel):
    action: Literal["scroll"]
    dy: int


class SelectAction(BaseModel):
    action: Literal["select"]
    ref: Ref
    values: Annotated[list[str], Field(min_length=1)]


class TabNewAction(BaseModel):
    action: Literal["tab_new"]
    url: Url | None = None


class TabAction(BaseModel):
    action: Literal["tab_select", "tab_close"]
    tab: Annotated[str, Field(min_length=1)]


class DialogAction(BaseModel):
    action: Literal["dialog"]
    accept: bool
    text: str | None = None


class WaitForAction(BaseModel):
    action: Literal["wait_for"]
    text: str | None = None
    seconds: Annotated[float, Field(gt=0, le=30)] = 10.0


class ConsoleAction(BaseModel):
    action: Literal["console"]
    clear: bool = False


BrowserActionRequest = Annotated[
    NavigateAction
    | PageAction
    | ClickAction
    | TypeAction
    | PressKeyAction
    | ScrollAction
    | SelectAction
    | TabNewAction
    | TabAction
    | DialogAction
    | WaitForAction
    | ConsoleAction,
    Field(discriminator="action"),
]


class ViewMessage(BaseModel):
    type: Literal["view"]
    width: Annotated[int, Field(ge=1, le=10000)]
    height: Annotated[int, Field(ge=1, le=10000)]
    visible: bool
    auto: bool = False
    max_in_flight: Annotated[int, Field(ge=1, le=6)] = 1


class FrameAckMessage(BaseModel):
    type: Literal["frame_ack"]


class MouseMessage(BaseModel):
    type: Literal["mouse"]
    action: Literal["move", "down", "up"]
    x: FiniteFloat
    y: FiniteFloat
    button: Literal["left", "middle", "right", "none"] = "none"
    clickCount: Annotated[int, Field(ge=0, le=3)] = 0
    modifiers: Modifiers = 0


class WheelMessage(BaseModel):
    type: Literal["wheel"]
    x: FiniteFloat
    y: FiniteFloat
    dx: FiniteFloat = 0.0
    dy: FiniteFloat = 0.0
    modifiers: Modifiers = 0


class KeyMessage(BaseModel):
    type: Literal["key"]
    action: Literal["down", "up"]
    key: Annotated[str, Field(max_length=64)]
    code: Annotated[str, Field(max_length=64)] = ""
    text: Annotated[str, Field(max_length=16)] = ""
    keyCode: Annotated[int, Field(ge=0, le=255)] = 0
    modifiers: Modifiers = 0


class TextMessage(BaseModel):
    type: Literal["text"]
    text: Annotated[str, Field(max_length=100_000)]


class NavigateMessage(BaseModel):
    type: Literal["navigate"]
    url: Url


class HistoryMessage(BaseModel):
    type: Literal["back", "forward", "reload"]


class TabMessage(BaseModel):
    type: Literal["tab_select", "tab_close"]
    tab: Annotated[str, Field(min_length=1, max_length=64)]


class TabNewMessage(BaseModel):
    type: Literal["tab_new"]


class DialogMessage(BaseModel):
    type: Literal["dialog"]
    accept: bool
    text: str | None = None


class ControlMessage(BaseModel):
    type: Literal["take_control", "release", "reset", "stop"]


class ImportCookie(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    name: Annotated[CookieText, Field(min_length=1)]
    value: CookieText
    domain: Annotated[str, AfterValidator(check_cookie_domain)]
    path: Annotated[
        str, Field(pattern=r"^/[^\x00-\x1f\x7f]*$", max_length=MAX_COOKIE_PATH_LENGTH)
    ]
    expires: Annotated[float, Field(gt=0, le=LAST_COOKIE_EXPIRY)] | None = None
    httpOnly: bool
    secure: bool
    sameSite: Literal["Strict", "Lax", "None"] | None = None

    @model_validator(mode="after")
    def check_size(self) -> Self:
        if len((self.name + self.value).encode()) > MAX_COOKIE_BYTES:
            raise ValueError("cookie too large")
        return self


class CookiesImportMessage(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    type: Literal["cookies_import"]
    id: RequestId
    cookies: Annotated[list[ImportCookie], Field(min_length=1, max_length=MAX_COOKIES)]


class CookiesClearMessage(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    type: Literal["cookies_clear"]
    id: RequestId


BrowserClientMessage = Annotated[
    ViewMessage
    | FrameAckMessage
    | MouseMessage
    | WheelMessage
    | KeyMessage
    | TextMessage
    | NavigateMessage
    | HistoryMessage
    | TabMessage
    | TabNewMessage
    | DialogMessage
    | ControlMessage
    | CookiesImportMessage
    | CookiesClearMessage,
    Field(discriminator="type"),
]


class BrowserTab(BaseModel):
    id: str
    url: str
    title: str
    active: bool


class BrowserViewport(BaseModel):
    width: int
    height: int


class BrowserDialog(BaseModel):
    kind: Literal["alert", "beforeunload", "confirm", "prompt"]
    message: str
    default: str


class BrowserPage(BaseModel):
    tabs: list[BrowserTab]
    url: str
    loading: bool
    viewport: BrowserViewport
    dialog: BrowserDialog | None


class BrowserErrorBody(BaseModel):
    code: str
    message: str


class BrowserAgentChat(BaseModel):
    title: str


class BrowserStateMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["state"] = "state"
    status: BrowserStatus
    install_progress: int | None
    tabs: list[BrowserTab]
    url: str
    loading: bool
    viewport: BrowserViewport
    control: BrowserControlState
    agent_chat: BrowserAgentChat | None
    dialog: BrowserDialog | None
    error: BrowserErrorBody | None
    held: bool
    cookie_import: Literal[True] = True


class BrowserErrorMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["error"] = "error"
    code: str
    message: str


class BrowserPingMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["ping"] = "ping"


class BrowserCookiesFailedMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["cookies_result"] = "cookies_result"
    id: RequestId | None
    error: BrowserErrorBody


class BrowserCookiesImportedMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["cookies_result"] = "cookies_result"
    id: RequestId
    stored: int
    dropped: list[int]


class BrowserCookiesClearedMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["cookies_result"] = "cookies_result"
    id: RequestId


# Not discriminated: the three cookies_result shapes share one type literal.
BrowserServerMessage = (
    BrowserStateMessage
    | BrowserErrorMessage
    | BrowserPingMessage
    | BrowserCookiesFailedMessage
    | BrowserCookiesImportedMessage
    | BrowserCookiesClearedMessage
)
