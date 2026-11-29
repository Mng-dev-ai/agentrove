from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, FiniteFloat

Modifiers = Annotated[int, Field(ge=0, le=15)]
Ref = Annotated[str, Field(min_length=1, max_length=64)]
Url = Annotated[str, Field(min_length=1, max_length=8192)]


class EmptyArgs(BaseModel):
    pass


class NavigateArgs(BaseModel):
    url: Url


class ClickArgs(BaseModel):
    ref: Ref
    double: bool = False


class TypeArgs(BaseModel):
    ref: Ref
    text: str
    submit: bool = False


class PressKeyArgs(BaseModel):
    key: Annotated[str, Field(min_length=1, max_length=64)]


class ScrollArgs(BaseModel):
    dy: int


class SelectArgs(BaseModel):
    ref: Ref
    values: Annotated[list[str], Field(min_length=1)]


class DialogArgs(BaseModel):
    accept: bool
    text: str | None = None


class WaitForArgs(BaseModel):
    text: str | None = None
    seconds: Annotated[float, Field(gt=0, le=30)] = 10.0


class ConsoleArgs(BaseModel):
    clear: bool = False


class TabsList(BaseModel):
    action: Literal["list"]


class TabsSelect(BaseModel):
    action: Literal["select", "close"]
    tab: Annotated[str, Field(min_length=1)]


class TabsNew(BaseModel):
    action: Literal["new"]
    url: Url | None = None


class BrowserNavigate(BaseModel):
    action: Literal["navigate"]
    args: NavigateArgs


class BrowserNoArgs(BaseModel):
    action: Literal["snapshot", "screenshot", "back"]
    args: EmptyArgs = Field(default_factory=EmptyArgs)


class BrowserClick(BaseModel):
    action: Literal["click"]
    args: ClickArgs


class BrowserType(BaseModel):
    action: Literal["type"]
    args: TypeArgs


class BrowserPressKey(BaseModel):
    action: Literal["press_key"]
    args: PressKeyArgs


class BrowserScroll(BaseModel):
    action: Literal["scroll"]
    args: ScrollArgs


class BrowserSelect(BaseModel):
    action: Literal["select"]
    args: SelectArgs


class BrowserTabs(BaseModel):
    action: Literal["tabs"]
    args: Annotated[TabsList | TabsSelect | TabsNew, Field(discriminator="action")]


class BrowserDialog(BaseModel):
    action: Literal["dialog"]
    args: DialogArgs


class BrowserWaitFor(BaseModel):
    action: Literal["wait_for"]
    args: WaitForArgs = Field(default_factory=WaitForArgs)


class BrowserConsole(BaseModel):
    action: Literal["console"]
    args: ConsoleArgs = Field(default_factory=ConsoleArgs)


BrowserActionRequest = Annotated[
    BrowserNavigate
    | BrowserNoArgs
    | BrowserClick
    | BrowserType
    | BrowserPressKey
    | BrowserScroll
    | BrowserSelect
    | BrowserTabs
    | BrowserDialog
    | BrowserWaitFor
    | BrowserConsole,
    Field(discriminator="action"),
]


class BrowserErrorBody(BaseModel):
    code: str
    message: str


class BrowserActionResult(BaseModel):
    result: dict[str, Any]


class BrowserActionFailure(BaseModel):
    error: BrowserErrorBody


BrowserActionResponse = BrowserActionResult | BrowserActionFailure


class ViewMessage(BaseModel):
    type: Literal["view"]
    width: Annotated[int, Field(ge=1, le=10000)]
    height: Annotated[int, Field(ge=1, le=10000)]
    visible: bool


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
    url: Url | None = None


class DialogMessage(BaseModel):
    type: Literal["dialog"]
    accept: bool
    text: str | None = None


class ControlMessage(BaseModel):
    type: Literal["take_control", "release", "reset"]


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
    | ControlMessage,
    Field(discriminator="type"),
]
